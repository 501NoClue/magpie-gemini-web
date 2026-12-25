// Sign-in helpers for the one-click setup: turn what the user pasted into a Cookie header and
// add it to the local backend's account pool through its admin API.
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { t, isChinese } from './i18n.mjs';
import {
  parseCookieJsonEnvelope,
  parseCookiePairs,
  parseCookiePairsFromHeader,
  validateProxyUrlCore
} from './shared/cookies.mjs';
import {
  ADMIN_TIMEOUT_MS,
  adminCall,
  PROXY_RECOVERY_BACKOFF_MS,
  resetProxyRecoveryState,
  noteProxyPoolHealthy,
  recoverCooledProxies,
  classifyProxyFailure,
  explainProxyFailure
} from './proxy-recovery.mjs';

export {
  PROXY_RECOVERY_BACKOFF_MS,
  resetProxyRecoveryState,
  noteProxyPoolHealthy,
  recoverCooledProxies,
  classifyProxyFailure,
  explainProxyFailure
};

// Do not infer support from a version: upstream and local builds can have the same version
// while silently ignoring proxy_id. Recheck at submission too, in case the service restarted.
export async function requireLoginBackend(setup, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  let res, info;
  try {
    res = await fetchFn(`${setup.origin}/`, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    info = await res.json();
  } catch (err) {
    throw new Error(t(
      `Could not check whether the local Gemini Web backend can sign in (${setup.origin}): ${err.message}`,
      `无法确认本地 Gemini Web 后端的登录能力（${setup.origin}）：${err.message}`
    ));
  }
  if (info?.capabilities?.account_proxy_binding === true) return;
  const dataDir = options.dataDir || process.env.GEMINI_WEB_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'magpie-gemini-web');
  const platform = options.platform || process.platform;
  const script = fileURLToPath(new URL('../scripts/backend.mjs', import.meta.url));
  // PowerShell and POSIX shells both accept single-quoted literal arguments, but escape
  // apostrophes differently. Never interpolate credentials or proxy URLs into the hint.
  const quote = value => `'${value.replaceAll("'", platform === 'win32' ? "''" : "'\\''")}'`;
  const command = `node ${quote(script)} install --data-dir=${quote(path.resolve(dataDir))}`;
  const stop = platform === 'win32'
    ? t('end the gemini-web2api-go.exe for this data directory in Task Manager → Details', '在任务管理器的「详细信息」中结束本数据目录对应的 gemini-web2api-go.exe')
    : t('stop the gemini-web2api-go for this data directory in Activity Monitor or your process manager', '在活动监视器或进程管理器中停止本数据目录对应的 gemini-web2api-go');
  throw new Error(t(
    `The Gemini Web backend that is running cannot bind a proxy at sign-in. Upgrade it first. Quit Magpie, ${stop}, then run:\n${command}\nData directory: ${path.resolve(dataDir)}. If the download needs a proxy, set GEMINI_WEB_PROXY first. After the upgrade, open Magpie and sign in again; accounts and settings are kept.`,
    `正在运行的 Gemini Web 后端不支持登录时绑定代理，请先升级。先退出 Magpie，${stop}，再执行：\n${command}\n数据目录：${path.resolve(dataDir)}。如下载需要代理，请先设置 GEMINI_WEB_PROXY 环境变量。升级后重新打开 Magpie 并登录；账号和配置会保留。`
  ));
}

