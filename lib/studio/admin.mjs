import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { Readable } from 'node:stream';
import { singleFlight } from '../shared/fs-utils.mjs';
import { studioDataDir, studioCommand, sleep } from './fs-util.mjs';
import { localStudio, readStudioEnv, pluginProxy, proxyList, redactProxy } from './config.mjs';
import { launchRecord } from './process.mjs';
import { magpieServiceProxy, magpieStudioAccountHint } from './magpie-proxy.mjs';

const adminSessions = new Map();
const inFlightLogins = new Map();
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export function clearAdminSessions(origin = undefined) {
  if (!origin) {
    adminSessions.clear();
    return;
  }
  const prefix = `${origin}\n`;
  for (const key of adminSessions.keys()) {
    if (key.startsWith(prefix)) adminSessions.delete(key);
  }
}

// nodeFetch is fetch over node:http, bounded only by its signal.
export function nodeFetch(url, init = {}) {
  return new Promise((resolve, reject) => {
    const options = { method: init.method, headers: Object.fromEntries(new Headers(init.headers)), signal: init.signal };
    const req = http.request(url, options, res => {
      const headers = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      const nullBody = NULL_BODY_STATUSES.has(res.statusCode);
      if (nullBody) res.resume();
      try {
        resolve(new Response(nullBody ? null : Readable.toWeb(res), { status: res.statusCode, headers }));
      } catch (err) {
        res.resume();
        reject(err);
      }
    });
    req.on('error', reject);
    req.end(init.body ?? undefined);
  });
}

async function cancelBody(res) {
  try {
    await res?.body?.cancel();
  } catch {}
}

