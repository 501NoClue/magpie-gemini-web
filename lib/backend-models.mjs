import { singleFlight } from './shared/fs-utils.mjs';

const MEDIA_SPECIAL = /(?:^|[-_])(image|music|canvas|video|research)(?:[-_]|$)/i;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

// The backend has no effort parameter: extended thinking uses separate "<id>-thinking-medium"
// and "<id>-thinking" models. A base model with such twins offers low (itself), medium (when
// "<id>-thinking-medium" exists), and high ("<id>-thinking"), while the twins aren't listed on
// their own; a request that names one directly still goes through. Magpie maps any other level
// to the nearest declared one before it reaches us; direct callers get the same rule.
const THINKING_SUFFIX = '-thinking';
const MEDIUM_THINKING_SUFFIX = '-thinking-medium';
const LOW_EFFORTS = new Set(['none', 'minimal', 'low']);
const MODEL_CACHE_MS = 10 * 60 * 1000;
const MAX_MODEL_CACHE_ENTRIES = 64;

const knownModels = new Map();
const inFlightModelLists = new Map();

function modelCacheKey(c) {
  return `${c.baseURL}\n${c.key}`;
}

function setKnownModels(key, ids) {
  if (knownModels.has(key)) {
    knownModels.delete(key);
  } else if (knownModels.size >= MAX_MODEL_CACHE_ENTRIES) {
    const oldestKey = knownModels.keys().next().value;
    if (oldestKey !== undefined) knownModels.delete(oldestKey);
  }
  knownModels.set(key, { ids, at: Date.now() });
}