// The sign-in cookies a gemini.google.com request carries; without these the backend serves
// the request anonymously (or the account check fails). Since 2026-11-20, gemini.google.com
// redirects to the Google sign-in page when OSID is missing (upstream v4.31.1). A paste from
// a google.com page, or a copy of only the older seven names, drops it.
export const REQUIRED_COOKIES = ['SID', 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PSID', 'OSID'];

// Domains whose cookies the browser sends to gemini.google.com.
const GEMINI_COOKIE_DOMAIN = /^\.?(gemini\.)?google\.com$/i;

function buildCookieHeader(env) {
  if (!env.text) throw new Error(t(
    'No Cookie was received. Paste the cookie line from a gemini.google.com request header.',
    '没有收到 Cookie：请粘贴 gemini.google.com 请求头里 cookie 一行的值'
  ));

  const pairs = parseCookiePairs(env, { domainRe: GEMINI_COOKIE_DOMAIN });
  const cookies = new Map();
  for (const [name, value] of pairs) {
    if (!cookies.has(name)) cookies.set(name, value);
  }

  const missing = REQUIRED_COOKIES.filter(n => !cookies.has(n));
  if (missing.length) {
    throw new Error(isChinese()
      ? `Cookie 不完整，缺少 ${missing.join('、')}。请在开发者工具 Network 面板里，从发往 gemini.google.com 的请求的请求头复制 cookie 一行的完整值（不要从 Application 面板逐条复制）。`
      : `The Cookie is incomplete; missing ${missing.join(', ')}. In DevTools → Network, copy the full cookie line from a request to gemini.google.com (do not copy entries one by one from the Application panel).`);
  }
  return [...cookies].map(([n, v]) => `${n}=${v}`).join('; ');
}

// parseCookieInput accepts the Cookie request header (with or without the "cookie:" prefix),
// rows copied from DevTools' cookie table, or a JSON export, and returns a "k=v; k=v" header.
// It throws a message meant for the user when the sign-in cookies are missing.
export function parseCookieInput(input) {
  return buildCookieHeader(parseCookieJsonEnvelope(input));
}

// Pure ask() methods cannot declare an empty static select: Agent2API rejects empty select
// options with 502 for the whole provider. They also must not reuse the dynamic prompt's key:
// Agent2API keeps static prompts and drops an answered field whose key appears there, so the
// chosen account never reaches authorize(). Agent2API passes inputs whenever ask is a function.
// Magpie forwards inputs only when prompts.length > 0, so other hosts keep one inert text field.
export function dynamicAskPrompts(input, message) {
  if (input?.project?.id === 'agent2api') return [];
  const fields = message && typeof message === 'object' ? message : { message };
  return [{ type: 'text', key: 'dynamic_prompt', optional: true, condition: () => false, ...fields }];
}

const API_KEY_NEWLINE = /[\r\n]/;

// Same rules as credentials(): a key is a non-empty string with no newline. Checked before trim
// so a newline hidden after spaces is rejected rather than stored.
export function parseApiKeyInput(value) {
  if (typeof value !== 'string') throw new Error('API key must be a string');
  if (API_KEY_NEWLINE.test(value)) throw new Error('API key must not contain newline characters');
  const key = value.trim();
  if (!key) throw new Error('API key must not be empty');
  return key;
}

export function validateApiKeyPrompt(value) {
  try {
    parseApiKeyInput(value);
  } catch (err) {
    return err.message;
  }
}

// Hosts that declare prompts and authorize no longer draw their own API key box. The message
// must not mention Cookie, JSON, or PEM: Agent2API turns those labels into a multiline field.
export function apiKeyPrompt(message, placeholder, messages) {
  return {
    type: 'password',
    key: 'key',
    message,
    ...(messages ? { messages } : {}),
    placeholder,
    validate: validateApiKeyPrompt
  };
}

// Older hosts collect the key outside prompts and call authorize without it. Only a prompt that
// actually submitted `key` is validated and returned for the host to store.
export function extractApiKey(inputs) {
  if (!inputs || !Object.hasOwn(inputs, 'key')) return undefined;
  return parseApiKeyInput(inputs.key);
}

// authuser is the index in the exact browser session whose Cookie is copied, not an
// account ID. Reject malformed values before starting or mutating the local backend.
export function parseAuthuser(value) {
  if (value === undefined || value === null || value === '') return 0;
  const text = typeof value === 'string' ? value.trim() : String(value);
  if (!text && typeof value === 'string') return 0;
  const index = Number(text);
  if (!['string', 'number'].includes(typeof value) || !/^\d+$/.test(text) || !Number.isInteger(index) || index > 9) {
    throw new Error(t(
      'The account index must be an integer from 0 to 9: use the N from /u/N/app in the same window you copied the Cookie from. A single-account session can be left blank (0).',
      '账号索引须为 0–9 的整数：请填写复制 Cookie 的同一窗口中 /u/N/app 的 N；单账号会话可留空（0）'
    ));
  }
  return index;
}

// parseSignInPaste reads what was pasted into the one-click setup: the cookie, as
// parseCookieInput takes it, and the account index when the paste is a JSON object that names
// one ({"cookie": "...", "authuser": 4}), as a userscript copying from the /u/4/app tab can
// write it. authuser is undefined when the paste names none.
export function parseSignInPaste(input) {
  const env = parseCookieJsonEnvelope(input);
  const cookie = buildCookieHeader(env);
  let authuser;
  if (env.authuser !== undefined) {
    authuser = parseAuthuser(typeof env.authuser === 'number' ? String(env.authuser) : env.authuser);
  }
  return { cookie, authuser };
}

// validateProxyURL checks a proxy URL meant for the backend's proxy pool (http, https, socks5,
// or socks5h). An empty or omitted value returns '', meaning no proxy is set here.
export function validateProxyURL(proxy) {
  return validateProxyUrlCore(proxy, {
    messages: {
      notString: 'Invalid option proxy: must be a string',
      newline: 'Invalid proxy URL: must not contain newlines',
      invalidUrl: () => t(
        'Invalid proxy URL. Enter a full URL, for example http://127.0.0.1:7890 or socks5://127.0.0.1:1080.',
        '代理地址格式无效：请填写完整的 URL，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080'
      ),
      invalidProtocol: () => t(
        'The proxy URL must start with http://, https://, socks5://, or socks5h://.',
        '代理地址必须以 http://、https://、socks5:// 或 socks5h:// 开头'
      )
    }
  });
}

// ensureProxy makes sure the given proxy URL is present, enabled, and not circuit-broken in the
// backend's proxy pool before the backend reaches gemini.google.com to check a cookie.
export async function ensureProxy(setup, proxy, options = {}) {
  const url = validateProxyURL(proxy);
  if (!url) return null;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const name = options.name || 'Magpie';
  const listed = await adminCall(setup, fetchFn, 'GET', 'proxies');
  const items = Array.isArray(listed?.items) ? listed.items : [];
  const exact = items.find(p => p && p.url === url && Number.isInteger(p.id));
  if (exact) {
    if (!exact.enabled) {
      await adminCall(setup, fetchFn, 'PATCH', `proxies/${exact.id}`, { enabled: true });
    }
    if ((exact.fail_count ?? 0) > 0) {
      await adminCall(setup, fetchFn, 'POST', `proxies/${exact.id}/reset`);
    }
    return { id: exact.id, url };
  }
  const managed = items.find(p => p && p.name === name && Number.isInteger(p.id));
  if (managed) {
    await adminCall(setup, fetchFn, 'PATCH', `proxies/${managed.id}`, { name, url, enabled: true });
    if ((managed.fail_count ?? 0) > 0) {
      await adminCall(setup, fetchFn, 'POST', `proxies/${managed.id}/reset`);
    }
    return { id: managed.id, url };
  }
  const created = await adminCall(setup, fetchFn, 'POST', 'proxies', { name, url, weight: 1 });
  return { id: created.id, url };
}

// The check is the backend fetching gemini.google.com with the cookie, directly or through the
// backend's own proxy pool: neither Magpie's proxy nor HTTP_PROXY reach it.
function proxyHint(setup) {
  return t(
    `The backend does not use Magpie's proxy and does not read the system proxy (HTTP_PROXY / HTTPS_PROXY). If Google is only reachable through a proxy, enter the proxy address when signing in (or set the plugin option proxy / the GEMINI_WEB_PROXY environment variable, or add it to the proxy pool at ${setup.origin}/admin; the sign-in password is adminToken in secrets.json in the data directory), then try again.`,
    `后端不走 Magpie 的代理，也不读系统代理（HTTP_PROXY / HTTPS_PROXY）：需要代理才能访问 Google 的话，请在登录时填写代理地址（或设置插件选项 proxy / 环境变量 GEMINI_WEB_PROXY，也可以在管理面板 ${setup.origin}/admin 的代理池里添加，登录口令是数据目录 secrets.json 里的 adminToken），然后重试。`
  );
}

// checkFailure is the error for a check that came back not ok. The backend words the cookie's
// own verdicts (signed out, redirected to sign-in, rate limited) itself and prefixes everything
// else, a failed fetch of gemini.google.com among it, with "检测失败" (explainCookieFailure).
function checkFailure(setup, detail) {
  if (detail.startsWith('检测失败')) {
    return new Error(t(
      `The backend could not reach gemini.google.com to check this Cookie (${detail}). ${proxyHint(setup)}`,
      `后端没能访问 gemini.google.com 来检测这个 Cookie（${detail}）。${proxyHint(setup)}`
    ));
  }
  return new Error(t(
    `This Cookie cannot sign in to Gemini: ${detail || 'the check did not pass'}`,
    `这个 Cookie 无法登录 Gemini：${detail || '检测未通过'}`
  ));
}

function cookieSessionTokens(cookie) {
  let psid = '';
  let sapisid = '';
  for (const [name, value] of parseCookiePairsFromHeader(cookie)) {
    if (name === '__Secure-1PSID' && !psid) psid = value;
    else if (name === 'SAPISID' && !sapisid) sapisid = value;
  }
  return { psid, sapisid, sapisidTail: sapisid.length >= 4 ? sapisid.slice(-4) : '' };
}

function sameCookieSession(aTokens, bTokens) {
  if (aTokens.psid && bTokens.psid && aTokens.psid === bTokens.psid) return true;
  if (aTokens.sapisid && bTokens.sapisid && aTokens.sapisid === bTokens.sapisid) return true;
  return false;
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

// Removes superseded duplicate account rows after a newly imported cookie passes /check, so
// re-logging into an existing account does not leave two enabled rows competing on RotateCookies
// (#136, #83). Gracefully skips if the backend does not expose GET /admin/api/cookies.
async function removeSupersededAccounts(setup, fetchFn, addedId, cookie, authuser, options) {
  const duplicateIds = new Set();
  const incoming = cookieSessionTokens(cookie);
  const emailNorm = normalizeEmail(options.email);

  if (Array.isArray(options.existingAccounts)) {
    for (const acc of options.existingAccounts) {
      if (!acc || !Number.isInteger(acc.id) || acc.id === addedId) continue;
      if (emailNorm && normalizeEmail(acc.label) === emailNorm) {
        duplicateIds.add(acc.id);
        continue;
      }
      if ((acc.authuser ?? 0) === authuser && typeof acc.cookie === 'string' && acc.cookie) {
        if (sameCookieSession(cookieSessionTokens(acc.cookie), incoming)) {
          duplicateIds.add(acc.id);
        }
      }
    }
  }

  if (options.deduplicate === true || emailNorm) {
    try {
      const listed = await adminCall(setup, fetchFn, 'GET', 'cookies');
      const items = Array.isArray(listed?.items) ? listed.items : [];
      for (const item of items) {
        if (!item || !Number.isInteger(item.id) || item.id === addedId) continue;
        if (emailNorm && normalizeEmail(item.label) === emailNorm) {
          duplicateIds.add(item.id);
          continue;
        }
        if (incoming.sapisidTail && (item.authuser ?? 0) === authuser && item.sapisid_tail === incoming.sapisidTail) {
          duplicateIds.add(item.id);
        }
      }
    } catch {
      // Mock or legacy backends without GET /admin/api/cookies simply skip remote dedup.
    }
  }

  const replacedIds = [];
  for (const id of duplicateIds) {
    try {
      await adminCall(setup, fetchFn, 'DELETE', `cookies/${id}`);
      replacedIds.push(id);
    } catch {}
  }
  return replacedIds;
}

// Updates a newly imported account's label to its resolved Google email and removes any older
// row in the backend pool that carried the same email label (so fresh-window re-login replaces
// expired rows even when SAPISID changed). Best-effort: never fails sign-in on mock backends.
export async function syncImportedAccountIdentity(setup, accountId, email, options = {}) {
  const emailNorm = normalizeEmail(email);
  if (!emailNorm || !Number.isInteger(accountId)) return [];
  const fetchFn = options.fetchFn || globalThis.fetch;
  try {
    await adminCall(setup, fetchFn, 'PATCH', `cookies/${accountId}`, { label: email.trim() });
  } catch {}
  const replacedIds = [];
  try {
    const listed = await adminCall(setup, fetchFn, 'GET', 'cookies');
    const items = Array.isArray(listed?.items) ? listed.items : [];
    for (const item of items) {
      if (!item || !Number.isInteger(item.id) || item.id === accountId) continue;
      if (normalizeEmail(item.label) !== emailNorm) continue;
      try {
        await adminCall(setup, fetchFn, 'DELETE', `cookies/${item.id}`);
        replacedIds.push(item.id);
      } catch {}
    }
  } catch {}
  return replacedIds;
}

// importCookie adds the cookie to the backend's account pool and checks it signs in. An
// account that fails the check is removed again, and the error says why. When deduplicate is
// enabled (or existingAccounts/email is given), superseded duplicate rows for the same session
// or email are deleted after the new row passes verification.
export async function importCookie(setup, cookie, options = {}) {
  const authuser = parseAuthuser(options.authuser);
  const fetchFn = options.fetchFn || globalThis.fetch;
  await requireLoginBackend(setup, options);
  let proxyId = Number.isInteger(options.proxyId) ? options.proxyId : undefined;
  if (options.proxy) {
    const ensured = await ensureProxy(setup, options.proxy, { fetchFn });
    if (ensured && Number.isInteger(ensured.id)) proxyId = ensured.id;
  }
  const label = options.label || (options.email ? String(options.email).trim() : '') || `Magpie ${new Date().toISOString().slice(0, 10)}`;
  const added = await adminCall(setup, fetchFn, 'POST', 'cookies', {
    label,
    cookie,
    note: 'Added by Magpie one-click setup',
    authuser,
    ...(proxyId !== undefined ? { proxy_id: proxyId } : {})
  });
  if (!Number.isInteger(added.id)) throw new Error(t(
    'The local backend did not return an id for the new account.',
    '本地后端没有返回新账号的 id'
  ));

  let check;
  try {
    check = await adminCall(setup, fetchFn, 'POST', `cookies/${added.id}/check`, undefined,
      t(
        `The backend did not finish checking this Cookie within ${ADMIN_TIMEOUT_MS / 1000} seconds. The check needs the backend to reach gemini.google.com, and that step never returned, which usually means the backend cannot reach Google. ${proxyHint(setup)}`,
        `后端 ${ADMIN_TIMEOUT_MS / 1000} 秒内没检测完这个 Cookie：检测要由后端访问 gemini.google.com，这一步一直没有返回，多半是后端连不上 Google。${proxyHint(setup)}`
      ));
  } catch (err) {
    await adminCall(setup, fetchFn, 'DELETE', `cookies/${added.id}`).catch(() => {});
    throw err;
  }
  if (!check.ok) {
    await adminCall(setup, fetchFn, 'DELETE', `cookies/${added.id}`).catch(() => {});
    throw checkFailure(setup, check.detail || '');
  }

  let replacedIds = [];
  if (options.deduplicate === true || Array.isArray(options.existingAccounts) || options.email) {
    replacedIds = await removeSupersededAccounts(setup, fetchFn, added.id, cookie, authuser, options);
  }
  return {
    id: added.id,
    detail: check.detail || '',
    ...(replacedIds.length ? { replacedIds } : {})
  };
}
