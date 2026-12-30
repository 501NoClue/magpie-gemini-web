import fs from 'node:fs';
import path from 'node:path';
import { writePrivateJson } from './fs-util.mjs';
import {
  pluginProxy,
  proxyList,
  readStudioEnv,
  saveStudioProxy,
  localStudio,
  normalizeStudioProxy,
  readStudioConfig
} from './config.mjs';
import { studioAdmin } from './admin.mjs';
import {
  magpieStudioAccountHint,
  resolveMagpieAccountOwnProxy,
  resolveMagpieServiceProxy,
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

function studioProxySyncKind(dataDir) {
  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) return 'missing';
  try {
    const config = readStudioConfig(dataDir);
    if (!config) return 'missing';
    if (config.backend?.mode === 'user') return 'user';
    return 'managed';
  } catch {
    return 'invalid';
  }
}

function accountProxyTarget(magpieDir, account, service) {
  const own = resolveMagpieAccountOwnProxy(magpieDir, account);
  if (own.owned) return own.proxy;
  return service.owned ? service.proxy : null;
}

async function syncAccountProxiesViaApi(local, magpieDir, service, options = {}) {
  const listed = await studioAdmin(local, 'GET', '/api/accounts', null, {
    fetchFn: options.fetchFn,
    timeoutMs: 3000,
    signal: options.signal
  });
  const accounts = Array.isArray(listed?.accounts) ? listed.accounts : [];
  let changed = false;
  for (const account of accounts) {
    const id = typeof account?.id === 'string' ? account.id : '';
    if (!id) continue;
    const proxy = accountProxyTarget(magpieDir, account, service);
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
  return changed;
}

function syncAccountProxiesOnDisk(dataDir, magpieDir, service) {
  let changed = false;
  for (const entry of listStudioAccountConfigs(dataDir)) {
    const proxy = accountProxyTarget(magpieDir, entry, service);
    if (proxy === null) continue;
    if (writeAccountProxyFile(entry, proxy)) changed = true;
  }
  return changed;
}

function magpieOwnsAnyAccountProxy(magpieDir, dataDir) {
  for (const entry of listStudioAccountConfigs(dataDir)) {
    if (resolveMagpieAccountOwnProxy(magpieDir, entry).owned) return true;
  }
  return false;
}

// applyMagpieStudioProxy writes Magpie's explicit Direct/URL choice into the
// managed backend. Service PROXY follows only an explicit provider/global
// choice. Account records follow that account's accountProxies entry, or the
// provider/global choice when that layer is explicit. Inherit leaves the
// admin page and any account that Magpie did not name.
export async function applyMagpieStudioProxy(options = {}) {
  const dataDir = options.dataDir;
  if (!dataDir) return { owned: false, changed: false };
  if (pluginProxy(options.proxy)) {
    return { owned: false, skipped: 'plugin', changed: false };
  }
  const kind = studioProxySyncKind(dataDir);
  if (kind === 'user') return { owned: false, skipped: 'user_backend', changed: false };
  if (kind === 'invalid') return { owned: false, skipped: 'invalid_config', changed: false };

  const service = resolveMagpieServiceProxy(options.magpieDir);
  const accountOwned = magpieOwnsAnyAccountProxy(options.magpieDir, dataDir);
  if (!service.owned && !accountOwned) {
    const hinted = resolveMagpieStudioProxy(options.magpieDir, {
      account: magpieStudioAccountHint(options.magpieDir, options.magpieAccount)
    });
    if (!hinted.owned) return { ...hinted, changed: false };
  }

  const local = options.local || localStudio({ dataDir, platform: options.platform });
  let accountsChanged = false;
  if (local && options.serviceUp) {
    try {
      accountsChanged = await syncAccountProxiesViaApi(local, options.magpieDir, service, options);
    } catch {
      accountsChanged = syncAccountProxiesOnDisk(dataDir, options.magpieDir, service);
    }
  } else {
    accountsChanged = syncAccountProxiesOnDisk(dataDir, options.magpieDir, service);
  }

  let envChanged = false;
  if (service.owned) {
    const wanted = service.proxy;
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
  }

  const display = resolveMagpieStudioProxy(options.magpieDir, {
    account: magpieStudioAccountHint(options.magpieDir, options.magpieAccount)
  });
  return {
    ...(service.owned ? service : display),
    owned: service.owned || accountOwned || display.owned,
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
