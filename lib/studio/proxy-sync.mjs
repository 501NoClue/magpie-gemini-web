import fs from 'node:fs';
import path from 'node:path';
import { writePrivateJson } from './fs-util.mjs';
import {
  pluginProxy,
  proxyList,
  readStudioEnv,
  saveStudioProxy,
  localStudio,
  normalizeStudioProxy
} from './config.mjs';
import { studioAdmin } from './admin.mjs';
import {
  magpieServiceProxy,
  magpieStudioAccountHint,
  resolveMagpieAccountProxy,
  resolveMagpieStudioProxy
} from './magpie-proxy.mjs';

function firstProxy(value) {
  return proxyList(value)[0] ?? '';
}

function accountConfigPath(dataDir, name) {
  return path.join(dataDir, 'auth', name, 'account.json');
}

function readAccountConfig(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function listStudioAccountConfigs(dataDir) {
  const authDir = path.join(dataDir, 'auth');
  let names = [];
  try {
    names = fs.readdirSync(authDir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const filePath = accountConfigPath(dataDir, name);
    const config = readAccountConfig(filePath);
    if (config) out.push({ id: name, filePath, config });
  }
  return out;
}

function writeAccountProxyFile(entry, proxy) {
  if (String(entry.config.proxy ?? '') === proxy) return false;
  writePrivateJson(entry.filePath, { ...entry.config, proxy }, 0o600);
  return true;
}

function accountProxyTarget(magpieDir, account, current) {
  const resolved = resolveMagpieAccountProxy(magpieDir, account);
  if (resolved.owned) return resolved.proxy;
  return current.owned ? current.proxy : null;
}

async function syncAccountProxiesViaApi(local, magpieDir, current, options = {}) {
  const listed = await studioAdmin(local, 'GET', '/api/accounts', null, {
    fetchFn: options.fetchFn,
    timeoutMs: 3000,
    signal: options.signal
  });
  const accounts = Array.isArray(listed?.accounts) ? listed.accounts : [];
  const wantedService = magpieServiceProxy(magpieDir, {
    account: options.magpieAccount,
    accounts
  }).proxy;
  let changed = false;
  for (const account of accounts) {
    const id = typeof account?.id === 'string' ? account.id : '';
    if (!id) continue;
    const proxy = accountProxyTarget(magpieDir, account, current);
    if (proxy === null) continue;
    if (String(account.proxy ?? '') === proxy) continue;
    await studioAdmin(local, 'PUT', `/api/accounts/${encodeURIComponent(id)}`, {
      label: account.label || id,
      note: account.note || '',
      enabled: account.enabled !== false,
      proxy,
      locale: account.locale || '',
      timezone: account.timezone || ''
    }, {
      fetchFn: options.fetchFn,
      timeoutMs: 5000,
      signal: options.signal
    });
    changed = true;
  }
  return { changed, wantedService };
}

function syncAccountProxiesOnDisk(dataDir, magpieDir, current, magpieAccount) {
  const accounts = listStudioAccountConfigs(dataDir);
  const wantedService = magpieServiceProxy(magpieDir, {
    account: magpieAccount,
    accounts
  }).proxy;
  let changed = false;
  for (const entry of accounts) {
    const proxy = accountProxyTarget(magpieDir, entry, current);
    if (proxy === null) continue;
    if (writeAccountProxyFile(entry, proxy)) changed = true;
  }
  return { changed, wantedService };
}

// applyMagpieStudioProxy writes Magpie's explicit Direct/URL choice into the
// managed backend's service PROXY and account proxies. studio.proxy and
// AI_STUDIO_PROXY still win. Inherit at every Magpie layer leaves the admin page.
export async function applyMagpieStudioProxy(options = {}) {
  const dataDir = options.dataDir;
  if (!dataDir) return { owned: false, changed: false };
  if (pluginProxy(options.proxy)) {
    return { owned: false, skipped: 'plugin', changed: false };
  }
  const magpieAccount = magpieStudioAccountHint(options.magpieDir, options.magpieAccount);
  const resolved = resolveMagpieStudioProxy(options.magpieDir, { account: magpieAccount });
  if (!resolved.owned) return { ...resolved, changed: false };

  const local = options.local || localStudio({ dataDir, platform: options.platform });
  let accountsChanged = false;
  let wanted = resolved.proxy;
  if (local && options.serviceUp) {
    try {
      const synced = await syncAccountProxiesViaApi(local, options.magpieDir, resolved, {
        ...options,
        magpieAccount
      });
      accountsChanged = synced.changed;
      wanted = synced.wantedService;
    } catch {
      const synced = syncAccountProxiesOnDisk(dataDir, options.magpieDir, resolved, magpieAccount);
      accountsChanged = synced.changed;
      wanted = synced.wantedService;
    }
  } else {
    const synced = syncAccountProxiesOnDisk(dataDir, options.magpieDir, resolved, magpieAccount);
    accountsChanged = synced.changed;
    wanted = synced.wantedService;
  }

  let envChanged = false;
  try {
    const current = firstProxy(readStudioEnv(dataDir).PROXY);
    if (current !== wanted) {
      saveStudioProxy(dataDir, wanted);
      envChanged = true;
    }
  } catch {
    saveStudioProxy(dataDir, wanted);
    envChanged = true;
  }

  return {
    ...resolved,
    proxy: wanted,
    changed: envChanged || accountsChanged,
    envChanged,
    accountsChanged
  };
}

export function studioCookieImportProxy(opts = {}, explicitProxy = '') {
  const owned = pluginProxy(opts.proxy);
  if (owned) return owned.proxy;
  if (opts.magpieDir) {
    const magpie = resolveMagpieStudioProxy(opts.magpieDir, {
      account: magpieStudioAccountHint(opts.magpieDir, opts.magpieAccount)
    });
    if (magpie.owned) return magpie.proxy;
  }
  const typed = normalizeStudioProxy(explicitProxy || '');
  if (typed) return typed;
  return normalizeStudioProxy(opts.proxy || '');
}

export function magpieOwnsStudioProxy(options = {}) {
  if (pluginProxy(options.proxy)) return false;
  return resolveMagpieStudioProxy(options.magpieDir, {
    account: magpieStudioAccountHint(options.magpieDir, options.magpieAccount)
  }).owned === true;
}
