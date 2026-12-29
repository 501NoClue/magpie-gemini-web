import { singleFlight } from '../shared/fs-utils.mjs';
import { localStudio } from './config.mjs';
import { studioAdmin } from './admin.mjs';

// AIStudio2API's GET /api/cooldowns is cheap, but Magpie can send several chats at once.
// A few seconds of cache plus one in-flight read keeps the gate from becoming a second
// request per chat, while a 429 from the service drops the cache so the next chat sees
// the cooldown that just started.
export const STUDIO_COOLDOWN_TTL_MS = 4000;
const STUDIO_COOLDOWN_TIMEOUT_MS = 3000;
const SEARCH_SCOPE = 'search';
const BUILD_CHANNEL = 'build';
const GEMINI_CALL = /\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;
const SEARCH_TOOL = /^(google_?search(?:_?retrieval)?|web_?search(?:_preview)?(?:_\d+)?|image_?search)$/i;
const THINKING_SUFFIX = /\((?:minimal|low|medium|high|xhigh|extra[_-]?high)\)$/i;

const cooldownCache = new Map();
const inFlightCooldowns = new Map();
let cooldownEpoch = 0;

export function resetStudioCooldowns() {
  cooldownEpoch += 1;
  cooldownCache.clear();
  inFlightCooldowns.clear();
}

export function invalidateStudioCooldowns(origin) {
  cooldownEpoch += 1;
  if (origin) {
    cooldownCache.delete(origin);
    inFlightCooldowns.delete(origin);
  } else {
    cooldownCache.clear();
    inFlightCooldowns.clear();
  }
}

// boundStudioAccount is the one Google account a managed Magpie card is for.
// Pool cards (metadata.accounts, or an older managed sign-in with neither) and
// unmanaged backends keep the service's own routing.
export function boundStudioAccount(auth) {
  if (auth?.metadata?.managed !== true) return '';
  const account = auth.metadata.account;
  if (typeof account !== 'string') return '';
  const trimmed = account.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return '';
  return trimmed;
}

