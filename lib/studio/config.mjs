import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { t } from '../i18n.mjs';
import { validateProxyUrlCore } from '../shared/cookies.mjs';
import {
  DEFAULT_STUDIO_PORT,
  DEFAULT_PREVIEW_PORT,
  studioDataDir,
  pickStudioPort,
  portAnswers,
  canListen,
  writeFileAtomic,
  writePrivateJson
} from './fs-util.mjs';

// ENV_KEYS are the settings upstream reads from .env, in the order it writes them (config.configKeys).
export const ENV_KEYS = [
  'AISTUDIO_AUTH_STATES', 'LISTEN_ADDR', 'PREVIEW_LISTEN_ADDR', 'PROXY_API_KEY', 'API_KEY_ACCOUNTS', 'PROXY', 'INIT_TIMEOUT', 'REQUEST_TIMEOUT',
  'WARM_WORKER_LIMIT', 'MAX_ACTIVE_WORKERS', 'WARM_STARTUP_CONCURRENCY', 'PER_ACCOUNT_CONCURRENCY',
  'ROUTING_STRATEGY', 'ACCOUNT_ORDER', 'MAX_ACCOUNT_SWITCHES', 'UPSTREAM_CHANNELS', 'MODEL_MAPPING', 'MODEL_CHANNELS', 'MODEL_ACCOUNTS', 'WAA_BACKEND',
  'MEDIA_OUTPUT', 'MEDIA_BASE_URL', 'AUTO_START', 'HIDE_DOCK_ICON', 'REQUEST_BODY_LOG', 'LOG_FILE', 'LOG_MAX_TOTAL_MB',
  'ADMIN_AUTH_ENABLED', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'BUILD_NATIVE_NONSTREAM',
  'NONSTREAM_KEEPALIVE', 'FAKE_STREAM', 'YOUTUBE_LINKS', 'STRIP_THOUGHT_SIGNATURES', 'SEARCH_MODEL_ALIASES', 'DISCOVER_HIDDEN_MODELS', 'GOOGLE_SEARCH',
  'FIRST_EVENT_HEDGE', 'FIRST_EVENT_HEDGE_MODELS', 'CONTINUATION_REWRITE', 'CONTINUATION_PROMPT'
];
export const ENV_KEY_SET = new Set(ENV_KEYS);

// PROXY_ENV are the proxy variables the service would fall back to with no PROXY of its own.
export const PROXY_ENV = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];
export const PROXY_ENV_SET = new Set(PROXY_ENV);

// Apply once to existing configurations only. Upstream Save may omit values equal to its
// defaults; reapplying this on every start would silently undo the user's later choices.
const LEGACY_DEFAULTS = {
  SEARCH_MODEL_ALIASES: 'false', PER_ACCOUNT_CONCURRENCY: '1',
  WARM_WORKER_LIMIT: '1', MAX_ACTIVE_WORKERS: '1', WARM_STARTUP_CONCURRENCY: '1',
  ROUTING_STRATEGY: 'fill-first', REQUEST_TIMEOUT: '30m', INIT_TIMEOUT: '2m',
  FIRST_EVENT_HEDGE: 'off', NONSTREAM_KEEPALIVE: 'false', REQUEST_BODY_LOG: 'false', LOG_FILE: 'false',
  WAA_BACKEND: 'spidermonkey', UPSTREAM_CHANNELS: 'playground', BUILD_NATIVE_NONSTREAM: 'false'
};

// PROXY_SOURCES names where the proxy the service goes out through comes from.
export const PROXY_SOURCES = {
  option: '插件选项 studio.proxy',
  env: '环境变量 AI_STUDIO_PROXY',
  saved: '管理页',
  startup: '服务启动时的设置',
  unknown: '来源待确认',
  system: '自动检测：系统代理设置',
  legacy: '旧版插件启动的服务自动检测到的，可能来自启动时的环境变量或系统代理设置',
  direct: '直连',
  account: 'Magpie 账号代理',
  provider: 'Magpie 供应商代理',
  global: 'Magpie 全局代理'
};

