import { createHash } from 'node:crypto';
import { t, isChinese } from '../i18n.mjs';
import { acquireStudioUse } from '../studio-updates.mjs';
import { studioCommand } from './fs-util.mjs';
import {
  PROXY_SOURCES,
  proxySourceLabel,
  studioAutoUpdates,
  parseAccountOrder,
  parseModelAccounts
} from './config.mjs';
import { studioAdmin } from './admin.mjs';
import {
  SERVING_STATES,
  ACCOUNT_STATE_TEXT,
  labelOf,
  stateLabel,
  needsVerification,
  accountProblemBits,
  accountProblemDetail
} from './account-state.mjs';

const COMPACT_NUMBER = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });

function signInHow() {
  return t(
    'In Magpie, sign in to Google AI Studio and choose "Add an account and connect (recommended)"',
    '在 Magpie 里登录 Google AI Studio，选「添加账号并连接（推荐）」'
  );
}

async function refreshVerification(local, id, signal) {
  const release = await acquireStudioUse({ dataDir: local.dataDir, timeoutMs: 0, signal });
  try {
    // The synchronous refresh checks verification on the resident worker. The /verify
    // endpoint opens a browser window even when the host is just polling in the background.
    const { account } = await studioAdmin(local, 'POST', `/api/accounts/${encodeURIComponent(id)}/refresh`, null, { signal, timeoutMs: 8000 });
    if (account?.id !== id || typeof account.state !== 'string' || !account.state) return null;
    if (account.verification_required === true && SERVING_STATES.has(account.state)) return null;
    return account;
  } finally { release(); }
}

