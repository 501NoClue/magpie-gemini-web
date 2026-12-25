import { isLocalHTTPHost, LOCAL_HTTP_HOST_HINT } from './proc.mjs';
import { validateProxyURL } from './setup.mjs';

export const DEFAULT_BASE = 'http://127.0.0.1:8083/v1';
export const PLUGIN_ICON = 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNCIgaGVpZ2h0PSIyNCIgdmlld0JveD0iMCAwIDI0IDI0IiBmaWxsPSJub25lIj48ZGVmcz48bGluZWFyR3JhZGllbnQgaWQ9ImEiIHgxPSIyIiB5MT0iMyIgeDI9IjIwIiB5Mj0iMjEiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjMDZCNkQ0Ii8+PHN0b3Agb2Zmc2V0PSI1MCUiIHN0b3AtY29sb3I9IiMzQjgyRjYiLz48c3RvcCBvZmZzZXQ9IjEwMCUiIHN0b3AtY29sb3I9IiM4QjVDRjYiLz48L2xpbmVhckdyYWRpZW50PjxsaW5lYXJHcmFkaWVudCBpZD0iYiIgeDE9IjE0IiB5MT0iMiIgeDI9IjIyIiB5Mj0iMTAiIGdyYWRpZW50VW5pdHM9InVzZXJTcGFjZU9uVXNlIj48c3RvcCBvZmZzZXQ9IjAlIiBzdG9wLWNvbG9yPSIjOEI1Q0Y2Ii8+PHN0b3Agb2Zmc2V0PSIxMDAlIiBzdG9wLWNvbG9yPSIjRUM0ODk5Ii8+PC9saW5lYXJHcmFkaWVudD48L2RlZnM+PHBhdGggZD0iTTEwIDMuMkMxMC4zNSAzLjIgMTAuNjIgMy40NSAxMC43MiAzLjhDMTEuNDUgNi44NSAxMy4xNSA4LjU1IDE2LjIgOS4yOEMxNi41NSA5LjM4IDE2LjggOS42NSAxNi44IDEwQzE2LjggMTAuMzUgMTYuNTUgMTAuNjIgMTYuMiAxMC43MkMxMy4xNSAxMS40NSAxMS40NSAxMy4xNSAxMC43MiAxNi4yQzEwLjYyIDE2LjU1IDEwLjM1IDE2LjggMTAgMTYuOEM5LjY1IDE2LjggOS4zOCAxNi41NSA5LjI4IDE2LjJDOC41NSAxMy4xNSA2Ljg1IDExLjQ1IDMuOCAxMC43MkMzLjQ1IDEwLjYyIDMuMiAxMC4zNSAzLjIgMTBDMy4yIDkuNjUgMy40NSA5LjM4IDMuOCA5LjI4QzYuODUgOC41NSA4LjU1IDYuODUgOS4yOCAzLjhDOS4zOCAzLjQ1IDkuNjUgMy4yIDEwIDMuMloiIHRyYW5zZm9ybT0idHJhbnNsYXRlKC0wLjUgMi41KSBzY2FsZSgxLjEyKSIgZmlsbD0idXJsKCNhKSIvPjxwYXRoIGQ9Ik0xOC4yIDEuOEMxOC40MiAxLjggMTguNiAxLjk1IDE4LjY2IDIuMTZDMTkuMDggMy44MiAyMC4wMiA0Ljc2IDIxLjY4IDUuMThDMjEuODkgNS4yNCAyMi4wNCA1LjQyIDIyLjA0IDUuNjRDMjIuMDQgNS44NiAyMS44OSA2LjA0IDIxLjY4IDYuMUMyMC4wMiA2LjUyIDE5LjA4IDcuNDYgMTguNjYgOS4xMkMxOC42IDkuMzMgMTguNDIgOS40OCAxOC4yIDkuNDhDMTcuOTggOS40OCAxNy44IDkuMzMgMTcuNzQgOS4xMkMxNy4zMiA3LjQ2IDE2LjM4IDYuNTIgMTQuNzIgNi4xQzE0LjUxIDYuMDQgMTQuMzYgNS44NiAxNC4zNiA1LjY0QzE0LjM2IDUuNDIgMTQuNTEgNS4yNCAxNC43MiA1LjE4QzE2LjM4IDQuNzYgMTcuMzIgMy44MiAxNy43NCAyLjE2QzE3LjggMS45NSAxNy45OCAxLjggMTguMiAxLjhaIiBmaWxsPSJ1cmwoI2IpIi8+PGNpcmNsZSBjeD0iMTcuOCIgY3k9IjE4LjIiIHI9IjEuMzUiIGZpbGw9IiM2MzY2RjEiLz48L3N2Zz4=';