function utc8Stamp(ms) {
  const shifted = new Date(ms + 8 * 60 * 60 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())} ${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}`;
}

function toolEnablesSearch(tool) {
  if (!tool || typeof tool !== 'object') return false;
  if (
    tool.googleSearch || tool.google_search ||
    tool.googleSearchRetrieval || tool.google_search_retrieval ||
    tool.imageSearch || tool.image_search
  ) return true;
  const type = typeof tool.type === 'string' ? tool.type.replaceAll('-', '_') : '';
  return SEARCH_TOOL.test(type);
}

// Strip Magpie/Gemini decorations so a cooldown recorded on the base ID still
// matches. AIStudio2API rewrites `<model>-search` to `<model>` and records the
// playground cooldown on that base ID.
export function studioCooldownModelId(model) {
  if (typeof model !== 'string') return '';
  let id = model.trim();
  if (id.toLowerCase().startsWith('models/')) id = id.slice('models/'.length);
  id = id.replace(THINKING_SUFFIX, '');
  if (id.toLowerCase().endsWith('-search')) id = id.slice(0, -'-search'.length);
  return id;
}

function studioSearchModelId(model) {
  if (typeof model !== 'string') return '';
  let id = model.trim();
  if (id.toLowerCase().startsWith('models/')) id = id.slice('models/'.length);
  return id.replace(THINKING_SUFFIX, '');
}

export function studioSearchEnabled(model, body) {
  if (studioSearchModelId(model).toLowerCase().endsWith('-search')) return true;
  if (!body || typeof body !== 'object') return false;
  if (body.web_search_options && typeof body.web_search_options === 'object') return true;
  if (body.google_search || body.googleSearch || body.googleSearchRetrieval || body.google_search_retrieval) return true;
  return Array.isArray(body.tools) && body.tools.some(toolEnablesSearch);
}

function cooldownUntil(entry) {
  const until = Date.parse(entry?.until);
  return Number.isFinite(until) ? until : 0;
}

function sameAccount(entry, account) {
  return entry?.account_id === account || entry?.account_label === account;
}

function isAccountWide(entry) {
  return entry?.scope === '*' || entry?.model_id === '*';
}

function isSearchCooldown(entry) {
  return entry?.channel === SEARCH_SCOPE || entry?.model_id === SEARCH_SCOPE || entry?.scope === SEARCH_SCOPE;
}

function later(current, entry, until, kind) {
  if (!current || until > current.until) return { entry, until, kind };
  return current;
}

// matchStudioCooldown picks the cooldown that should stop this chat.
// Build-channel rows are ignored: Magpie's Studio chats use Playground.
// Account-wide '*' wins over a model or search row, so Magpie rests the
// whole card. A search row only matches a search-enabled request.
export function matchStudioCooldown(cooldowns, account, model, search, now = Date.now()) {
  if (!Array.isArray(cooldowns) || !account) return null;
  let accountWide = null;
  let modelHit = null;
  let searchHit = null;
  for (const entry of cooldowns) {
    if (!sameAccount(entry, account)) continue;
    const until = cooldownUntil(entry);
    if (until <= now) continue;
    if (entry.channel === BUILD_CHANNEL) continue;
    if (isAccountWide(entry)) {
      accountWide = later(accountWide, entry, until, 'account');
      continue;
    }
    if (isSearchCooldown(entry)) {
      if (search) searchHit = later(searchHit, entry, until, 'search');
      continue;
    }
    const requested = studioCooldownModelId(model);
    const entryModel = studioCooldownModelId(entry.model_id);
    const entryScope = studioCooldownModelId(entry.scope);
    if (requested && (entryModel === requested || entryScope === requested)) {
      modelHit = later(modelHit, entry, until, 'model');
    }
  }
  return accountWide || modelHit || searchHit;
}

// studioCooldownResponse is the 429 Magpie's routing reads. quota_exceeded
// (not rate_limit_exceeded) is failQuota; "resets at … (UTC+8)," is the
// reset clock; "switch to other models" plus the model id rest only that
// (account, model). An account-wide '*' omits those model phrases and the
// model id so Magpie rests the whole card.
export function studioCooldownResponse(hit, model, now = Date.now()) {
  const until = hit.until;
  const waitSec = Math.max(1, Math.ceil((until - now) / 1000));
  const stamp = utc8Stamp(until);
  const modelScoped = hit.kind !== 'account';
  const named = modelScoped && typeof model === 'string' && model ? ` (${model})` : '';
  const message = modelScoped
    ? `AI Studio quota exceeded for this model${named}. Switch to other models. Quota resets at ${stamp} (UTC+8), retry after then.`
    : `AI Studio account quota exceeded. Quota resets at ${stamp} (UTC+8), retry after then.`;
  const body = JSON.stringify({
    error: {
      message,
      type: 'quota_exceeded',
      code: 'quota_exceeded',
      param: null,
      resets_at: Math.ceil(until / 1000),
      resets_in_seconds: waitSec
    }
  });
  return new Response(body, {
    status: 429,
    headers: {
      'content-type': 'application/json',
      'retry-after': String(waitSec)
    }
  });
}

async function peekStudioIntent(input, init) {
  let req;
  try {
    // Match forward(): init can override a Request. Clone first so the
    // original Request body is still readable when the chat is forwarded.
    // A stream body on URL+init cannot be replayed, so the gate fails open.
    if (!(input instanceof Request)) {
      const body = init?.body;
      const replayable = body == null || typeof body === 'string' || body instanceof Uint8Array
        || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
        || (typeof Blob !== 'undefined' && body instanceof Blob);
      if (!replayable) return null;
    }
    const source = input instanceof Request ? input.clone() : input;
    req = new Request(source, init);
  } catch {
    return null;
  }
  if (req.method !== 'POST') return null;
  let url;
  let bodyText = '';
  try {
    url = new URL(req.url);
    bodyText = await req.text();
  } catch {
    return null;
  }
  const path = url.pathname;
  const chat = path.endsWith('/chat/completions');
  const gemini = GEMINI_CALL.exec(path);
  if (!chat && !gemini) return null;
  let body = {};
  if (bodyText) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      return null;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  }
  let model = '';
  if (chat) {
    model = typeof body.model === 'string' ? body.model : '';
  } else {
    try {
      model = decodeURIComponent(gemini[1]);
    } catch {
      return null;
    }
  }
  if (!model) return null;
  return { model, search: studioSearchEnabled(model, body) };
}

function waitForCaller(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
  }
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException('The operation was aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  promise.catch(() => {});
  return Promise.race([promise, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort);
  });
}

async function loadStudioCooldowns(local, signal) {
  const key = local.origin;
  const cached = cooldownCache.get(key);
  if (cached && Date.now() - cached.at < STUDIO_COOLDOWN_TTL_MS) return cached.cooldowns;
  // The shared admin read uses its own timeout. Binding it to the first
  // caller's AbortSignal would fail-open every concurrent chat if that one
  // request was cancelled.
  const pending = singleFlight(inFlightCooldowns, key, async () => {
    const again = cooldownCache.get(key);
    if (again && Date.now() - again.at < STUDIO_COOLDOWN_TTL_MS) return again.cooldowns;
    const epoch = cooldownEpoch;
    const data = await studioAdmin(local, 'GET', '/api/cooldowns', null, {
      timeoutMs: STUDIO_COOLDOWN_TIMEOUT_MS
    });
    const cooldowns = Array.isArray(data?.cooldowns) ? data.cooldowns : [];
    // A 429 that landed while this read was in flight must not be overwritten
    // by the snapshot that started before the cooldown appeared.
    if (epoch === cooldownEpoch) {
      cooldownCache.set(key, { at: Date.now(), cooldowns });
    }
    return cooldowns;
  });
  return waitForCaller(pending, signal);
}

// studioCooldownGate returns a local 429 when this card's account is cooling
// for the requested model (or for search, or for every model). Admin errors
// and timeouts fail open so a down management API does not block chats.
export async function studioCooldownGate(input, init, account, opts = {}, signal) {
  if (!account) return null;
  const intent = await peekStudioIntent(input, init);
  if (!intent) return null;
  const local = localStudio(opts);
  if (!local) return null;
  let cooldowns;
  try {
    cooldowns = await loadStudioCooldowns(local, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    return null;
  }
  const hit = matchStudioCooldown(cooldowns, account, intent.model, intent.search);
  if (!hit) return null;
  return studioCooldownResponse(hit, intent.model);
}