async function awaitSharedVerification(entry, signal, fallbackAccount) {
  if (entry.completedAt !== undefined) return (await entry.result) ?? fallbackAccount;
  entry.waiters++;
  let detached = false;
  const onAbort = () => {
    if (detached) return;
    detached = true;
    entry.waiters--;
    if (entry.waiters <= 0 && entry.completedAt === undefined) {
      entry.abortedByCallers = true;
      entry.onAbortedByCallers?.();
      entry.controller.abort(signal.reason);
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  if (signal.aborted) onAbort();
  try {
    return (await entry.result) ?? fallbackAccount;
  } finally {
    signal.removeEventListener('abort', onAbort);
    if (!detached) {
      detached = true;
      entry.waiters = Math.max(0, entry.waiters - 1);
    }
  }
}

// Magpie calls usage for both the refresh button and periodic reads. Share overlapping
// checks, and let a second ask inside Magpie's one-minute cache interval retry early.
async function recheckVerification(local, account, checks, cardKey, listedAt, signal) {
  if (signal.aborted || !needsVerification(account) || typeof account.id !== 'string' || !account.id) return account;
  const key = `${local.origin}/${account.id}`;
  const now = Date.now();
  const previous = checks.get(key);
  // Magpie caches by card. A group and a single-account card may poll on different schedules.
  const asks = previous?.asks ?? new Map();
  const sinceAsk = now - asks.get(cardKey);
  asks.set(cardKey, now);
  if (previous && !previous.abortedByCallers) {
    // A card can arrive here with a list it requested before another card's check finished.
    if (previous.completedAt === undefined || listedAt <= previous.completedAt) {
      return awaitSharedVerification(previous, signal, account);
    }
    if (now < previous.retryAt && !(sinceAsk >= 2000 && sinceAsk < 60000)) return account;
  }
  if (account.transition) return account;

  const controller = new AbortController();
  const reqSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
  const restorePrevious = previous && !previous.abortedByCallers ? previous : null;
  const entry = {
    asks,
    controller,
    waiters: 0,
    abortedByCallers: false,
    completedAt: undefined,
    retryAt: 0,
    result: null,
    onAbortedByCallers: null
  };
  const evictEntry = () => {
    if (checks.get(key) === entry) {
      if (restorePrevious) checks.set(key, restorePrevious);
      else checks.delete(key);
    }
  };
  entry.onAbortedByCallers = evictEntry;
  entry.result = refreshVerification(local, account.id, reqSignal).catch(() => null).then(fresh => {
    if (entry.abortedByCallers) {
      // Cancelled by callers (not a backend failure): do not impose a 10-minute backoff.
      evictEntry();
      return null;
    }
    entry.completedAt = performance.now();
    entry.retryAt = Date.now() + (fresh && !needsVerification(fresh) ? 2000 : 10 * 60000);
    return fresh;
  });
  checks.set(key, entry);
  return awaitSharedVerification(entry, signal, account);
}

export async function recheckCardAccounts(local, selected, checks, cardKey, listedAt, callerSignal) {
  // Match the upstream batch concurrency, with one time budget for the whole card.
  const now = Date.now();
  for (const [key, entry] of checks) {
    if (entry.completedAt !== undefined && entry.retryAt <= now && entry.completedAt < listedAt) checks.delete(key);
  }
  if (!selected.some(needsVerification) || callerSignal?.aborted) return selected;
  const timeout = AbortSignal.timeout(8000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const refreshed = [...selected];
  const rows = selected.entries();
  async function worker() {
    for (const [i, account] of rows) refreshed[i] = await recheckVerification(local, account, checks, cardKey, listedAt, signal);
  }
  // A worker may have joined another card's check with a later deadline.
  let onStop;
  const stopped = new Promise(resolve => {
    onStop = resolve;
    signal.addEventListener('abort', onStop, { once: true });
  });
  try {
    await Promise.race([Promise.all(Array.from({ length: Math.min(4, selected.length) }, worker)), stopped]);
  } finally {
    signal.removeEventListener('abort', onStop);
  }
  return refreshed.filter(account => account.enabled !== false);
}

// Keep identity and state visible in compact cards too; no used value, since this is not quota.
function accountStateWindow(account) {
  return { name: labelOf(account), display: stateLabel(account.state) };
}

// Magpie deduplicates cards by key + email. The sorted ID set keeps a batch stable across
// retries/order changes and distinguishes groups with the same first label and count.
export function accountGroupEmail(accounts) {
  const ids = [...new Set(accounts.map(a => a.id))].sort();
  const first = accounts.find(a => a.id === ids[0]);
  const identity = createHash('sha256').update(JSON.stringify(ids)).digest('hex').slice(0, 16);
  return `${labelOf(first)} +${ids.length - 1} [${identity}]`;
}

// orderAccounts orders accounts by accountOrder (ACCOUNT_ORDER), keeping any unlisted accounts
// after the listed ones in their original order.
export function orderAccounts(accounts, accountOrder = '') {
  const order = parseAccountOrder(accountOrder);
  if (!order.length || !Array.isArray(accounts) || accounts.length <= 1) return Array.isArray(accounts) ? [...accounts] : [];
  const rank = new Map();
  order.forEach((id, idx) => {
    if (!rank.has(id)) rank.set(id, idx);
  });
  return [...accounts].map((a, idx) => ({ a, idx })).sort((x, y) => {
    const rx = rank.get(x.a?.id);
    const ry = rank.get(y.a?.id);
    if (rx !== undefined && ry !== undefined) return rx - ry || x.idx - y.idx;
    if (rx !== undefined) return -1;
    if (ry !== undefined) return 1;
    return x.idx - y.idx;
  }).map(x => x.a);
}

// cooldownWindows is the usage card's windows for the pool's cooldowns (AdminCooldown, one for each
// account and model): one window a model, as full as the share of its accounts cooling down on it,
// so a full one is a model no account can serve now, and starting again when the first of them
// does. A cooldown with no model stands for all of an account's models.
export function cooldownWindows(cooldowns, accounts, now = Date.now(), options = {}) {
  const serving = accounts.filter(a => SERVING_STATES.has(a.state));
  const bindings = parseModelAccounts(options?.modelAccounts ?? '');
  const accountIds = new Set(accounts.map(a => a?.id).filter(Boolean));
  const effectiveBound = model => {
    if (!model) return null;
    const ids = bindings.get(model);
    if (!ids?.length) return null;
    const matched = ids.filter(id => accountIds.has(id));
    return matched.length ? new Set(matched) : null;
  };
  const byModel = new Map();
  for (const c of cooldowns) {
    const until = Date.parse(c?.until ?? '');
    if (!c || !accountIds.has(c.account_id) || !Number.isFinite(until) || until <= now) continue;
    const model = typeof c.model_id === 'string' ? c.model_id : '';
    const bound = effectiveBound(model);
    if (bound && !bound.has(c.account_id)) continue;
    const m = byModel.get(model) ?? { accounts: new Set(), until: Infinity, reasons: new Set() };
    m.accounts.add(c.account_id);
    m.until = Math.min(m.until, until);
    if (typeof c.reason === 'string' && c.reason.trim()) m.reasons.add(c.reason.trim());
    byModel.set(model, m);
  }
  const entries = [];
  for (const [model, m] of byModel) {
    const bound = effectiveBound(model);
    const serves = serving.filter(a => (!bound || bound.has(a.id)) && (!model || !Array.isArray(a.models) || !a.models.length || a.models.includes(model))).length;
    const total = Math.max(serves, m.accounts.size);
    const [reason] = m.reasons;
    const why = m.reasons.size === 1 && reason.length <= 40 ? (isChinese() ? `：${reason}` : `: ${reason}`) : '';
    const cooling = isChinese()
      ? `${m.accounts.size}/${total} 个账号冷却中${why}`
      : `${m.accounts.size}/${total} ${m.accounts.size === 1 ? 'account' : 'accounts'} cooling down${why}`;
    entries.push({
      until: m.until,
      window: {
        name: model || t('All models', '所有模型'),
        used: Math.round((m.accounts.size / total) * 100),
        resetsAt: new Date(m.until).toISOString(),
        display: cooling
      }
    });
  }
  entries.sort((a, b) => b.window.used - a.window.used || a.until - b.until);
  return entries.map(e => e.window);
}

// accountUsage is the usage card of one account of the local service: its own cooldowns, one
// window a model (or one for all its models), full until the cooldown ends; an account that can't
// serve says why instead.
export function accountUsage(account, cooldowns, now = Date.now()) {
  const user = labelOf(account);
  if (account.state === 'auth_required') {
    return { user, error: t(
      `This Google account needs to sign in again: ${signInHow()}, then choose this account`,
      `这个 Google 账号需要重新登录：${signInHow()}，再选这个账号`
    ), windows: [] };
  }
  if (!SERVING_STATES.has(account.state)) {
    const known = ACCOUNT_STATE_TEXT[account.state];
    const detail = accountProblemDetail(account);
    const error = isChinese()
      ? `这个 Google 账号${known ? known[1] : (account.state || '暂时不可用')}${detail ? `：${detail}` : ''}`
      : `This Google account is ${(known ? known[0] : (account.state || 'Temporarily unavailable')).toLowerCase()}${detail ? `: ${detail}` : ''}`;
    return { user, error, windows: [] };
  }
  const entries = [];
  for (const c of cooldowns) {
    const until = Date.parse(c?.until ?? '');
    if (c?.account_id !== account.id || !Number.isFinite(until) || until <= now) continue;
    const reason = typeof c.reason === 'string' ? c.reason.trim() : '';
    entries.push({
      until,
      window: {
        name: typeof c.model_id === 'string' && c.model_id ? c.model_id : t('All models', '所有模型'),
        used: 100,
        resetsAt: new Date(until).toISOString(),
        display: reason && reason.length <= 40 ? t(`Cooling down: ${reason}`, `冷却中：${reason}`) : t('Cooling down', '冷却中')
      }
    });
  }
  entries.sort((a, b) => a.until - b.until);
  return { user, windows: [accountStateWindow(account), ...entries.map(e => e.window)] };
}

// poolUsage is the usage card of the local service's accounts: they go by their labels (Google
// emails), with the ones that can't serve counted beside them. The service gives no allowance to
// show, only the models its accounts cool down on (see cooldownWindows); a pool none of whose
// accounts can serve until one signs in again is an error, since every request fails.
export function poolUsage(accounts, cooldowns, now = Date.now(), options = {}) {
  if (!accounts.length) {
    return { error: t(
      `The local AI Studio has no Google account yet: ${signInHow()}`,
      `本地 AI Studio 里还没有 Google 账号：${signInHow()}`
    ), windows: [] };
  }
  const isRoundRobin = String(options?.routingStrategy || '').trim().toLowerCase() === 'round-robin';
  const ordered = isRoundRobin
    ? accounts
    : orderAccounts(accounts, options?.accountOrder);
  const expired = ordered.filter(a => a.state === 'auth_required').length;
  const restricted = ordered.filter(a => a.state === 'restricted').length;
  const unavailable = ordered.filter(a => a.state === 'unavailable').length;
  const named = ordered.length > 1 ? `${labelOf(ordered[0])} +${ordered.length - 1}` : labelOf(ordered[0]);
  const notes = [];
  if (isChinese()) {
    if (expired) notes.push(`${expired} 个需要重新登录`);
    if (restricted) notes.push(`${restricted} 个服务受限`);
    if (unavailable) notes.push(`${unavailable} 个暂时不可用`);
  } else {
    if (expired) notes.push(`${expired} ${expired === 1 ? 'needs' : 'need'} to sign in again`);
    if (restricted) notes.push(`${restricted} service restricted`);
    if (unavailable) notes.push(`${unavailable} temporarily unavailable`);
  }
  const user = notes.length ? (isChinese() ? `${named}（${notes.join('，')}）` : `${named} (${notes.join(', ')})`) : named;
  if (!ordered.some(a => SERVING_STATES.has(a.state))) {
    const detailed = ordered.filter(account => accountProblemBits(account).length);
    const onlySignedOut = expired > 0 && !restricted && !unavailable && ordered.every(a => a.state === 'auth_required' || a.state === 'disabled' || a.enabled === false);
    const sep = isChinese() ? '；' : '; ';
    const lines = ordered.filter(a => !SERVING_STATES.has(a.state)).map(a => {
      const detail = accountProblemDetail(a);
      return `${labelOf(a)} ${stateLabel(a.state)}${detail ? `${isChinese() ? '：' : ': '}${detail}` : ''}`;
    });
    const joined = lines.join(sep);
    const error = detailed.length && !onlySignedOut
      ? (isChinese()
        ? `本地 AI Studio 的 Google 账号现在都不能生成：${joined}`
        : `No Google account on the local AI Studio can generate right now: ${joined}`)
      : expired
        ? t(
          `${expired} Google ${expired === 1 ? 'account needs' : 'accounts need'} to sign in again: ${signInHow()}, then choose the account to sign in again`,
          `${expired} 个 Google 账号都需要重新登录：${signInHow()}，再选要重新登录的账号`
        )
        : restricted
          ? t(
            `${restricted} Google ${restricted === 1 ? 'account is' : 'accounts are'} restricted by AI Studio. See each account's reason on the admin page`,
            `${restricted} 个 Google 账号受 AI Studio 服务限制；请在管理页查看各账号的原因`
          )
          : t('Every Google account on the local AI Studio is temporarily unavailable', '本地 AI Studio 的 Google 账号暂时都不可用');
    return { user, error, windows: [] };
  }
  return { user, windows: [...ordered.map(accountStateWindow), ...cooldownWindows(cooldowns, ordered, now, options)] };
}

// The backend prices its own request ledger per model (including cached input and long-context
// tiers). This is API-price equivalent usage, not a Google bill or remaining subscription quota.
// Today follows the Magpie host's local midnight, as the admin page follows its viewer's day.
export async function dailyUsageWindows(local, accounts, now = new Date(), options = {}) {
  if (options?.signal?.aborted) return [];
  const labels = [...new Set(accounts.map(labelOf))];
  // The ledger filters labels, with commas as separators. Never fall back to an unscoped read.
  if (!labels.length || labels.some(label => !label.trim() || label.includes(','))) return [];
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  if (from >= now) return [];
  const query = new URLSearchParams({
    from: from.toISOString(), to: now.toISOString(), account: labels.join(','), bucket: 'auto', pairs: '0'
  });
  try {
    const report = await studioAdmin(local, 'GET', `/api/usage?${query}`, null, {
      timeoutMs: 3000,
      signal: options?.signal
    });
    const tokens = report?.totals?.total_tokens, cost = report?.cost;
    if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(cost) || cost < 0 || !Array.isArray(report?.unpriced_models)) return [];
    const partial = report.unpriced_models.length > 0;
    const dollars = cost > 0 && cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`;
    const estimate = isChinese()
      ? (partial && cost === 0 ? '费用未计价' : `API 标价估算 ${dollars}${partial ? '（部分模型未计价）' : ''}`)
      : (partial && cost === 0 ? 'not priced' : `API list price about ${dollars}${partial ? ' (some models are not priced)' : ''}`);
    const count = COMPACT_NUMBER.format(tokens);
    return [{ name: t('Today (local)', '今日用量（本地）'), display: `${count} tokens · ${estimate}` }];
  } catch {
    // Older backends and failed reads leave the account/cooldown card intact, never a fake zero.
    return [];
  }
}

// proxyLine says which proxy the local service goes out through, where that comes from, a saved
// one set aside for another, and what it takes for the one set to apply (see studioProxy).
function proxyLineEn(proxy, local, commands) {
  const named = p => p || 'no proxy';
  const restart = commands
    ? `restart the local service (${studioCommand('stop', { dataDir: local.dataDir })}; the next request starts it)`
    : 'stop and start the local service again (see the plugin readme)';
  let line = `${named(proxy.active)} (${proxySourceLabel(proxy.source)})`;
  if (proxy.overridden === 'unknown') {
    line += `; the admin page saved ${named(proxy.saved)}, but the environment variables from when the service started override it (a service the previous plugin started does this). After you ${restart} it should follow the admin page. If Magpie starts it again and it is still overridden, check the plugin option studio.proxy and the environment variable AI_STUDIO_PROXY`;
    return line;
  }
  if (proxy.source === 'legacy') {
    return `${line}. If it came from the environment at startup (for example HTTPS_PROXY in Magpie or a terminal), ${restart} and it will stop using that and follow the admin page instead. If it came from system proxy settings, a restart still uses it`;
  }
  if (proxy.pending === 'restart') {
    line += `; ${proxySourceLabel(proxy.wantedSource)} is set to ${named(proxy.wanted)}, which applies after you ${restart}`;
  } else if (proxy.pending === 'generation') {
    line += proxy.source === 'unknown'
      ? '; the admin page has a change that is not applied yet. Restart the service on the admin page to apply it'
      : `; ${named(proxy.wanted)} saved on the admin page applies after you restart the service there`;
  }
  if (proxy.overridden) {
    const by = proxySourceLabel(proxy.overridden);
    line += `; ${proxy.saved} saved on the admin page is overridden by ${by} and will not apply. To use it, remove ${by}, then ${restart}`;
  }
  return line;
}

export function proxyLine(proxy, local, { commands = true } = {}) {
  if (!isChinese()) return proxyLineEn(proxy, local, commands);
  const named = p => p || '不走代理';
  const restart = commands ? `重启本地服务（${studioCommand('stop', { dataDir: local.dataDir })}，下一次请求会自动启动）` : '停止并重新启动本地服务（操作步骤见插件说明）';
  let line = `${named(proxy.active)}（${PROXY_SOURCES[proxy.source]}）`;
  if (proxy.overridden === 'unknown') {
    line += `；管理页保存的是 ${named(proxy.saved)}，但服务启动时的环境变量盖住了它（旧版插件启动的服务会这样）。${restart}后应按管理页设置生效；如果由 Magpie 再次启动后仍被盖住，检查插件选项 studio.proxy 和环境变量 AI_STUDIO_PROXY`;
    return line;
  }
  if (proxy.source === 'legacy') {
    return `${line}。如果它来自启动时的环境变量（例如 Magpie 或终端里的 HTTPS_PROXY），${restart}后就不再使用它，改按管理页设置；如果来自系统代理设置，重启后仍会使用`;
  }
  if (proxy.pending === 'restart') {
    line += `；${PROXY_SOURCES[proxy.wantedSource]}设置的是 ${named(proxy.wanted)}，${restart}后生效`;
  } else if (proxy.pending === 'generation') {
    line += proxy.source === 'unknown'
      ? '；管理页有改动还没生效，在管理页重启服务后生效'
      : `；管理页保存的 ${named(proxy.wanted)} 要在管理页重启服务后生效`;
  }
  if (proxy.overridden) {
    const by = PROXY_SOURCES[proxy.overridden];
    line += `；管理页保存的 ${proxy.saved} 被 ${by} 覆盖，不会生效。要改用它，先去掉 ${by}，再${restart}`;
  }
  return line;
}

// serviceWindows are the usage card's lines about the local service itself: the proxy it goes out
// through (when it could be read), account ordering / model bindings (when configured), and where
// its admin page is. Omit used: these are text, not allowance readings; used: 0 makes Magpie draw
// misleading "100% remaining" meters (#34).
export function serviceWindows(local, proxy, routing = {}) {
  const windows = [];
  if (proxy) windows.push({ name: t('Proxy exit', '代理出口'), display: proxyLine(proxy, local, { commands: false }) });
  if (String(routing?.routingStrategy || '').trim().toLowerCase() !== 'round-robin') {
    const order = parseAccountOrder(routing?.accountOrder || '');
    if (order.length) {
      windows.push({ name: t('Account order', '账号顺序'), display: order.join(' → ') });
    }
  }
  const bindings = parseModelAccounts(routing?.modelAccounts ?? '');
  if (bindings.size) {
    const parts = [];
    for (const [model, ids] of bindings) {
      parts.push(`${model} → ${ids.join(', ')}`);
    }
    windows.push({ name: t('Model bindings', '模型绑定'), display: parts.join(isChinese() ? '；' : '; ') });
  }
  windows.push({
    name: t('Admin page', '管理页'),
    display: t(
      `${local.origin} (when signing in, choose add a new account, then open the already-authenticated account admin page from the connection page)`,
      `${local.origin}（登录时选择添加新账号，可从连接页打开已认证的账号管理页）`
    )
  });
  const autoUpdates = local.backendMode === 'user' ? false : studioAutoUpdates(local.dataDir);
  windows.push({ name: t('Backend', '后端管理'), display: autoUpdates
    ? t('Follows the latest official stable release automatically, and waits while the service is in use', '自动跟随官方最新稳定版，使用中会延后更新')
    : t('You manage the version and updates. Check for updates on the backend admin page', '版本与更新由你管理，可在后端管理页检查更新') });
  return windows;
}