const PROXY_SOURCE_EN = {
  option: 'plugin option studio.proxy',
  env: 'environment variable AI_STUDIO_PROXY',
  saved: 'the admin page',
  startup: 'the setting from when the service started',
  unknown: 'a source that is not confirmed yet',
  system: 'detected automatically from system proxy settings',
  legacy: 'detected automatically by a service the previous plugin started; it may come from the environment at startup or from system proxy settings',
  direct: 'a direct connection',
  account: 'Magpie account proxy',
  provider: 'Magpie provider proxy',
  global: 'Magpie global proxy'
};

// proxySourceLabel is the user-facing name of a PROXY_SOURCES key. The object
// itself stays the membership check (record.proxy in PROXY_SOURCES) and the
// exact Chinese wording proxyLine keeps for Chinese locales.
export function proxySourceLabel(key) {
  const zh = PROXY_SOURCES[key];
  if (!zh) return key || '';
  return t(PROXY_SOURCE_EN[key] || zh, zh);
}

export function validateProxy(proxy) {
  return validateProxyUrlCore(proxy, {
    messages: {
      invalidProtocol: 'Proxy URL must use http, https, or socks5 protocol'
    }
  });
}

// normalizeStudioProxy validates and normalizes proxy URLs for AIStudio2API, which accepts http,
// https, and socks5 (mapping socks5h to socks5 and rejecting paths, query params, and fragments).
export function normalizeStudioProxy(proxy) {
  const trimmed = validateProxy(proxy);
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (parsed.search || parsed.hash) {
    throw new Error('Proxy URL must not contain query or hash');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('Proxy URL must not contain a path');
  }
  const normalized = parsed.protocol === 'socks5h:'
    ? `socks5:${trimmed.slice('socks5h:'.length)}`
    : trimmed;
  return normalized.replace(/\/+$/, '');
}

// pluginProxy is the proxy this plugin sets for the service over the one saved in its .env: the
// one given (studio.proxy, or a CLI --proxy), else AI_STUDIO_PROXY, with where it comes from. An
// empty one names none, so the saved one applies; null when neither names one.
export function pluginProxy(explicit) {
  const given = validateProxy(explicit);
  if (given) return { proxy: given, source: 'option' };
  const env = validateProxy(process.env.AI_STUDIO_PROXY);
  if (env) return { proxy: env, source: 'env' };
  return null;
}

export function proxyList(value) {
  return [...new Set(String(value ?? '').split(',').map(p => p.trim()).filter(Boolean))];
}

// firstProxy is the first of a PROXY list (upstream takes several, comma-separated, as a pool).
function firstProxy(value) {
  return proxyList(value)[0] ?? '';
}

// downloadProxy is the proxy an install downloads through: the one given (an empty one turns it
// off), else AI_STUDIO_PROXY, else the service's saved one, else the one an older config.json kept.
export function downloadProxy(dataDir, explicit, savedConfig) {
  if (explicit !== undefined) return validateProxy(explicit);
  if (process.env.AI_STUDIO_PROXY !== undefined) return validateProxy(process.env.AI_STUDIO_PROXY);
  let saved;
  try {
    saved = readStudioEnv(dataDir).PROXY;
  } catch {}
  return saved !== undefined ? firstProxy(saved) : validateProxy(savedConfig?.proxy);
}

// redactProxy hides the passwords in a PROXY list.
export function redactProxy(value) {
  return proxyList(value).map(p => {
    try {
      const u = new URL(p);
      if (u.password) u.password = '***';
      return u.toString().replace(/\/$/, '');
    } catch {
      return p;
    }
  }).join(',');
}

// newConfigPort is the port to write when dataDir has no config.json yet (options.preferredPort
// tried first), else undefined.
export async function newConfigPort(dataDir, options = {}) {
  if (fs.existsSync(path.join(dataDir, 'config.json'))) return undefined;
  return pickStudioPort(options.preferredPort ?? DEFAULT_STUDIO_PORT);
}

