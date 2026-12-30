import fs from 'node:fs';
import path from 'node:path';
import { normalizeStudioProxy } from './config.mjs';

export const STUDIO_PROVIDER_ID = 'ai-studio';

function readJson(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function accountKey(user) {
  return String(user ?? '').trim().toLowerCase();
}

function withScheme(raw) {
  return String(raw ?? '').includes('://') ? String(raw).trim() : `http://${String(raw).trim()}`;
}

function namedById(proxies, id) {
  if (!Array.isArray(proxies) || !id) return null;
  return proxies.find(item => item && item.id === id) || null;
}

function namedAddress(named, proxies) {
  if (!named || typeof named !== 'object') return null;
  let target = named;
  if (Array.isArray(named.members) && named.members.length) {
    target = namedById(proxies, named.members[0]) || named;
  }
  const raw = String(target.url ?? '').trim();
  if (!raw || raw.toLowerCase().startsWith('ssh:') || raw === 'direct' || raw.startsWith('@')) {
    return null;
  }
  try {
    const parsed = new URL(withScheme(raw));
    if (target.user || target.pass) {
      parsed.username = target.user ? String(target.user) : '';
      parsed.password = target.pass ? String(target.pass) : '';
    }
    return normalizeStudioProxy(parsed.toString());
  } catch {
    return null;
  }
}

// resolveMagpieChoice turns a Magpie proxy choice into inherit / direct / url.
// A missing named proxy or an SSH proxy is unusable: Magpie itself does not
// fall back to Direct in that case, and neither does this plugin.
export function resolveMagpieChoice(choice, proxies = []) {
  const trimmed = String(choice ?? '').trim();
  if (!trimmed) return { kind: 'inherit' };
  if (trimmed === 'direct') return { kind: 'direct', proxy: '' };
  if (trimmed.startsWith('@')) {
    const named = namedById(proxies, trimmed.slice(1));
    const proxy = namedAddress(named, proxies);
    if (!proxy) return { kind: 'unusable', reason: 'named-proxy' };
    return { kind: 'url', proxy };
  }
  if (trimmed.toLowerCase().startsWith('ssh:')) {
    return { kind: 'unusable', reason: 'ssh' };
  }
  try {
    return { kind: 'url', proxy: normalizeStudioProxy(withScheme(trimmed)) };
  } catch {
    return { kind: 'unusable', reason: 'invalid' };
  }
}

function studioProvider(providersFile) {
  const list = Array.isArray(providersFile?.providers) ? providersFile.providers : [];
  return list.find(item => item && item.id === STUDIO_PROVIDER_ID) || null;
}

// resolveMagpieStudioProxy reads Magpie's settings.json and providers.json.
// owned is true only when Magpie has an explicit Direct or URL at the account,
// provider, or global layer. Inherit at every layer leaves the admin-page proxy.
export function resolveMagpieStudioProxy(magpieDir, options = {}) {
  if (typeof magpieDir !== 'string' || !magpieDir.trim()) {
    return { owned: false };
  }
  const dir = path.resolve(magpieDir);
  const settings = readJson(path.join(dir, 'settings.json')) || {};
  const providers = readJson(path.join(dir, 'providers.json'));
  const provider = studioProvider(providers);
  const proxies = Array.isArray(settings.proxies) ? settings.proxies : [];
  const account = accountKey(options.account);
  const accountChoice = account && provider?.accountProxies && typeof provider.accountProxies === 'object'
    ? provider.accountProxies[account]
    : '';

  const layers = [
    { choice: accountChoice, source: 'account' },
    { choice: provider?.proxy, source: 'provider' },
    { choice: settings.proxy ?? settings.Proxy, source: 'global' }
  ];

  for (const layer of layers) {
    const resolved = resolveMagpieChoice(layer.choice, proxies);
    if (resolved.kind === 'inherit') continue;
    if (resolved.kind === 'unusable') {
      return { owned: false, source: layer.source, reason: resolved.reason };
    }
    return {
      owned: true,
      proxy: resolved.proxy,
      source: layer.source,
      direct: resolved.kind === 'direct'
    };
  }
  return { owned: false };
}

export function magpieAccountName(auth) {
  const email = typeof auth?.metadata?.email === 'string' ? auth.metadata.email.trim() : '';
  if (email) return email;
  const account = typeof auth?.metadata?.account === 'string' ? auth.metadata.account.trim() : '';
  return account;
}

// magpieStudioAccountHint is the Magpie account whose proxy should apply when
// the caller does not yet know the Google email (cookie import, first start).
// A single accountProxies entry is unambiguous; several accounts wait until
// the signed-in card names one.
export function magpieStudioAccountHint(magpieDir, account) {
  const named = String(account ?? '').trim();
  if (named) return named;
  if (typeof magpieDir !== 'string' || !magpieDir.trim()) return '';
  const providers = readJson(path.join(path.resolve(magpieDir), 'providers.json'));
  const proxies = studioProvider(providers)?.accountProxies;
  if (!proxies || typeof proxies !== 'object' || Array.isArray(proxies)) return '';
  const keys = Object.keys(proxies).map(accountKey).filter(Boolean);
  return keys.length === 1 ? keys[0] : '';
}

function magpieAccountKeys(account) {
  if (account && typeof account === 'object') {
    return [account.id, account.label, account.config?.label]
      .map(value => String(value ?? '').trim())
      .filter(Boolean);
  }
  const named = String(account ?? '').trim();
  return named ? [named] : [];
}

export function resolveMagpieAccountProxy(magpieDir, account) {
  for (const key of magpieAccountKeys(account)) {
    const resolved = resolveMagpieStudioProxy(magpieDir, { account: key });
    if (resolved.owned) return resolved;
  }
  return { owned: false };
}

// magpieServiceProxy is the PROXY the managed service should run with.
// Empty AIStudio2API account proxy follows that service value, so mixed
// Magpie Direct and URL accounts need a Direct service PROXY.
export function magpieServiceProxy(magpieDir, options = {}) {
  const magpieAccount = magpieStudioAccountHint(magpieDir, options.account);
  const current = resolveMagpieStudioProxy(magpieDir, { account: magpieAccount });
  if (!current.owned) return current;
  const owned = [current];
  for (const account of options.accounts || []) {
    const resolved = resolveMagpieAccountProxy(magpieDir, account);
    if (resolved.owned) owned.push(resolved);
  }
  const mixed = owned.some(item => item.direct) && owned.some(item => item.proxy);
  return mixed ? { ...current, proxy: '', direct: true, mixed: true } : current;
}
