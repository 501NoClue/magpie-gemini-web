import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n.mjs';
import { parseAuthuser } from '../setup.mjs';
import {
  COOKIE_NAME_RE,
  COOKIE_VALUE_FORBIDDEN_RE,
  DEFAULT_GOOGLE_COOKIE_DOMAIN_RE,
  parseCookieJsonEnvelope,
  parseCookiePairsFromTable,
  parseCookiePairsFromHeader
} from '../shared/cookies.mjs';
import { CAMOUFOX_EXECUTABLES, readFileTailSync, sleep } from './fs-util.mjs';
import { normalizeStudioProxy } from './config.mjs';
import { studioAdmin } from './admin.mjs';

export const STUDIO_REQUIRED_COOKIES = ['__Secure-1PSID', 'SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID'];

// How much of the end of backend.log camoufoxState reads for the download's size.
const LOG_TAIL_BYTES = 256 * 1024;
const CAMOUFOX_CACHE_MAX = 16;
const camoufoxSizeCache = new Map();

// Browser preparation runs in the backend independently of Magpie's ten-minute sign-in.
// A CLI timeout stops polling only; it never cancels the download or creates a login task.
export async function prepareStudioBrowser(local, options = {}) {
  const deadline = options.deadline ?? Date.now() + 60 * 60 * 1000;
  const request = (method, route) => studioAdmin(local, method, route, null, {
    fetchFn: options.fetchFn, timeoutMs: 10000
  });
  let status = await request('POST', '/api/camoufox/download');
  while (true) {
    const browser = status?.camoufox;
    if (!browser || typeof browser.ready !== 'boolean') throw new Error('This backend does not report browser preparation; use its account management page');
    options.onProgress?.(browser);
    if (browser.ready) return browser;
    if (browser.error && !browser.preparing) throw new Error(browser.error);
    if (Date.now() >= deadline) throw new Error('Browser preparation is still running in the backend. Check its management page; reconnect in Magpie after preparation finishes.');
    await sleep(Math.min(options.pollMs ?? 2000, Math.max(1, deadline - Date.now())));
    status = await request('GET', '/api/status');
  }
}

// runStudioAccountTask starts an asynchronous account task in AIStudio2API, polls it until
// completion or deadline, resolves the resulting account, and cleans up the task entry on exit.
async function runStudioAccountTask(local, spec, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  const deadline = options.deadline ?? (Date.now() + spec.defaultTimeoutMs);
  const pollMs = options.pollMs ?? 250;
  const request = async (method, route, body = null) => {
    const timeout = cause => Object.assign(new Error(spec.timeoutMessage, { cause }), { timedOut: true });
    if (Date.now() >= deadline) throw timeout();
    try {
      return await studioAdmin(local, method, route, body, {
        fetchFn, timeoutMs: Math.max(1, Math.min(10000, deadline - Date.now()))
      });
    } catch (err) {
      // A deadline can expire inside fetch/body consumption, not just between task polls.
      // Keep shorter request timeouts distinct from exhaustion of the whole login budget.
      if (!err.foreign && Date.now() >= deadline &&
          [err.name, err.cause?.name].some(name => name === 'TimeoutError' || name === 'AbortError')) throw timeout(err);
      throw err;
    }
  };
  let res;
  try {
    res = await request('POST', spec.pathname, spec.body);
  } catch (err) {
    if (spec.onPostError) throw spec.onPostError(err);
    throw err;
  }
  if (res?.account && !res?.task) return res.account;
  const taskId = res?.task?.id;
  if (typeof taskId !== 'string' || !taskId) {
    throw new Error(spec.startError);
  }
  try {
    let task = res.task;
    while (task.state === 'running' || task.state === 'pending') {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const err = new Error(spec.timeoutMessage);
        err.timedOut = true;
        throw err;
      }
      await sleep(Math.min(pollMs, remaining));
      if (Date.now() >= deadline) {
        const err = new Error(spec.timeoutMessage);
        err.timedOut = true;
        throw err;
      }
      const list = await request('GET', '/api/accounts/tasks');
      task = Array.isArray(list?.tasks) ? list.tasks.find(t => t?.id === taskId) : null;
      if (!task) throw new Error(spec.missingError);
    }
    const item = Array.isArray(task.items) ? task.items[0] : null;
    if (task.state === 'failed' || item?.state === 'failed') {
      throw new Error(item?.error || spec.failFallback);
    }
    if (task.state !== 'done') {
      throw new Error(`${spec.stateErrorPrefix}: ${task.state}`);
    }
    const accountsRes = await request('GET', '/api/accounts');
    const accounts = Array.isArray(accountsRes?.accounts) ? accountsRes.accounts : [];
    const wanted = String(spec.accountId || item?.label || '').trim().toLowerCase();
    return (wanted && accounts.find(a => a && (String(a.id || '').toLowerCase() === wanted || String(a.label || '').toLowerCase() === wanted))) || null;
  } finally {
    await studioAdmin(local, 'DELETE', `/api/accounts/tasks/${encodeURIComponent(taskId)}`, null, {
      fetchFn,
      timeoutMs: 3000
    }).catch(() => {});
  }
}