export function validateConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Configuration must be an object');
  }
  if (config.version !== 1) {
    throw new Error(`Unsupported configuration version: ${config.version}`);
  }
  const port = config.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port number in configuration: ${port}`);
  }
  if (typeof config.apiKey !== 'string' || !config.apiKey || /[\r\n]/.test(config.apiKey)) {
    throw new Error('Invalid apiKey in configuration: must be non-empty string without newlines');
  }
  if (typeof config.adminUsername !== 'string' || !config.adminUsername || /[\r\n]/.test(config.adminUsername)) {
    throw new Error('Invalid adminUsername in configuration: must be non-empty string without newlines');
  }
  if (typeof config.adminPassword !== 'string' || !config.adminPassword || /[\r\n]/.test(config.adminPassword)) {
    throw new Error('Invalid adminPassword in configuration: must be non-empty string without newlines');
  }
  const proxy = validateProxy(config.proxy);
  if (config.autoUpdate !== undefined && typeof config.autoUpdate !== 'boolean') {
    throw new Error('Invalid autoUpdate in configuration');
  }
  if (config.defaultsPolicy !== undefined && !['upstream', 'legacy-migrated'].includes(config.defaultsPolicy)) {
    throw new Error('Invalid defaultsPolicy in configuration');
  }
  let backend;
  if (config.backend !== undefined) {
    if (!config.backend || config.backend.mode !== 'user' ||
        typeof config.backend.binaryPath !== 'string' || !path.isAbsolute(config.backend.binaryPath) ||
        /[\x00-\x1f\x7f]/.test(config.backend.binaryPath)) {
      throw new Error('Invalid backend configuration: expected user mode and an absolute binaryPath');
    }
    backend = { mode: 'user', binaryPath: config.backend.binaryPath };
  }
  return {
    version: 1,
    ...(config.defaultsPolicy ? { defaultsPolicy: config.defaultsPolicy } : {}),
    ...(config.autoUpdate !== undefined ? { autoUpdate: config.autoUpdate } : {}),
    port,
    apiKey: config.apiKey,
    adminUsername: config.adminUsername,
    adminPassword: config.adminPassword,
    proxy,
    ...(backend ? { backend } : {})
  };
}

export function readStudioConfig(dataDir) {
  try {
    return validateConfig(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export function writeStudioConfig(dataDir, config) {
  writePrivateJson(path.join(dataDir, 'config.json'), config, 0o600);
}

// binaryPathForConfig avoids re-reading config.json when the caller already loaded it.
export function binaryPathForConfig(dataDir, config, platform = process.platform) {
  const selected = config?.backend?.binaryPath;
  if (selected) return selected;
  if (platform === 'win32') {
    const root = path.join(dataDir, 'aistudio2api.exe');
    let layout;
    try { layout = JSON.parse(fs.readFileSync(path.join(dataDir, 'install-manifest.json'), 'utf8')).binaryLayout; } catch {}
    if (layout === 'data' || fs.existsSync(root)) return root;
    const legacy = path.join(dataDir, 'package', 'aistudio2api.exe');
    return fs.existsSync(legacy) ? legacy : root;
  }
  return path.join(dataDir, 'package', 'aistudio2api');
}

export function binaryPath(dataDir, platform = process.platform) {
  return binaryPathForConfig(dataDir, readStudioConfig(dataDir), platform);
}

// A user-selected executable stays in the user's own directory. Its contents and version may
// change between starts; selecting it never copies, chmods or pins the file.
export function validateStudioBinary(value, { dataDir = studioDataDir(), platform = process.platform } = {}) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Choose the path to an extracted AIStudio2API executable');
  }
  const expanded = value.trim().replace(/^~(?=[/\\])/, os.homedir());
  const selected = path.resolve(expanded);
  try {
    if (!fs.statSync(selected).isFile()) throw new Error('not a file');
    fs.accessSync(selected, platform === 'win32' ? fs.constants.R_OK : fs.constants.X_OK);
  } catch {
    throw new Error(`AIStudio2API executable is missing or not executable: ${selected}`);
  }
  const real = fs.realpathSync(selected);
  const pluginRoot = fileURLToPath(new URL('../..', import.meta.url));
  for (const root of [dataDir, pluginRoot]) {
    const resolved = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
    const relative = path.relative(resolved, real);
    if (!relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
      throw new Error('Keep a user-managed executable outside the plugin and AI Studio data directories, so plugin cleanup cannot remove it');
    }
  }
  return selected;
}

// parseAccountOrder splits ACCOUNT_ORDER into ordered, deduplicated account IDs, matching upstream accountOrder().
export function parseAccountOrder(value) {
  if (value === undefined || value === null || value === '') return [];
  const items = Array.isArray(value) ? value : String(value).split(/[\s,]+/);
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const id = String(raw ?? '').trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function validateAccountOrder(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    if (/[\x00-\x1f\x7f]/.test(value)) {
      throw new Error('Invalid studio.accountOrder: must not contain newlines or control characters');
    }
    const ids = parseAccountOrder(value);
    for (const id of ids) {
      if (/[,|\s\x00-\x1f\x7f]/.test(id)) {
        throw new Error(`Invalid studio.accountOrder: invalid account ID "${id}"`);
      }
    }
    return ids.join(',');
  }
  if (Array.isArray(value)) {
    const ids = [];
    const seen = new Set();
    for (const item of value) {
      if (typeof item !== 'string') {
        throw new Error('Invalid studio.accountOrder: array entries must be strings');
      }
      const id = item.trim();
      if (!id || /[,|\s\x00-\x1f\x7f]/.test(id)) {
        throw new Error('Invalid studio.accountOrder: entries must be non-empty account IDs without commas or whitespace');
      }
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids.join(',');
  }
  throw new Error('Invalid studio.accountOrder: must be a comma-separated string or an array of account IDs');
}

// parseModelAccounts parses MODEL_ACCOUNTS ("model:acc1|acc2,model2:acc3") into a Map<modelId, accountIds[]>,
// matching upstream config.ParseModelAccounts.
export function parseModelAccounts(value, { strict = false } = {}) {
  const accounts = new Map();
  if (value === undefined || value === null || value === '') return accounts;
  if (value instanceof Map) {
    for (const [k, v] of value) {
      const model = String(k ?? '').trim().replace(/^models\//, '');
      const ids = Array.isArray(v) ? v.map(s => String(s ?? '').trim()).filter(Boolean) : parseAccountOrder(String(v ?? '').replaceAll('|', ','));
      if (model && ids.length) accounts.set(model, [...new Set(ids)]);
    }
    return accounts;
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    if (strict) {
      return parseModelAccounts(validateModelAccounts(value), { strict: true });
    }
    try {
      return parseModelAccounts(validateModelAccounts(value), { strict: false });
    } catch {
      return accounts;
    }
  }
  for (const rawItem of String(value).split(',')) {
    const item = rawItem.trim();
    if (!item) continue;
    const index = item.lastIndexOf(':');
    const model = index >= 0 ? item.slice(0, index).trim().replace(/^models\//, '') : '';
    const ids = index >= 0
      ? [...new Set(item.slice(index + 1).split('|').map(id => id.trim()).filter(Boolean))]
      : [];
    if (index < 0 || !model || !ids.length || /[,|:\s\x00-\x1f\x7f]/.test(model) || ids.some(id => /[:\s\x00-\x1f\x7f]/.test(id))) {
      if (strict) {
        throw new Error(`Invalid studio.modelAccounts entry: must be "model:account|account" (got "${item}")`);
      }
      continue;
    }
    if (accounts.has(model)) {
      if (strict) {
        throw new Error(`Invalid studio.modelAccounts: duplicate model "${model}"`);
      }
      continue;
    }
    accounts.set(model, ids);
  }
  return accounts;
}

export function validateModelAccounts(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') {
    if (/[\x00-\x1f\x7f]/.test(value)) {
      throw new Error('Invalid studio.modelAccounts: must not contain newlines or control characters');
    }
    const parsed = parseModelAccounts(value, { strict: true });
    return [...parsed.entries()].map(([model, ids]) => `${model}:${ids.join('|')}`).join(',');
  }
  if (typeof value === 'object' && !Array.isArray(value)) {
    const parsed = new Map();
    for (const [rawModel, rawAccounts] of Object.entries(value)) {
      const model = String(rawModel).trim().replace(/^models\//, '');
      if (!model || /[,|:\s\x00-\x1f\x7f]/.test(model)) {
        throw new Error(`Invalid studio.modelAccounts: invalid model ID "${rawModel}"`);
      }
      if (parsed.has(model)) {
        throw new Error(`Invalid studio.modelAccounts: duplicate model "${model}"`);
      }
      let list;
      if (typeof rawAccounts === 'string') {
        if (/[\x00-\x1f\x7f]/.test(rawAccounts)) {
          throw new Error(`Invalid studio.modelAccounts: accounts for ${model} must not contain control characters`);
        }
        list = rawAccounts.split(/[|,]/).map(s => s.trim()).filter(Boolean);
      } else if (Array.isArray(rawAccounts)) {
        list = rawAccounts.map(item => {
          if (typeof item !== 'string') {
            throw new Error(`Invalid studio.modelAccounts: account entries for ${model} must be strings`);
          }
          const trimmed = item.trim();
          if (!trimmed || /[,|:\s\x00-\x1f\x7f]/.test(trimmed)) {
            throw new Error(`Invalid studio.modelAccounts: invalid account ID for ${model}: "${item}"`);
          }
          return trimmed;
        });
      } else {
        throw new Error(`Invalid studio.modelAccounts: accounts for ${model} must be an array of account IDs or a "|"-separated string`);
      }
      const ids = [...new Set(list)];
      if (!ids.length || ids.some(id => /[,|:\s\x00-\x1f\x7f]/.test(id))) {
        throw new Error(`Invalid studio.modelAccounts: ${model} must specify at least one valid account ID`);
      }
      parsed.set(model, ids);
    }
    return [...parsed.entries()].map(([model, ids]) => `${model}:${ids.join('|')}`).join(',');
  }
  throw new Error('Invalid studio.modelAccounts: must be a "model:account|account" string or an object mapping model IDs to accounts');
}

// pluginEnv is the settings this plugin depends on to reach, trust and drive the service. The
// service is started with them in its environment, which upstream reads over .env, so saving
// others in the admin page can't break them.
function pluginEnv(dataDir, config) {
  const authDir = path.resolve(dataDir, 'auth');
  if (/[\r\n]/.test(authDir) || /[\r\n]/.test(config.apiKey) || /[\r\n]/.test(config.adminUsername) || /[\r\n]/.test(config.adminPassword)) {
    throw new Error('Configuration paths or credentials must not contain newlines');
  }
  return {
    LISTEN_ADDR: `127.0.0.1:${config.port}`,
    AISTUDIO_AUTH_STATES: authDir,
    PROXY_API_KEY: config.apiKey,
    ADMIN_AUTH_ENABLED: 'true',
    ADMIN_USERNAME: config.adminUsername,
    ADMIN_PASSWORD: config.adminPassword,
    AUTO_START: 'true'
  };
}

// serviceEnv is the environment the service is started with: this plugin's settings, and PROXY
// only when the plugin sets one (see pluginProxy). Without it the service takes the PROXY saved
// in .env, which the admin page changes.
export function serviceEnv(dataDir, config, options = {}) {
  const env = pluginEnv(dataDir, config);
  const owned = pluginProxy(options.proxy);
  if (owned) env.PROXY = owned.proxy;
  return env;
}

// parseEnvValue and formatEnvValue read and write a .env value as upstream does.
function parseEnvValue(raw, where) {
  if (!raw) return '';
  if (raw[0] === "'") {
    if (raw.length < 2 || !raw.endsWith("'")) throw new Error(`${where}: unterminated single quote`);
    return raw.slice(1, -1);
  }
  if (raw[0] === '"') {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`${where}: invalid double-quoted value`);
    }
  }
  const comment = raw.indexOf(' #');
  return comment >= 0 ? raw.slice(0, comment).trim() : raw;
}

function formatEnvValue(value) {
  return /[ \t\r\n#"']/.test(value) ? JSON.stringify(value) : value;
}

function parseStudioEnvText(text, envPath) {
  const values = {};
  text.replace(/^\uFEFF/, '').split(/\r?\n/).forEach((line, i) => {
    line = line.trim();
    if (!line || line.startsWith('#')) return;
    const eq = line.indexOf('=');
    if (eq < 0) throw new Error(`${envPath}:${i + 1}: missing "="`);
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`${envPath}:${i + 1}: invalid setting name`);
    Object.defineProperty(values, key, {
      value: parseEnvValue(line.slice(eq + 1).trim(), `${envPath}:${i + 1}`),
      enumerable: true, configurable: true, writable: true
    });
  });
  return values;
}

function readStudioEnvRaw(dataDir) {
  const envPath = path.join(dataDir, '.env');
  let raw;
  try {
    raw = fs.readFileSync(envPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { raw: null, values: {} };
    throw err;
  }
  return { raw, values: parseStudioEnvText(raw, envPath) };
}

// readStudioEnv is the settings saved in the service's .env (none when it has no .env).
export function readStudioEnv(dataDir) {
  return readStudioEnvRaw(dataDir).values;
}

export function writeStudioEnv(dataDir, values, currentRaw = undefined) {
  const envPath = path.join(dataDir, '.env');
  const keys = [...new Set([...ENV_KEYS, ...Object.keys(values)])];
  // A comment also keeps official upstream releases from re-migrating this file as an old
  // complete configuration. New settings must survive proxy changes and preview-port updates.
  const content = '# Managed connection settings; other settings belong to AIStudio2API.\n' +
    keys.filter(k => Object.hasOwn(values, k) && values[k] !== undefined).map(k => `${k}=${formatEnvValue(String(values[k]))}\n`).join('');
  let current = currentRaw;
  if (current === undefined) {
    try {
      current = fs.readFileSync(envPath, 'utf8');
    } catch {
      current = null;
    }
  }
  if (current !== content) {
    writeFileAtomic(envPath, content, { mode: 0o600 });
  } else {
    fs.chmodSync(envPath, 0o600);
  }
}

function previewPort(addr) {
  const match = /^.+:(\d+)$/.exec(String(addr ?? '').trim());
  if (!match) return 0;
  const port = Number(match[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
}

function defaultPreviewPort(studioPort) {
  return studioPort === DEFAULT_PREVIEW_PORT ? DEFAULT_PREVIEW_PORT + 1 : DEFAULT_PREVIEW_PORT;
}

// syncStudioEnv brings .env up to date with config.json, keeping what the admin page saved: this
// plugin's connection settings are written over. The backend owns all other defaults. A missing PROXY is the one
// given, else the one an older config.json kept (which nothing reads after that).
function syncStudioEnv(dataDir, config, seedProxy, options = {}) {
  const { raw, values } = readStudioEnvRaw(dataDir);
  if (!config.defaultsPolicy) {
    for (const [key, value] of Object.entries(LEGACY_DEFAULTS)) values[key] ??= value;
  }
  Object.assign(values, pluginEnv(dataDir, config));
  const accountOrder = validateAccountOrder(options.accountOrder);
  if (accountOrder !== undefined && !values.ACCOUNT_ORDER) values.ACCOUNT_ORDER = accountOrder;
  const modelAccounts = validateModelAccounts(options.modelAccounts);
  if (modelAccounts !== undefined && !values.MODEL_ACCOUNTS) values.MODEL_ACCOUNTS = modelAccounts;
  const preview = previewPort(values.PREVIEW_LISTEN_ADDR);
  if (!preview || preview === config.port) {
    values.PREVIEW_LISTEN_ADDR = `127.0.0.1:${defaultPreviewPort(config.port)}`;
  }
  values.PROXY ??= validateProxy(seedProxy) || config.proxy;
  writeStudioEnv(dataDir, values, raw);
  return values;
}

// ensurePreviewPort makes sure PREVIEW_LISTEN_ADDR in .env is on a free port other than
// studioPort before the service starts: upstream listens on both and exits when either is taken.
export async function ensurePreviewPort(dataDir, studioPort, existingEnv = undefined) {
  const loaded = existingEnv ? { raw: undefined, values: existingEnv } : readStudioEnvRaw(dataDir);
  const { raw, values } = loaded;
  const current = previewPort(values.PREVIEW_LISTEN_ADDR);
  if (current && current !== studioPort && !(await portAnswers(current)) && await canListen(current)) return values;
  let port = await pickStudioPort(defaultPreviewPort(studioPort));
  while (port === studioPort) port = await pickStudioPort(0);
  values.PREVIEW_LISTEN_ADDR = `127.0.0.1:${port}`;
  writeStudioEnv(dataDir, values, raw);
  return values;
}

// saveStudioProxy saves the service's proxy in its .env, as the admin page does. The service
// takes it the next time its generation service starts.
export function saveStudioProxy(dataDir, proxy) {
  const { raw, values } = readStudioEnvRaw(dataDir);
  values.PROXY = validateProxy(proxy);
  writeStudioEnv(dataDir, values, raw);
  return values;
}

// ensureStudioConfig reads config.json, writing a new one if there is none: on options.port when
// given (see pickStudioPort), else on DEFAULT_STUDIO_PORT. It then brings .env up to date (see
// syncStudioEnv), with explicitProxy as the proxy to save if .env has none yet.
export function ensureStudioConfig(dataDir, explicitProxy = undefined, options = {}) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);

  const configPath = path.join(dataDir, 'config.json');
  let config;
  let rawSaved = null;
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (parseErr) {
      throw new Error(`Invalid JSON in configuration file ${configPath}: ${parseErr.message}`);
    }
    rawSaved = parsed;
    config = validateConfig(parsed);
    fs.chmodSync(configPath, 0o600);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const created = {
        version: 1,
        defaultsPolicy: 'upstream',
        port: options.port ?? DEFAULT_STUDIO_PORT,
        apiKey: 'as_' + crypto.randomBytes(32).toString('hex'),
        adminUsername: 'magpie',
        adminPassword: crypto.randomBytes(32).toString('hex'),
        ...(options.backend ? { backend: options.backend } : {})
      };
      config = validateConfig(created);
      writeStudioConfig(dataDir, created);
      rawSaved = created;
    } else {
      throw err;
    }
  }

  syncStudioEnv(dataDir, config, explicitProxy, options);
  if (!config.defaultsPolicy) {
    // Mark only after .env is saved successfully. Repeated starts leave sparse user settings alone.
    config.defaultsPolicy = 'legacy-migrated';
    writeStudioConfig(dataDir, { ...rawSaved, defaultsPolicy: config.defaultsPolicy });
  }

  const authDir = path.join(dataDir, 'auth');
  fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(authDir, 0o700);

  return config;
}

export function studioConnection(config, dataDir, platform = process.platform, resolvedBin = undefined) {
  const origin = `http://127.0.0.1:${config.port}`;
  return {
    origin,
    baseURL: `${origin}/v1`,
    apiKey: config.apiKey,
    adminUsername: config.adminUsername,
    adminPassword: config.adminPassword,
    port: config.port,
    dataDir,
    backendMode: config.backend ? 'user' : 'local',
    binaryPath: resolvedBin ?? binaryPathForConfig(dataDir, config, platform)
  };
}