function awaitWithSignal(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || new DOMException('The operation was aborted.', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

export async function listModels(c, opts) {
  const url = `${c.baseURL}/models`;
  const timeoutSignal = AbortSignal.timeout(opts.modelTimeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${c.key}`,
        'Accept': 'application/json'
      },
      redirect: 'error',
      signal
    });
  } catch (err) {
    if (opts.signal?.aborted) {
      throw opts.signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    const error = new Error('Failed to reach backend models endpoint: ' + (err?.message || err));
    error.status = 502;
    error.unreachable = true;
    throw error;
  }

  if (!res.ok) {
    const error = new Error(`Failed to list models: HTTP ${res.status}`);
    error.status = res.status;
    if (res.status === 401) {
      error.signIn = 'expired';
    }
    throw error;
  }

  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error('Invalid models response: failed to parse JSON');
  }

  if (!body || typeof body !== 'object' || !Array.isArray(body.data)) {
    throw new Error('Invalid models response: expected data array');
  }

  const seen = new Set();
  const validIds = [];

  for (const item of body.data) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      throw new Error('Invalid model entry in response: expected object with string id');
    }
    const id = item.id;
    if (!id || CONTROL_CHARS.test(id)) {
      throw new Error('Invalid model entry in response: invalid id format');
    }
    if (!id.startsWith('gemini-')) {
      continue;
    }
    if (MEDIA_SPECIAL.test(id)) {
      continue;
    }
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    validIds.push(id);
  }

  if (validIds.length === 0) {
    throw new Error('No usable Gemini models found in backend response');
  }

  const ids = new Set(validIds);
  setKnownModels(modelCacheKey(c), ids);

  const result = Object.create(null);
  for (const id of validIds) {
    if (id.endsWith(THINKING_SUFFIX) && ids.has(id.slice(0, -THINKING_SUFFIX.length))) continue;
    if (id.endsWith(MEDIUM_THINKING_SUFFIX) && ids.has(id.slice(0, -MEDIUM_THINKING_SUFFIX.length))) continue;
    const isTwin = id.endsWith(THINKING_SUFFIX) || id.endsWith(MEDIUM_THINKING_SUFFIX);
    const hasMedium = !isTwin && ids.has(id + MEDIUM_THINKING_SUFFIX);
    const hasHigh = !isTwin && ids.has(id + THINKING_SUFFIX);
    const variants = {};
    if (hasMedium || hasHigh) {
      variants.low = {};
      if (hasMedium) variants.medium = {};
      if (hasHigh) variants.high = {};
    }
    result[id] = {
      id,
      providerID: 'gemini-web',
      name: id,
      api: {
        id,
        url: c.baseURL,
        npm: '@ai-sdk/openai-compatible'
      },
      limit: {
        context: opts.contextLimit,
        output: opts.outputLimit
      },
      capabilities: {
        temperature: false,
        reasoning: true,
        attachment: opts.allowImages,
        toolcall: opts.allowTools,
        input: {
          text: true,
          image: opts.allowImages
        },
        output: {
          text: true
        }
      },
      cost: {
        input: 0,
        output: 0,
        cache: {
          read: 0,
          write: 0
        }
      },
      options: {},
      headers: {},
      variants,
      status: 'active'
    };
  }

  return result;
}

// thinkingTwin returns the model a chat request should run on for its reasoning_effort, or null
// to leave it alone. The twin is only used when the backend lists it; if the list can't be
// fetched the request goes out unchanged. Concurrent refreshes share one /v1/models request
// while respecting each individual caller's AbortSignal.
export async function thinkingTwin(body, c, opts, callerSignal) {
  const effort = body.reasoning_effort;
  const model = body.model;
  if (typeof effort !== 'string' || LOW_EFFORTS.has(effort)) return null;
  if (typeof model !== 'string' || model.endsWith(THINKING_SUFFIX) || model.endsWith(MEDIUM_THINKING_SUFFIX)) return null;

  const key = modelCacheKey(c);
  let cached = knownModels.get(key);
  if (!cached || Date.now() - cached.at > MODEL_CACHE_MS) {
    if (callerSignal?.aborted) {
      throw callerSignal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    const refresh = singleFlight(inFlightModelLists, key, () => listModels(c, { ...opts, signal: undefined }));
    try {
      await awaitWithSignal(refresh, callerSignal);
    } catch (err) {
      if (callerSignal?.aborted) throw err;
      return null;
    }
    cached = knownModels.get(key);
  }
  if (effort === 'medium' && cached?.ids.has(model + MEDIUM_THINKING_SUFFIX)) {
    return model + MEDIUM_THINKING_SUFFIX;
  }
  const twin = model + THINKING_SUFFIX;
  return cached?.ids.has(twin) ? twin : null;
}

// keyRefused says whether an error on Gemini's own API is the AI Studio service refusing the key.
// From 0.2.18 it says so as Gemini does: 400 API_KEY_INVALID for a wrong key, 403 for none. A 403
// from Google itself ("The caller does not have permission") is about the account, not the key.
export function keyRefused(status, text) {
  let error;
  try {
    const body = JSON.parse(text);
    error = (Array.isArray(body) ? body[0] : body)?.error;
  } catch {
    return false;
  }
  if (status === 400) return Array.isArray(error?.details) && error.details.some(detail => detail?.reason === 'API_KEY_INVALID');
  return error?.status === 'PERMISSION_DENIED' && /unregistered callers/.test(error.message);
}

const GEMINI_CALL = /^\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;

// geminiTarget is where a call on Gemini's own API goes at the AI Studio service, with the model
// it names: the service's /v1beta, beside the /v1 that baseURL always ends in. Magpie draws with
// an image model there (the model's npm is @ai-sdk/google, see listStudioModels), asking
// <baseURL>/models/<id>:streamGenerateContent?alt=sse. null for any other request, and for one
// with any other query.
export function geminiTarget(url, baseURL) {
  const base = new URL(baseURL);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname + '/')) return null;
  const m = GEMINI_CALL.exec(url.pathname.slice(base.pathname.length));
  if (!m || url.hash || (url.search && url.search !== '?alt=sse')) return null;
  let model;
  try {
    model = decodeURIComponent(m[1]);
  } catch {
    return null;
  }
  return { url: `${baseURL}beta/models/${m[1]}:${m[2]}${url.search}`, model };
}

// Magpie reads insufficient_quota as the whole account out of credit, and it
// rests only the requested model when a quota/rate 429 names that model ID as
// a standalone token. The backend's strict_model 429 uses insufficient_quota
// and names the display name ("4 Hydrogen"), so Magpie locked every Gemini Web
// model, including ones the backend still serves (#147). Rewrite that reply
// here: quota_exceeded keeps Magpie on failQuota, and the requested ID scopes
// the rest. Other 429s (ip_slot_full and the like) pass through unchanged.
const MODEL_ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function idByte(code) {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45 || code === 95 || code === 46;
}

// namesModelToken is Magpie's namesModel: the ID stands alone, not as the
// front of a longer ID (gemini-4-helium in gemini-4-helium-thinking).
function namesModelToken(words, name) {
  const hay = String(words).toLowerCase();
  const n = String(name).toLowerCase();
  if (!n) return false;
  for (let from = 0; ; ) {
    const i = hay.indexOf(n, from);
    if (i < 0) return false;
    const end = i + n.length;
    from = i + 1;
    if (i > 0) {
      const prev = hay.charCodeAt(i - 1);
      if (idByte(prev) || (hay[i - 1] === ':' && i > 1 && idByte(hay.charCodeAt(i - 2)))) continue;
    }
    if (end < hay.length) {
      const next = hay[end];
      const code = hay.charCodeAt(end);
      if (idByte(code) && !(next === '.' && (end + 1 === hay.length || !idByte(hay.charCodeAt(end + 1))))) continue;
    }
    return true;
  }
}

function withRequestedModels(message, models) {
  let text = typeof message === 'string' ? message : '';
  const missing = [];
  for (const model of models) {
    if (typeof model !== 'string' || !MODEL_ID_TOKEN.test(model)) continue;
    if (!namesModelToken(text, model) && !missing.includes(model)) missing.push(model);
  }
  if (!missing.length) return text;
  const named = missing.join(' ');
  return text ? `${text} (${named})` : named;
}

export function rewriteModelDowngradedText(text, models) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const err = body?.error;
  if (!err || typeof err !== 'object' || Array.isArray(err) || err.code !== 'model_downgraded') return null;
  const nextError = { ...err };
  if (nextError.type === 'insufficient_quota' || nextError.type == null || nextError.type === '') {
    nextError.type = 'quota_exceeded';
  }
  if (typeof nextError.message === 'string' && nextError.message.includes('insufficient_quota')) {
    nextError.message = nextError.message.replaceAll('insufficient_quota', 'quota_exceeded');
  }
  nextError.message = withRequestedModels(nextError.message, models);
  return JSON.stringify({ ...body, error: nextError });
}
