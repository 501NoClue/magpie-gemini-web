export const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
export const COOKIE_VALUE_FORBIDDEN_RE = /[\x00-\x1f\x7f;]/;
export const DEFAULT_GOOGLE_COOKIE_DOMAIN_RE = /^\.?(?:[a-z0-9-]+\.)*google\.com$/i;
export const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);

function stripBalancedQuotes(text) {
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1).trim();
  }
  return text;
}

// Strips balanced surrounding quotes and a leading "cookie:" header prefix in either order,
// without stripping an unmatched trailing quote from a cookie value like `FOO="bar"`.
export function normalizeCookiePasteText(raw) {
  let text = String(raw ?? '').trim();
  text = stripBalancedQuotes(text);
  const withoutPrefix = text.replace(/^cookie\s*:\s*/i, '').trim();
  if (withoutPrefix !== text) {
    text = stripBalancedQuotes(withoutPrefix);
  }
  return text;
}

function isNetscapeCookieColumns(cols) {
  return cols.length >= 7
    && /^(true|false)$/i.test(cols[1])
    && /^(true|false)$/i.test(cols[3])
    && /^\d+$/.test(cols[4]);
}

export function parseCookiePairsFromTable(text, options = {}) {
  const domainRe = options.domainRe === undefined ? DEFAULT_GOOGLE_COOKIE_DOMAIN_RE : options.domainRe;
  const pairs = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.includes('\t')) continue;
    const cols = line.split('\t').map(c => c.trim());
    if (cols.length < 3 || isNetscapeCookieColumns(cols)) continue;
    const [name, value, domain] = cols;
    if (!COOKIE_NAME_RE.test(name) || !value || COOKIE_VALUE_FORBIDDEN_RE.test(value)) continue;
    if (domainRe && !domainRe.test(domain)) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

export function parseCookiePairsFromHeader(text) {
  const normalized = normalizeCookiePasteText(text);
  if (!normalized) return [];
  const pairs = [];
  for (const part of normalized.split(/;|\r?\n/)) {
    const p = part.trim();
    if (!p) continue;
    const eq = p.indexOf('=');
    if (eq <= 0) continue;
    const name = p.slice(0, eq).trim();
    const value = p.slice(eq + 1).trim();
    if (!COOKIE_NAME_RE.test(name) || !value || COOKIE_VALUE_FORBIDDEN_RE.test(value)) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

// Parses a pasted cookie payload once to extract JSON structure (if any), normalized cookie text,
// and an optional `authuser` field without double-parsing JSON.
export function parseCookieJsonEnvelope(raw) {
  const text = normalizeCookiePasteText(raw);
  if (!text) {
    return { text: '', cookie: '', authuser: undefined, json: null, isJson: false, jsonError: null };
  }
  if (!text.startsWith('{') && !text.startsWith('[')) {
    return { text, cookie: text, authuser: undefined, json: null, isJson: false, jsonError: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { text, cookie: text, authuser: undefined, json: null, isJson: false, jsonError: err };
  }
  if (Array.isArray(parsed)) {
    return { text, cookie: text, authuser: undefined, json: parsed, isJson: true, jsonError: null };
  }
  if (parsed && typeof parsed === 'object') {
    const authuser = parsed.authuser !== undefined && parsed.authuser !== null ? parsed.authuser : undefined;
    const cookie = typeof parsed.cookie === 'string' ? normalizeCookiePasteText(parsed.cookie) : text;
    return { text, cookie, authuser, json: parsed, isJson: true, jsonError: null };
  }
  return { text, cookie: text, authuser: undefined, json: null, isJson: false, jsonError: null };
}

function pairsFromCookieEntries(entries, domainRe) {
  const pairs = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    const value = typeof entry.value === 'string' ? entry.value.trim() : '';
    if (!COOKIE_NAME_RE.test(name) || !value || COOKIE_VALUE_FORBIDDEN_RE.test(value)) continue;
    const domain = typeof entry.domain === 'string' ? entry.domain.trim() : '';
    if (domain && domainRe && !domainRe.test(domain)) continue;
    pairs.push([name, value]);
  }
  return pairs;
}

export function parseCookiePairs(raw, options = {}) {
  const env = raw && typeof raw === 'object' && Object.hasOwn(raw, 'text') && Object.hasOwn(raw, 'json')
    ? raw
    : parseCookieJsonEnvelope(raw);
  if (!env.text) return [];
  const domainRe = options.domainRe === undefined ? DEFAULT_GOOGLE_COOKIE_DOMAIN_RE : options.domainRe;

  if (env.json !== null) {
    if (Array.isArray(env.json)) {
      return pairsFromCookieEntries(env.json, domainRe);
    }
    if (typeof env.json === 'object') {
      if (Array.isArray(env.json.cookies)) {
        return pairsFromCookieEntries(env.json.cookies, domainRe);
      }
      if (typeof env.json.cookie !== 'string') {
        const pairs = [];
        for (const [k, v] of Object.entries(env.json)) {
          if (k === 'authuser' || typeof v !== 'string') continue;
          const name = k.trim();
          const value = v.trim();
          if (!COOKIE_NAME_RE.test(name) || !value || COOKIE_VALUE_FORBIDDEN_RE.test(value)) continue;
          pairs.push([name, value]);
        }
        return pairs;
      }
    }
  }

  const source = env.cookie;
  if (!source) return [];
  if (source.includes('\t')) {
    const tablePairs = parseCookiePairsFromTable(source, { domainRe });
    if (tablePairs.length > 0) return tablePairs;
  }
  return parseCookiePairsFromHeader(source);
}

function resolveMessage(msg, fallback) {
  if (typeof msg === 'function') return msg();
  return msg || fallback;
}

export function validateProxyUrlCore(raw, options = {}) {
  const messages = options.messages || {};
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    throw new Error(resolveMessage(messages.notString, 'Proxy URL must be a string'));
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\r\n]/.test(trimmed)) {
    throw new Error(resolveMessage(messages.newline, 'Proxy URL must not contain newlines'));
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(resolveMessage(messages.invalidUrl, 'Invalid proxy URL'));
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(resolveMessage(messages.invalidUrl, 'Invalid proxy URL'));
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(resolveMessage(messages.invalidProtocol, 'Proxy URL must use http, https, socks5, or socks5h protocol'));
  }
  if (!parsed.hostname) {
    throw new Error(resolveMessage(messages.invalidUrl, 'Invalid proxy URL'));
  }
  return trimmed;
}