export function localStudio(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  const platform = options.platform || process.platform;
  let config;
  let bin;
  try {
    config = readStudioConfig(dataDir);
    if (!config) return null;
    bin = binaryPathForConfig(dataDir, config, platform);
    if (!config.backend && !fs.existsSync(bin)) return null;
  } catch {
    return null;
  }

  return studioConnection(config, dataDir, platform, bin);
}

export function studioAutoUpdates(dataDir = studioDataDir(), existingConfig = undefined) {
  const config = existingConfig !== undefined ? existingConfig : readStudioConfig(dataDir);
  return !!config && config.backend?.mode !== 'user' && config.autoUpdate !== false;
}

export function writablePackage(dataDir, platform, existingConfig = undefined) {
  const config = existingConfig !== undefined ? existingConfig : readStudioConfig(dataDir);
  if (platform === 'win32' || config?.backend?.mode === 'user') return;
  // Undo old releases' read-only package directory so upstream's updater can replace its file.
  try {
    const pkg = path.join(dataDir, 'package');
    const mode = fs.statSync(pkg).mode & 0o777;
    if ((mode & 0o700) !== 0o700) fs.chmodSync(pkg, mode | 0o700);
  } catch {
    // Keep a healthy service usable even on a read-only filesystem. Its updater reports write errors.
  }
}

// needsRoutingSeed checks whether options.accountOrder or options.modelAccounts should seed an
// unset/empty key in .env, without mutating disk.
export function needsRoutingSeed(dataDir, options) {
  const accountOrder = validateAccountOrder(options.accountOrder);
  const modelAccounts = validateModelAccounts(options.modelAccounts);
  if (!accountOrder && !modelAccounts) return null;
  let env = {};
  try {
    env = readStudioEnv(dataDir);
  } catch {
    return null;
  }
  const seedOrder = accountOrder && !env.ACCOUNT_ORDER ? accountOrder : null;
  const seedModels = modelAccounts && !env.MODEL_ACCOUNTS ? modelAccounts : null;
  if (!seedOrder && !seedModels) return null;
  return { seedOrder, seedModels };
}