// studioLogin starts an AIStudio2API account login (accountId null) or relogin task, waits for it
// to finish, and deletes the task on exit (which cancels a running task and closes its browser
// window if the deadline passes first).
export async function studioLogin(local, accountId = null, options = {}) {
  const pathname = accountId ? `/api/accounts/${encodeURIComponent(accountId)}/login` : '/api/accounts';
  return runStudioAccountTask(local, {
    pathname,
    body: {},
    accountId,
    defaultTimeoutMs: 15 * 60 * 1000,
    timeoutMessage: 'Login timed out',
    startError: 'AIStudio2API did not start a login task',
    missingError: 'Login task disappeared before completion',
    failFallback: 'Google login failed',
    stateErrorPrefix: 'Unexpected login task state'
  }, options);
}

function collectValidStudioPairs(pairs) {
  const cookies = new Map();
  for (const [rawName, rawValue] of pairs) {
    const name = String(rawName ?? '').trim();
    const value = String(rawValue ?? '').trim();
    if (!name || !value || !COOKIE_NAME_RE.test(name) || COOKIE_VALUE_FORBIDDEN_RE.test(value)) continue;
    if (!cookies.has(name)) cookies.set(name, value);
  }
  const missing = STUDIO_REQUIRED_COOKIES.filter(n => !cookies.has(n));
  if (missing.length) {
    throw new Error(t(
      `The Cookie is incomplete; missing ${missing.join(', ')}. In DevTools → Network, copy the full cookie line from a request to aistudio.google.com, or paste a Cookie-Editor JSON export.`,
      `Cookie 不完整，缺少 ${missing.join('、')}。请在开发者工具 Network 面板里，从发往 aistudio.google.com 的请求的请求头复制 cookie 一行的完整值，或粘贴 Cookie-Editor 导出的 JSON。`
    ));
  }
  return [...cookies].map(([n, v]) => `${n}=${v}`).join('; ');
}

function normalizeStudioCookieEntries(entries) {
  const kept = [];
  const names = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const value = typeof entry.value === 'string' ? entry.value.trim() : '';
    if (!name || !value || !COOKIE_NAME_RE.test(name) || COOKIE_VALUE_FORBIDDEN_RE.test(value)) continue;
    const rawDomain = typeof entry.domain === 'string' ? entry.domain.trim() : '';
    if (rawDomain && !DEFAULT_GOOGLE_COOKIE_DOMAIN_RE.test(rawDomain)) continue;
    const domain = rawDomain || (name.startsWith('__Host-') ? 'aistudio.google.com' : '.google.com');
    kept.push({ ...entry, name, value, domain });
    names.add(name);
  }
  const missing = STUDIO_REQUIRED_COOKIES.filter(n => !names.has(n));
  if (missing.length) {
    throw new Error(t(
      `The Cookie is incomplete; missing ${missing.join(', ')}. Copy the full Cookie from aistudio.google.com, or paste a Cookie-Editor JSON export that includes the Google sign-in cookies.`,
      `Cookie 不完整，缺少 ${missing.join('、')}。请从 aistudio.google.com 复制完整 Cookie，或粘贴包含 Google 登录 Cookie 的 Cookie-Editor JSON。`
    ));
  }
  return kept;
}

