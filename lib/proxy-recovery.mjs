import { t, isChinese } from './i18n.mjs';

export const ADMIN_TIMEOUT_MS = 60000;

// adminCall is one request to the backend's admin API. A request that gets no answer within
// ADMIN_TIMEOUT_MS fails with timeoutMessage when one is given: the backend was reached, but what
// it does for the request took too long.
export async function adminCall(setup, fetchFn, method, apiPath, body, timeoutMessage) {
  let res;
  try {
    res = await fetchFn(`${setup.origin}/admin/api/${apiPath}`, {
      method,
      headers: {
        Authorization: `Bearer ${setup.adminToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS)
    });
  } catch (err) {
    if (timeoutMessage && err?.name === 'TimeoutError') throw new Error(timeoutMessage);
    throw new Error(t(
      `Could not reach the local Gemini Web backend (${setup.origin}): ${err?.message || err}`,
      `连不上本地 Gemini Web 后端（${setup.origin}）：${err?.message || err}`
    ));
  }
  let data = {};
  try {
    const raw = await res.text();
    if (raw) data = JSON.parse(raw);
  } catch {}
  if (!res.ok) throw new Error(t(
    `The local backend rejected the request (HTTP ${res.status}): ${data.error || 'unknown error'}`,
    `本地后端拒绝了请求（HTTP ${res.status}）：${data.error || 'unknown error'}`
  ));
  return data;
}

// A cooled pool stays unusable for proxy_cooldown_min (120 by default) once fail_count reaches
// the backend's threshold. Login already resets the configured exit (ensureProxy); model tests
// and chat do not, so one tripped exit wedges every later request on proxy_unavailable (#88).
// Recover once, then wait out this backoff before trying again: a dead exit re-trips in a couple
// of client requests, and resetting on every one of those would dial it in a loop. Disabled
// exits are left disabled, and fallback_direct is never changed — a configured pool must not
// silently start using the machine's own address.
export const PROXY_RECOVERY_BACKOFF_MS = 60 * 1000;

// Keyed per backend origin so multiple origins never clobber each other's backoff holds.
const recoveryHolds = new Map();
// lastLifts stays up for the backoff even after a chat succeeds. A model test sends several
// requests at once; the ones already answered with proxy_unavailable must still retry the lift
// a sibling just performed, including when that sibling's success has cleared the hold.
const lastLifts = new Map();
const recoveryFlights = new Map();

// resetProxyRecoveryState drops the in-process backoff. Tests use it so cases don't share a hold.
export function resetProxyRecoveryState() {
  recoveryHolds.clear();
  lastLifts.clear();
  recoveryFlights.clear();
}

// noteProxyPoolHealthy forgets a hold after a chat to that origin actually succeeded, so a later
// trip can be lifted immediately instead of waiting out the backoff.
export function noteProxyPoolHealthy(origin) {
  recoveryHolds.delete(origin);
}

function cooledProxies(items) {
  const cooled = [];
  const seen = new Set();
  for (const proxy of items) {
    if (!proxy || !proxy.enabled || !Number.isInteger(proxy.id) || seen.has(proxy.id)) continue;
    if ((proxy.fail_count ?? 0) > 0) {
      seen.add(proxy.id);
      cooled.push(proxy);
    }
  }
  return cooled;
}

async function recoverCooledProxiesOnce(setup, options) {
  const now = options.now ?? Date.now();
  const backoffMs = options.backoffMs ?? PROXY_RECOVERY_BACKOFF_MS;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const listed = await adminCall(setup, fetchFn, 'GET', 'proxies');
  const items = Array.isArray(listed?.items) ? listed.items : [];
  if (items.length === 0) return { action: 'empty', origin: setup.origin };
  const enabled = items.filter(proxy => proxy && proxy.enabled && Number.isInteger(proxy.id));
  const cooled = cooledProxies(items);
  if (cooled.length === 0) {
    if (enabled.length === 0) return { action: 'disabled', origin: setup.origin };
    const prevLift = lastLifts.get(setup.origin);
    if (prevLift && now < prevLift.until) {
      return { action: 'reset', ids: [], origin: setup.origin, backoffMs: prevLift.backoffMs, already: true };
    }
    return { action: 'stuck', origin: setup.origin };
  }
  const fingerprint = cooled.map(proxy => proxy.id).sort((a, b) => a - b).join(',');
  const hold = recoveryHolds.get(setup.origin);
  if (hold && hold.fingerprint === fingerprint && now < hold.until) {
    return { action: 'held', origin: setup.origin, backoffMs: hold.backoffMs };
  }
  await Promise.all(cooled.map(proxy => adminCall(setup, fetchFn, 'POST', `proxies/${proxy.id}/reset`)));
  recoveryHolds.set(setup.origin, { until: now + backoffMs, fingerprint, backoffMs });
  lastLifts.set(setup.origin, { until: now + backoffMs, backoffMs });
  return { action: 'reset', ids: cooled.map(proxy => proxy.id), origin: setup.origin, backoffMs };
}

// recoverCooledProxies lifts circuit breakers on enabled exits that have recorded failures, once
// per cooled set per origin until the backoff passes or a chat to that origin succeeds. Callers
// that arrive while a lift is in flight share that one attempt. It does not enable a proxy and
// does not write runtime config.
export function recoverCooledProxies(setup, options = {}) {
  if (!setup || typeof setup.origin !== 'string' || !setup.origin || typeof setup.adminToken !== 'string' || !setup.adminToken) {
    return Promise.reject(new Error(t(
      'The local backend\'s admin credentials are missing, so the proxy circuit breaker cannot be reset.',
      '缺少本地后端的管理凭据，无法重置代理熔断'
    )));
  }
  const key = setup.origin;
  if (!options.isolated && recoveryFlights.has(key)) return recoveryFlights.get(key);
  let wrapped;
  const run = (async () => {
    await Promise.resolve();
    return recoverCooledProxiesOnce(setup, options);
  })();
  wrapped = run.finally(() => {
    if (recoveryFlights.get(key) === wrapped) recoveryFlights.delete(key);
  });
  if (!options.isolated) recoveryFlights.set(key, wrapped);
  return wrapped;
}

// classifyProxyFailure names the two backend 502s a fully unusable pool produces: the breaker
// message, and a dial that never reached Gemini because the exit itself refused the connection.
export function classifyProxyFailure(message) {
  if (typeof message !== 'string' || !message) return null;
  if (message.includes('proxy_unavailable')) return 'unavailable';
  if (message.includes('upstream error:') && /connection refused/i.test(message) && /proxyconnect|socks connect|proxy/i.test(message)) {
    return 'dial';
  }
  return null;
}

function proxyDialWhere(message) {
  const v4 = /dial tcp (\d{1,3}(?:\.\d{1,3}){3}):(\d+)/.exec(message);
  if (v4) return `${v4[1]}:${v4[2]}`;
  const v6 = /dial tcp \[([^\]]+)\]:(\d+)/.exec(message);
  if (v6) return `[${v6[1]}]:${v6[2]}`;
  return '';
}

function recoveryWait(backoffMs) {
  const seconds = Math.max(1, Math.round((backoffMs ?? PROXY_RECOVERY_BACKOFF_MS) / 1000));
  if (isChinese()) {
    if (seconds % 60 === 0) return `${seconds / 60} 分钟`;
    return `${seconds} 秒`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return minutes === 1 ? '1 minute' : `${minutes} minutes`;
  }
  return seconds === 1 ? '1 second' : `${seconds} seconds`;
}

// explainProxyFailure is the toast text for those 502s. It names what to do next and that chat
// will not silently switch to a direct connection (the admin connectivity test still may).
export function explainProxyFailure(kind, upstreamMessage, recovery = {}) {
  const admin = recovery.origin ? `${recovery.origin}/admin` : t('the local admin panel', '本地管理面板');
  const wait = recoveryWait(recovery.backoffMs);
  if (kind === 'dial') {
    const where = proxyDialWhere(upstreamMessage);
    const target = where ? `${where} ` : '';
    const place = where ? ` at ${where}` : '';
    if (recovery.action === 'retried') {
      return t(
        `The proxy${place} refused the connection. The circuit breaker was reset once already, so this is not the usual 120-minute cooldown: check that the proxy is running and that the address and port are right. The plugin will not switch to a direct connection because of this.`,
        `代理连不上（${target}拒绝连接）。熔断已自动解开一次，所以不是在等约 120 分钟的冷却结束：请确认这个代理已启动、地址和端口正确。插件不会因此改走直连。`
      );
    }
    return t(
      `The proxy${place} refused the connection. Check that the proxy is running and that the address and port are right. The plugin will not switch to a direct connection.`,
      `代理连不上（${target}拒绝连接）。请确认代理已启动、地址和端口正确。插件不会改走直连。`
    );
  }
  if (recovery.action === 'disabled') {
    return t(
      `Every exit in the proxy pool is disabled, so the request was not sent. The plugin will not turn them back on, and it will not switch to a direct connection. Enable a working proxy at ${admin}, or clear the pool and try again. The admin panel's connectivity test can still succeed over a direct connection in this case. "Test model" and chat will not.`,
      `代理池里的出口都已停用，请求没有发出。插件不会自动重新启用它们，也不会改走直连。请到 ${admin} 启用可用代理，或清空代理池后再试。管理面板的连通性测试在这种情况下仍可能直连成功，「测试模型」和对话不会。`
    );
  }
  if (recovery.action === 'held') {
    return t(
      `Every proxy is in a circuit-breaker cooldown (about 120 minutes by default). The plugin already reset them once, but those exits are still unusable, so it did not reset them again (it will not reset them again within ${wait}). Check that the proxy is running and the address is right; wait and try again after it is fixed, or reset it manually at ${admin}. It will not switch to a direct connection (the admin panel's connectivity test may still show success).`,
      `代理都在熔断冷却中（默认约 120 分钟）。插件刚刚已重置过一次，但这些出口仍不可用，所以没有再次重置（${wait}内不会重复自动重置）。请确认代理已启动且地址正确；修好后稍等再测，或到 ${admin} 手动重置。不会自动改走直连（管理面板的连通性测试这时可能仍显示成功）。`
    );
  }
  if (recovery.action === 'error') {
    return t(
      `Every proxy is in a circuit-breaker cooldown or disabled, and the automatic reset failed (${recovery.message || 'unknown error'}). Reset them manually at ${admin}. The plugin will not switch to a direct connection.`,
      `代理都在熔断冷却或已停用，自动重置没有成功（${recovery.message || '未知错误'}）。请到 ${admin} 手动重置。插件不会改走直连。`
    );
  }
  if (recovery.action === 'empty' || recovery.action === 'stuck') {
    return t(
      `The proxy pool has no usable exit, so the request was not sent. Check at ${admin} whether a proxy is enabled and whether it is still in a circuit breaker. The plugin will not switch to a direct connection. The admin panel's connectivity test can still succeed over a direct connection.`,
      `代理池当前没有可用出口，请求没有发出。请到 ${admin} 查看代理是否启用、是否仍在熔断。插件不会改走直连，管理面板的连通性测试这时仍可能直连成功。`
    );
  }
  return t(
    'Every proxy is disabled or in a circuit-breaker cooldown (about 120 minutes by default), so the request was not sent. Reset the breaker or enable a proxy in the backend admin panel. The plugin will not turn on fallback_direct, so the admin panel\'s connectivity test can succeed while "Test model" and chat still fail.',
    '代理都已停用或在熔断冷却中（默认约 120 分钟），请求没有发出。请到后端管理面板重置熔断或启用代理。插件不会自动打开 fallback_direct，所以管理面板的连通性测试可能成功，而「测试模型」和对话仍会失败。'
  );
}