// Set on the 502 forward() returns when the backend can't be reached at all, so a caller that
// manages the backend can start it and retry.
export const UNREACHABLE_HEADER = 'X-Gemini-Web-Backend';

const NEWLINE_CHARS = /[\r\n]/;

const ERROR_CODES = {
  400: 'invalid_request_error',
  401: 'unauthorized',
  404: 'not_found',
  502: 'bad_gateway',
  504: 'gateway_timeout'
};

const KNOWN_OPTIONS = new Set([
  'baseURL',
  'proxy',
  'allowTools',
  'allowImages',
  'contextLimit',
  'outputLimit',
  'requestTimeoutMs',
  'modelTimeoutMs',
  'stripCitations',
  'quickSignIn',
  'openBrowser',
  'allowInsecureBaseURL'
]);

export function makeOpenAIError(status, message, extraHeaders = {}) {
  const body = JSON.stringify({
    error: {
      message,
      type: status >= 500 ? 'api_error' : 'invalid_request_error',
      param: null,
      code: ERROR_CODES[status] || null
    }
  });
  const headers = new Headers({
    'content-type': 'application/json',
    ...extraHeaders
  });
  if (status === 401) {
    headers.set('X-Magpie-Sign-In', 'expired');
  }
  return new Response(body, { status, headers });
}

export function normalizeBaseURL(value, opts = {}) {
  if (typeof value !== 'string') {
    throw new Error('Invalid base URL: must be a string');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error('Invalid base URL: must not be empty');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid base URL: malformed URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Invalid base URL: protocol must be HTTP or HTTPS');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Invalid base URL: credentials not allowed in URL');
  }
  if (parsed.search) {
    throw new Error('Invalid base URL: query parameters not allowed');
  }
  if (parsed.hash) {
    throw new Error('Invalid base URL: URL fragment not allowed');
  }
  if (parsed.protocol === 'http:' && opts?.allowInsecureBaseURL !== true && !isLocalHTTPHost(parsed.hostname)) {
    throw new Error(`Invalid base URL: HTTP only allowed for local loopback (${LOCAL_HTTP_HOST_HINT}); remote must use HTTPS or set allowInsecureBaseURL: true`);
  }
  let pathname = parsed.pathname;
  while (pathname.length > 1 && pathname.endsWith('/')) {
    pathname = pathname.slice(0, -1);
  }
  if (pathname === '/' || pathname === '') {
    pathname = '/v1';
  } else if (pathname === '/v1' || pathname.endsWith('/v1')) {
    // valid
  } else {
    throw new Error('Invalid base URL: path must end in /v1 or be root');
  }
  return `${parsed.origin}${pathname}`;
}

function booleanOption(options, name, fallback) {
  if (options[name] === undefined) return fallback;
  if (typeof options[name] !== 'boolean') {
    throw new Error(`Invalid option ${name}: must be a boolean`);
  }
  return options[name];
}

function positiveIntOption(options, name, fallback) {
  if (options[name] === undefined) return fallback;
  if (!Number.isInteger(options[name]) || options[name] <= 0) {
    throw new Error(`Invalid option ${name}: must be a positive integer`);
  }
  return options[name];
}