async function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.catch(() => {});
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export async function studioAdmin(local, method, pathname, body = null, options = {}) {
  if (!local || typeof local !== 'object') {
    throw new Error('localStudio configuration required for studioAdmin');
  }
  const fetchFn = options.fetchFn || globalThis.fetch;
  const origin = local.origin;
  const sessionKey = `${origin}\n${local.adminUsername}\n${local.adminPassword}`;

  let timeoutMs = options.timeoutMs;
  if (!timeoutMs) {
    if (pathname === '/api/accounts' && method.toUpperCase() === 'POST') {
      timeoutMs = 15 * 60 * 1000;
    } else if (pathname.includes('/control/start')) {
      timeoutMs = 180 * 1000;
    } else {
      timeoutMs = 5 * 1000;
    }
  }

  function requestSignal(ms) {
    const timeout = AbortSignal.timeout(ms);
    return options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  }

  async function login() {
    const loginUrl = `${origin}/api/auth/login`;
    let res;
    try {
      res = await fetchFn(loginUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: local.adminUsername, password: local.adminPassword }),
        redirect: 'error',
        // Fixed ceiling so one caller's tight remaining deadline never fails a shared peer login.
        signal: AbortSignal.timeout(10000)
      });
    } catch (err) {
      adminSessions.delete(sessionKey);
      if (err.foreign) throw err;
      if (err.cause?.message?.includes('redirect') || err.message?.includes('redirect')) {
        const e = new Error('Admin login returned redirect; foreign listener detected');
        e.foreign = true;
        throw e;
      }
      throw err;
    }
    try {
      if (res.status >= 300 && res.status < 400) {
        adminSessions.delete(sessionKey);
        const err = new Error('Admin login returned redirect; foreign listener detected');
        err.foreign = true;
        throw err;
      }
      if (!res.ok) {
        adminSessions.delete(sessionKey);
        const err = new Error(`Admin login failed: HTTP ${res.status}`);
        err.status = res.status;
        // A server error or a rate limit is the service having trouble; any other refusal of this
        // setup's credentials means the service isn't this setup's.
        err.foreign = res.status < 500 && res.status !== 429;
        throw err;
      }
      // Each Set-Cookie on its own: joined, a cookie set after another one isn't found by name.
      const cookie = res.headers.getSetCookie()
        .map(line => /^\s*(aistudio_admin=[^;]+)/.exec(line)?.[1])
        .find(Boolean);
      if (!cookie) {
        const err = new Error('Admin login did not provide aistudio_admin session cookie');
        err.foreign = true;
        throw err;
      }
      adminSessions.set(sessionKey, cookie);
      return cookie;
    } finally {
      await cancelBody(res);
    }
  }

  function sharedLogin() {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
    }
    const loginSignal = requestSignal(Math.min(timeoutMs, 10000));
    return awaitWithSignal(singleFlight(inFlightLogins, sessionKey, login), loginSignal);
  }

  if (options.signal?.aborted) {
    throw options.signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
  }
  let cookie = adminSessions.get(sessionKey);
  if (!cookie) {
    cookie = await sharedLogin();
  }

  async function executeRequest(activeCookie) {
    const url = `${origin}${pathname}`;
    const headers = new Headers();
    if (activeCookie) headers.set('Cookie', activeCookie);
    let payload = null;
    if (body !== null && body !== undefined) {
      if (typeof body === 'object') {
        payload = JSON.stringify(body);
        headers.set('Content-Type', 'application/json');
      } else {
        payload = String(body);
      }
    }
    // Bun's fetch drops a connection idle for 300 s; the signal sets the deadline instead.
    return fetchFn(url, {
      method,
      headers,
      body: payload,
      redirect: 'error',
      timeout: false,
      signal: requestSignal(timeoutMs)
    });
  }

  let res;
  try {
    res = await executeRequest(cookie);
  } catch (err) {
    if (err.foreign) throw err;
    if (err.cause?.message?.includes('redirect') || err.message?.includes('redirect')) {
      const e = new Error(`Admin request ${method} ${pathname} returned redirect; foreign listener detected`);
      e.foreign = true;
      throw e;
    }
    const e = new Error(`Admin request ${method} ${pathname} failed: ${err.message}`, { cause: err });
    if (err.code) e.code = err.code;
    throw e;
  }

  if (res.status >= 300 && res.status < 400) {
    await cancelBody(res);
    const err = new Error(`Admin request ${method} ${pathname} returned redirect; foreign listener detected`);
    err.foreign = true;
    throw err;
  }

  if (res.status === 401) {
    await cancelBody(res);
    const current = adminSessions.get(sessionKey);
    if (current && current !== cookie) {
      cookie = current;
    } else {
      if (current === cookie) adminSessions.delete(sessionKey);
      cookie = await sharedLogin();
    }
    try {
      res = await executeRequest(cookie);
    } catch (err) {
      if (err.foreign) throw err;
      if (err.cause?.message?.includes('redirect') || err.message?.includes('redirect')) {
        const e = new Error(`Admin request ${method} ${pathname} returned redirect on retry`);
        e.foreign = true;
        throw e;
      }
      const e = new Error(`Admin request ${method} ${pathname} retry failed: ${err.message}`, { cause: err });
      if (err.code) e.code = err.code;
      throw e;
    }
    if (res.status >= 300 && res.status < 400) {
      await cancelBody(res);
      const err = new Error(`Admin request ${method} ${pathname} returned redirect on retry`);
      err.foreign = true;
      throw err;
    }
  }

  if (res.status === 204) {
    await cancelBody(res);
    return null;
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('application/json')) {
    let json;
    try {
      json = await res.json();
    } catch (parseErr) {
      if (!res.ok) {
        const err = new Error(`Admin request failed: HTTP ${res.status}`, { cause: parseErr });
        err.status = res.status;
        throw err;
      }
      throw parseErr;
    }
    if (!res.ok) {
      const err = new Error(json?.error?.message || json?.message || `Admin request failed: HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  const text = await res.text();
  if (!res.ok) {
    const err = new Error(`Admin request failed: HTTP ${res.status}: ${text.slice(0, 500)}`);
    err.status = res.status;
    throw err;
  }
  return text;
}

// Give the browser the same authenticated management session as the plugin. Validate it with
// a protected endpoint first, so a stale session is renewed by studioAdmin's usual 401 retry.
// Only the local sign-in page uses this value, in an HttpOnly Set-Cookie response.
export async function studioBrowserSession(local, options = {}) {
  await studioAdmin(local, 'GET', '/api/accounts', null, options);
  return adminSessions.get(`${local.origin}\n${local.adminUsername}\n${local.adminPassword}`);
}

export async function studioAccounts(options = {}) {
  const local = options.local || localStudio(options);
  if (!local) return [];
  const res = await studioAdmin(local, 'GET', '/api/accounts', null, options);
  const accounts = Array.isArray(res?.accounts) ? res.accounts : [];
  return accounts.filter(a => a.enabled !== false);
}

// studioProxy is how the running service reaches Google:
//   active  the proxy it goes out through now ('' for none), and source where that comes from (a
//           PROXY_SOURCES key; 'unknown' when the service can't tell it from a change not yet applied);
//   saved   the proxy saved in .env, as the admin page shows it;
//   overridden, when another one is used over a saved one: whose it is ('option' or 'env'), or
//           'unknown' when the service was started with another one in its environment and
//           nothing tells whose;
//   pending what it takes for the one set (wanted, from wantedSource) to apply: 'restart', the
//           service must start again; 'generation', its generation service must; null, nothing.
// A standalone caller (the CLI) doesn't know the plugin's options, so it can't tell what the
// service will be started with next: it reads what it was started with from the launch record.
// Passwords are hidden.
export async function studioProxy(local, options = {}) {
  const envValues = options.env ?? readStudioEnv(local.dataDir);
  const saved = proxyList(envValues.PROXY).join(',');
  const override = options.standalone ? null : pluginProxy(options.proxy);
  const cfg = await studioAdmin(local, 'GET', '/api/config', null, {
    timeoutMs: 3000,
    fetchFn: options.fetchFn,
    signal: options.signal
  });
  // What the service reads as its PROXY now: .env, or the environment it was started with over it
  const loaded = proxyList(cfg?.proxy).join(',');
  const active = proxyList(cfg?.active_proxy).join(',');

  const magpieAccounts = [];
  if (!override && !options.standalone && options.magpieDir) {
    try {
      for (const name of fs.readdirSync(path.join(local.dataDir, 'auth'))) {
        magpieAccounts.push({ id: name });
      }
    } catch {}
  }
  const magpie = !override && !options.standalone
    ? magpieServiceProxy(options.magpieDir, {
      account: magpieStudioAccountHint(options.magpieDir, options.magpieAccount),
      accounts: magpieAccounts
    })
    : { owned: false };
  let want = override ? override.proxy : (magpie.owned ? magpie.proxy : saved);
  let wantedSource = override ? override.source : (magpie.owned ? magpie.source : 'saved');
  let overridden = override && saved && saved !== override.proxy ? override.source : null;
  if (!override && magpie.owned && saved && saved !== magpie.proxy) overridden = magpie.source;
  if (options.standalone && loaded !== saved) {
    // Started with another proxy in its environment: one of the plugin's, which applies as long as
    // it is set, or, with no record of whose, one a restart may or may not set again
    const launched = launchRecord(local.dataDir)?.proxy;
    overridden = launched || 'unknown';
    if (launched) {
      want = loaded;
      wantedSource = launched;
    }
  }

  let pending = null;
  if (loaded !== want) pending = 'restart';
  else if (want && active !== want) pending = 'generation';
  // Saved none, going out through one: the system's, or one saved before that the generation
  // service still has. A change not yet applied leaves which it is open.
  const unsure = !want && active && cfg?.service_restart_required === true;
  if (unsure) pending = 'generation';

  let source;
  if (!active) source = 'direct';
  else if (unsure) source = 'unknown';
  else if (pending) source = 'startup';
  else if (!loaded) {
    // An older plugin started it, maybe with a proxy in its environment, which the system's can't
    // be told from
    const record = launchRecord(local.dataDir);
    source = record && record.proxyEnv !== 'none' ? 'legacy' : 'system';
  } else source = wantedSource;

  return {
    active: redactProxy(active),
    source,
    saved: redactProxy(saved),
    overridden,
    wanted: redactProxy(want),
    wantedSource,
    pending
  };
}

// Codes that mean some other transport failure. They must not be read as "nothing is listening",
// or a stuck service would be replaced.
const OTHER_TRANSPORT = new Set([
  'ETIMEDOUT', 'ECONNRESET', 'ECONNABORTED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'EPIPE', 'EHOSTDOWN', 'timeout', 'aborted', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET'
]);

// Agent2API's script.http.open reports reqwest failures as code "internal" and leaves Rust's
// "Connection refused (os error 111)" only in the message (61 on macOS, 10061 on Windows).
function refusedText(message, code) {
  if (typeof message !== 'string') return false;
  if (/connection refused \(os error (?:61|111|10061)\)/i.test(message)) return true;
  return code === 'internal' && /connection refused/i.test(message);
}

export function isConnectRefused(err) {
  if (!err || typeof err !== 'object') return false;
  const visited = new Set();
  const walk = current => {
    if (!current || typeof current !== 'object' || visited.has(current)) return false;
    visited.add(current);
    if (current.code === 'ECONNREFUSED' || current.code === 'ConnectionRefused' || current.code === 'ENOENT') return true;
    if (!OTHER_TRANSPORT.has(current.code) && refusedText(current.message, current.code)) return true;
    if (Array.isArray(current.errors)) {
      for (const sub of current.errors) {
        if (walk(sub)) return true;
      }
    }
    return walk(current.cause);
  };
  return walk(err);
}

// Identify this instance through admin authentication, status shape and API-key verification.
// The executable version is informational; upgrades and downgrades belong to the user.
export async function checkStudioHealth(local, fetchFn) {
  let status;
  try {
    status = await studioAdmin(local, 'GET', '/api/status', null, { fetchFn, timeoutMs: 2000 });
  } catch (err) {
    if (isConnectRefused(err)) {
      return { state: 'down', reason: 'ECONNREFUSED' };
    }
    return { state: err.foreign ? 'foreign' : 'unresponsive', reason: err.message };
  }

  if (!status || typeof status !== 'object') {
    return { state: 'foreign', reason: 'Status response is not an object' };
  }
  if (typeof status.ready !== 'boolean' || typeof status.running !== 'boolean') {
    return { state: 'foreign', reason: 'Missing boolean ready or running in status' };
  }
  if (!status.accounts || typeof status.accounts !== 'object') {
    return { state: 'foreign', reason: 'Missing accounts object in status' };
  }

  if (status.ready) {
    try {
      const modelsRes = await fetchFn(`${local.baseURL}/models`, {
        headers: { Authorization: `Bearer ${local.apiKey}` },
        redirect: 'error',
        signal: AbortSignal.timeout(2000)
      });
      await cancelBody(modelsRes);
      if (modelsRes.status === 401 || (modelsRes.status >= 300 && modelsRes.status < 400)) {
        return { state: 'foreign', reason: 'Models auth key mismatch' };
      }
    } catch (err) {
      if (isConnectRefused(err)) {
        return { state: 'down', reason: 'ECONNREFUSED' };
      }
      return { state: 'unresponsive', reason: err.message };
    }
  }

  return { state: 'up', status };
}

// settle waits out a service that answers but not properly, as one does while it starts, for up
// to ms.
export async function settle(local, health, fetchFn, ms) {
  const deadline = Date.now() + ms;
  while (health.state === 'unresponsive' && Date.now() < deadline) {
    await sleep(250);
    health = await checkStudioHealth(local, fetchFn);
  }
  return health;
}

export function portTaken(local) {
  return new Error(`Port ${local.port} is already used by another service; change "port" in ${path.join(local.dataDir, 'config.json')}`);
}

export function notResponding(local, health) {
  return new Error(`The AI Studio service on port ${local.port} is not responding (${health.reason}). If it is stuck, run: ${studioCommand('stop', { dataDir: local.dataDir })}; if another program uses the port, change "port" in ${path.join(local.dataDir, 'config.json')}`);
}

export async function studioStatus(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  const platform = options.platform || process.platform;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const local = localStudio({ dataDir, platform });
  if (!local) return { status: 'not_installed', dataDir };

  const details = {
    port: local.port, dataDir, backendMode: local.backendMode, binaryPath: local.binaryPath
  };
  const health = await checkStudioHealth(local, fetchFn);
  if (health.state === 'up') {
    return { ...health.status, status: 'running', ...details };
  }
  if (health.state === 'down') {
    return { status: 'stopped', ...details };
  }
  return { status: health.state, reason: health.reason, ...details };
}