// parseStudioCookiePaste parses a Cookie header, wrapped multiline header, DevTools cookie table,
// Netscape cookies.txt, or JSON export (preserving optional JSON `authuser`) into { cookies, authuser }.
export function parseStudioCookiePaste(input) {
  const env = parseCookieJsonEnvelope(input);
  if (!env.text) {
    throw new Error(t(
      'No Cookie was received. Paste the cookie line from an aistudio.google.com request header, or a Cookie-Editor JSON export / Netscape cookies.txt.',
      '没有收到 Cookie：请粘贴 aistudio.google.com 请求头里 cookie 一行的值，或 Cookie-Editor 导出的 JSON / Netscape cookies.txt'
    ));
  }
  if (env.jsonError) {
    throw new Error(t('The Cookie JSON is invalid. Check that the copy is complete.', 'Cookie JSON 格式无效，请检查是否完整复制'));
  }

  const authuser = env.authuser;
  if (env.json !== null) {
    if (Array.isArray(env.json)) {
      return { cookies: JSON.stringify(normalizeStudioCookieEntries(env.json)), authuser };
    }
    if (typeof env.json === 'object') {
      if (Array.isArray(env.json.cookies)) {
        return {
          cookies: JSON.stringify({ ...env.json, cookies: normalizeStudioCookieEntries(env.json.cookies) }),
          authuser
        };
      }
      if (typeof env.json.cookie !== 'string') {
        const pairs = Object.entries(env.json).filter(([key, val]) => key !== 'authuser' && typeof val === 'string');
        return { cookies: collectValidStudioPairs(pairs), authuser };
      }
    }
  }

  const headerText = env.cookie;
  if (!headerText) {
    throw new Error(t(
      'No Cookie was received. Paste the cookie line from an aistudio.google.com request header.',
      '没有收到 Cookie：请粘贴 aistudio.google.com 请求头里 cookie 一行的值'
    ));
  }

  if (headerText.includes('\t')) {
    const netscapeLines = [];
    const netscapePairs = [];
    let sawNetscape = false;
    for (const rawLine of headerText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#') && !/^#HttpOnly_/i.test(line)) continue;
      const cols = rawLine.split('\t');
      if (cols.length >= 7 && /^(true|false)$/i.test(cols[1].trim()) && /^(true|false)$/i.test(cols[3].trim()) && /^\d+$/.test(cols[4].trim())) {
        sawNetscape = true;
        const cleanDomain = cols[0].trim().replace(/^#HttpOnly_/i, '');
        const name = cols[5].trim();
        const value = cols[6].trim();
        if (DEFAULT_GOOGLE_COOKIE_DOMAIN_RE.test(cleanDomain) && COOKIE_NAME_RE.test(name) && value && !COOKIE_VALUE_FORBIDDEN_RE.test(value)) {
          netscapeLines.push([cleanDomain, cols[1].trim(), cols[2].trim(), cols[3].trim(), cols[4].trim(), name, value].join('\t'));
          netscapePairs.push([name, value]);
        }
      }
    }
    if (sawNetscape && netscapeLines.length) {
      collectValidStudioPairs(netscapePairs);
      return { cookies: netscapeLines.join('\n'), authuser };
    }
    const tablePairs = parseCookiePairsFromTable(headerText, { domainRe: DEFAULT_GOOGLE_COOKIE_DOMAIN_RE });
    if (tablePairs.length) {
      return { cookies: collectValidStudioPairs(tablePairs), authuser };
    }
  }

  return { cookies: collectValidStudioPairs(parseCookiePairsFromHeader(headerText)), authuser };
}

// parseStudioCookieInput normalizes a Cookie header, wrapped multiline header, DevTools cookie table,
// Netscape cookies.txt, or JSON export into a form AIStudio2API's import/cookies endpoint accepts.
export function parseStudioCookieInput(input) {
  return parseStudioCookiePaste(input).cookies;
}

// studioImportCookie imports Google cookies into AIStudio2API headlessly via /api/accounts/import/cookies
// so Docker and remote deployments can sign in without opening a 127.0.0.1 browser window.
export async function studioImportCookie(local, cookies, options = {}) {
  const paste = parseStudioCookiePaste(cookies);
  const hasExplicitAuthuser = options.authuser !== undefined && options.authuser !== null && String(options.authuser).trim() !== '';
  const authUser = parseAuthuser(hasExplicitAuthuser ? options.authuser : paste.authuser);
  const proxy = normalizeStudioProxy(options.proxy ?? '');
  const email = String(options.email || '').trim();
  return runStudioAccountTask(local, {
    pathname: '/api/accounts/import/cookies',
    body: {
      items: [{ email, cookies: paste.cookies, cdp: '', auth_user: authUser }],
      proxy,
      locale: '',
      timezone: ''
    },
    accountId: email || null,
    defaultTimeoutMs: 5 * 60 * 1000,
    timeoutMessage: t('Cookie import timed out', 'Cookie 导入超时'),
    startError: t('AIStudio2API did not start a cookie import task', 'AIStudio2API 没有开始 Cookie 导入任务'),
    missingError: t('Cookie import task disappeared before completion', 'Cookie 导入任务在完成前消失了'),
    failFallback: t('Cookie import failed', 'Cookie 导入失败'),
    stateErrorPrefix: t('Unexpected cookie import task state', 'Cookie 导入任务状态异常'),
    onPostError: err => {
      if (/\bHTTP (404|405)\b/.test(err.message)) {
        return new Error(t(
          'This AIStudio2API version has no Cookie import API (update AIStudio2API, or use the account admin page / browser sign-in)',
          '当前 AIStudio2API 版本不支持 Cookie 导入接口（请更新 AIStudio2API，或使用账号管理页 / 浏览器登录）'
        ), { cause: err });
      }
      return err;
    }
  }, options);
}

// Upstream chooses and validates its browser version. Report installed files and download
// progress without tying readiness to a version bundled with this plugin.
export function camoufoxState(dataDir, platform = process.platform, env = process.env) {
  const exe = CAMOUFOX_EXECUTABLES[platform];
  if (!exe || env.CAMOUFOX_PATH?.trim()) return { ready: true };
  const runtime = path.join(dataDir, 'runtime');
  const candidates = [path.join(runtime, 'camoufox', exe), path.join(dataDir, 'package', 'runtime', 'camoufox', exe)];
  if (platform === 'win32' && env.LOCALAPPDATA) candidates.push(path.join(env.LOCALAPPDATA, 'camoufox', 'camoufox', 'Cache', exe));
  if (candidates.some(candidate => { try { return fs.statSync(candidate).isFile(); } catch { return false; } })) return { ready: true };

  let names = [];
  try { names = fs.readdirSync(runtime); } catch {}
  const part = names.find(n => /^camoufox-.+\.zip\.part$/.test(n));
  let received = 0;
  try { if (part) received = fs.statSync(path.join(runtime, part)).size; } catch {}
  const total = camoufoxSize(path.join(dataDir, 'backend.log'));
  return {
    ready: false,
    received,
    // the log rounds the size down to a MiB
    total: total && Math.max(total, received),
    unpacking: names.some(n => n.startsWith('.camoufox-stage-'))
  };
}

// Camoufox download logs retain size_mib across UI languages. Ignore unrelated downloads.
function camoufoxSize(logPath) {
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    camoufoxSizeCache.delete(logPath);
    return 0;
  }
  const cached = camoufoxSizeCache.get(logPath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.total;
  }
  const tail = readFileTailSync(logPath, LOG_TAIL_BYTES);
  let total = 0;
  if (tail) {
    const lines = tail.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('size_mib')) continue;
      try {
        const entry = JSON.parse(line);
        if (!/camoufox/i.test(entry.msg || '')) continue;
        const mib = entry.size_mib;
        if (Number.isFinite(mib) && mib > 0) {
          total = mib * 1024 * 1024;
          break;
        }
      } catch {}
    }
  }
  if (camoufoxSizeCache.size >= CAMOUFOX_CACHE_MAX) {
    const oldest = camoufoxSizeCache.keys().next().value;
    if (oldest !== undefined) camoufoxSizeCache.delete(oldest);
  }
  camoufoxSizeCache.set(logPath, { size: stat.size, mtimeMs: stat.mtimeMs, total });
  return total;
}