export function settings(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Plugin options must be an object');
  }
  for (const key of Object.keys(options)) {
    if (!KNOWN_OPTIONS.has(key)) {
      throw new Error(`Unknown plugin option: ${key}`);
    }
  }

  // Off by default: plain HTTP to a non-local host is almost always a mistake. The explicit
  // opt-in allows an HTTP backend on a LAN or a private domain (a NAS, a reverse proxy).
  const allowInsecureBaseURL = booleanOption(options, 'allowInsecureBaseURL', false);

  let baseURL = DEFAULT_BASE;
  if (options.baseURL !== undefined) {
    baseURL = normalizeBaseURL(options.baseURL, { allowInsecureBaseURL });
  }

  let proxy = '';
  if (options.proxy !== undefined) {
    proxy = validateProxyURL(options.proxy);
  } else if (process.env.GEMINI_WEB_PROXY) {
    proxy = validateProxyURL(process.env.GEMINI_WEB_PROXY);
  }

  // On by default: coding agents send tools with every request and don't read toolcall,
  // so turning this off only means every one of their requests gets a 400.
  const allowTools = booleanOption(options, 'allowTools', true);

  // On by default: multimodal chat models read images in a chat.
  const allowImages = booleanOption(options, 'allowImages', true);

  const contextLimit = positiveIntOption(options, 'contextLimit', 1000000);

  // Advertised as each model's limit.output, which Magpie exposes as max_output_tokens.
  // The plugin does not send this as max_tokens and does not cut the reply to it.
  // 65536 is Gemini's documented maximum output for current models; 8192 only made
  // clients stop early (#116). A contextLimit below that, with no outputLimit of its
  // own, clamps the advertisement so a context-only option still loads.
  const explicitOutputLimit = options.outputLimit !== undefined;
  let outputLimit = positiveIntOption(options, 'outputLimit', 65536);
  if (outputLimit > contextLimit) {
    if (!explicitOutputLimit) {
      outputLimit = contextLimit;
    } else {
      throw new Error('Invalid option outputLimit: cannot exceed contextLimit');
    }
  }

  // The backend sends nothing until a reply's first words, and Gemini Web can queue a request
  // for minutes before them (3.6 Flash: 48 s to 6.5 minutes), sending the backend only a heartbeat
  // a minute, which it waits through. The plugin can't tell that queue from a stuck backend, so
  // it waits as long as it may: under the 10 minutes Magpie gives a provider to begin answering,
  // so this timeout reaches the client rather than Magpie's. That also outlasts
  // 4.26.0-magpie.1's three tries of 180 s each, 2 s apart: 544 s (#33).
  const requestTimeoutMs = positiveIntOption(options, 'requestTimeoutMs', 570000);
  const modelTimeoutMs = positiveIntOption(options, 'modelTimeoutMs', 10000);

  // Gemini's citation markers come out of replies unless this is false: text that means them,
  // as code about them does, would lose them too.
  const stripCitations = booleanOption(options, 'stripCitations', true);

  // Off by default: one-click setup asks for the proxy and the account index before the cookie.
  // On, it asks neither (the proxy comes from the proxy option, GEMINI_WEB_PROXY or the pool,
  // and the index from the paste, else 0), for people who add accounts often.
  const quickSignIn = booleanOption(options, 'quickSignIn', false);

  // On by default: one-click setup opens gemini.google.com in the default browser. Off, it only
  // shows the address, for people who copy the cookie from a private window anyway.
  const openBrowser = booleanOption(options, 'openBrowser', true);

  return {
    baseURL,
    allowInsecureBaseURL,
    proxy,
    allowTools,
    allowImages,
    contextLimit,
    outputLimit,
    requestTimeoutMs,
    modelTimeoutMs,
    stripCitations,
    quickSignIn,
    openBrowser
  };
}

export function credentials(auth, opts) {
  if (!auth || typeof auth !== 'object' || auth.type !== 'api') {
    throw new Error('Invalid authentication: expected api type');
  }
  if (typeof auth.key !== 'string') {
    throw new Error('API key must be a string');
  }
  if (NEWLINE_CHARS.test(auth.key)) {
    throw new Error('API key must not contain newline characters');
  }
  const key = auth.key.trim();
  if (key.length === 0) {
    throw new Error('API key must not be empty');
  }

  let baseURL = opts?.baseURL || DEFAULT_BASE;
  const metaBase = auth.metadata?.baseURL;
  if (typeof metaBase === 'string' && metaBase.trim().length > 0) {
    baseURL = normalizeBaseURL(metaBase, opts);
  }

  return { key, baseURL };
}
