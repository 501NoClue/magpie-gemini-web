import { singleFlight } from '../shared/fs-utils.mjs';
import { STUDIO_ID } from './settings.mjs';

const STUDIO_EXCLUDE = /(?:image|nano-banana|tts|audio|live|transcribe|robotics|research|video|music|canvas)/i;
// Catalog capabilities of models made for images, speech or live sessions. Such a model can be
// marked chat_model and named like a text model too (gemini-omni-*), so the name can't tell.
const NON_TEXT_CAPS = ['image_route', 'speech_route', 'live_route', 'aspect_ratio', 'output_resolution', 'interactions_api', 'transcription_output'];
// Of those, the ones an image model (image_route) has. Such a model is listed for Magpie's image
// generation (one with any other is left out still): on Gemini's own API (@ai-sdk/google), as
// Magpie draws only with a plugin's Gemini image model there, asking generateContent for images
// (see forward). Magpie keeps it in its chat model lists too, if it is ticked there.
// interactions_api is one of them. AIStudio2API v0.4.0 stamps it on image models the AI Studio
// page routes through Interactions (gemini-nano-banana-3, Nano Banana 3) while generateContent
// still draws. A model that is not image_route keeps interactions_api as a reason to leave it
// out, unless it is a Deep Research agent.
const IMAGE_CAPS = new Set(['image_route', 'aspect_ratio', 'output_resolution', 'interactions_api']);
// The aspect ratios of an image model whose catalog entry lists none (capability_options
// .image_aspect_ratios), as the service takes them then (openAIImageAspectRatios).
const DEFAULT_ASPECTS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
const ASPECT = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/;
// The image models each backend's last list named (listStudioModels), with their aspect ratios,
// for the requests on Gemini's API (imageModelOf); asked again once this old.
const IMAGE_CATALOG_MS = 10 * 60 * 1000;
const IMAGE_CATALOG_FAIL_BACKOFF_MS = 30 * 1000;
const IMAGE_CATALOG_MAX = 32;
const imageCatalogs = new Map();
const inFlightCatalogs = new Map();
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;
const THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

// Use the backend's usage-page rates, including cached input and whole-request context tiers.
// Missing or malformed prices stay unknown; the model list remains usable on older backends.
function studioModelCost(value) {
  const valid = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const rate = p => p && ['input', 'output', 'cache_read'].every(k => valid(p[k]));
  if (!rate(value)) return undefined;
  const tiers = value.tiers ?? [];
  if (!Array.isArray(tiers) || tiers.some((p, i) => !rate(p) || !Number.isSafeInteger(p.above) || p.above <= (i ? tiers[i - 1].above : 0))) return undefined;
  return {
    preferred: true, input: value.input, output: value.output,
    cache: { read: value.cache_read, write: 0 },
    ...(tiers.length ? { tiers: tiers.map(p => ({ above: p.above, input: p.input, output: p.output, cache_read: p.cache_read, cache_write: 0 })) } : {})
  };
}

function catalogKey(c, opts) {
  return `${c.baseURL}\n${c.key}\n${opts?.imageModels ? '1' : '0'}`;
}

function setImageCatalog(key, entry) {
  if (!imageCatalogs.has(key) && imageCatalogs.size >= IMAGE_CATALOG_MAX) {
    const oldest = imageCatalogs.keys().next().value;
    if (oldest !== undefined) imageCatalogs.delete(oldest);
  }
  imageCatalogs.set(key, entry);
}

export async function listStudioModels(c, opts, modelCost = false) {
  const url = `${c.baseURL}/models`;
  let res;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${c.key}`,
        'Accept': 'application/json'
      },
      redirect: 'error',
      signal: AbortSignal.timeout(opts.modelTimeoutMs)
    });
  } catch (err) {
    const error = new Error('Failed to reach AI Studio backend models endpoint: ' + (err?.message || err));
    error.status = 502;
    error.unreachable = true;
    throw error;
  }

  if (!res.ok) {
    try { await res.body?.cancel(); } catch {}
    const error = new Error(`Failed to list AI Studio models: HTTP ${res.status}`);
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

  const result = Object.create(null);
  const seen = new Set();
  const images = new Map();
  // A model no enabled account's subscription covers is listed without channels, and calls to it
  // get a 403. A backend that lists no channels at all is older than that rule: keep its models.
  const listsChannels = body.data.some(item => Array.isArray(item?.channels));

  for (const item of body.data) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
      throw new Error('Invalid model entry in response: expected object with string id');
    }
    const id = item.id;
    if (!id || CONTROL_CHARS.test(id)) {
      throw new Error('Invalid model entry in response: invalid id format');
    }
    const caps = item.capabilities && typeof item.capabilities === 'object' ? item.capabilities : {};
    // Deep Research agents (deep-research-*) are interaction_route models that AIStudio2API
    // serves on /chat/completions via CreateInteraction + GetInteractionStream, without tool calls.
    const researches = id.startsWith('deep-research-') && caps.interaction_route === true;
    if (!id.startsWith('gemini-') && !researches) continue;
    // Build assistant models inject Google's coding-agent prompt and do not expose
    // ordinary function calling. Keep them out of this general-purpose provider.
    if (/-build$/i.test(id)) continue;

    const methods = Array.isArray(item.supported_generation_methods) ? item.supported_generation_methods : [];
    if (!methods.includes('generateContent')) continue;

    if (caps.chat_model !== true || caps.assistant_route === true) continue;
    // An image model is named for images, and a Deep Research agent for research, so the name
    // filter is for the others only.
    const draws = caps.image_route === true;
    if (draws ? !opts.imageModels : !researches && STUDIO_EXCLUDE.test(id)) continue;
    if (NON_TEXT_CAPS.some(cap => caps[cap] === true && !(draws && IMAGE_CAPS.has(cap)) && !(researches && cap === 'interactions_api'))) continue;
    if (listsChannels && !(Array.isArray(item.channels) && item.channels.length > 0)) continue;

    if (seen.has(id)) continue;
    seen.add(id);

    const upstreamInput = Number.isInteger(item.input_token_limit) && item.input_token_limit > 0
      ? item.input_token_limit
      : 1000000;
    const upstreamOutput = Number.isInteger(item.output_token_limit) && item.output_token_limit > 0
      ? item.output_token_limit
      : 8192;

    let context = opts.explicitContextLimit ? Math.min(upstreamInput, opts.explicitContextLimit) : upstreamInput;
    let output = opts.explicitOutputLimit ? Math.min(upstreamOutput, opts.explicitOutputLimit) : upstreamOutput;
    output = Math.min(output, context);

    const toolcall = Boolean(opts.allowTools && caps.function_declarations === true);
    const reasoning = Boolean(caps.thinking === true || caps.thinking_level === true);
    // Newer catalogs expose each model's supported levels; older external services do not.
    // AIStudio2API 0.3.7 calls Hydrogen's top level extra_high; Magpie's reasoning_effort name is xhigh.
    const levels = Array.isArray(item.thinking_levels)
      ? item.thinking_levels
        .map(level => level === 'extra_high' || level === 'xhigh' ? 'xhigh' : level)
        .filter(level => THINKING_LEVELS.has(level))
      : ['minimal', 'low', 'medium', 'high'];
    const variants = caps.thinking_level === true ? Object.fromEntries(levels.map(level => [level, {}])) : {};
    // An image model takes images to edit or draw from, which allowImages (images in a chat on
    // chat completions) doesn't cover. Multimodal chat models marked media_resolution take video
    // in a chat too (AIStudio2API maps a Chat video_url to inlineData).
    const image = draws || Boolean(opts.allowImages && caps.media_resolution === true);
    const video = !draws && Boolean(opts.allowVideos && caps.media_resolution === true);
    if (draws) {
      const listed = item.capability_options?.image_aspect_ratios;
      const aspects = Array.isArray(listed) ? listed.filter(r => typeof r === 'string' && ASPECT.test(r)) : [];
      images.set(id, aspects.length > 0 ? aspects : DEFAULT_ASPECTS);
    }

    result[id] = {
      id,
      providerID: STUDIO_ID,
      name: item.name || id,
      api: {
        id,
        url: c.baseURL,
        npm: draws ? '@ai-sdk/google' : '@ai-sdk/openai-compatible'
      },
      limit: {
        context,
        output
      },
      capabilities: {
        temperature: !researches,
        reasoning,
        attachment: image || video,
        toolcall,
        input: {
          text: true,
          image,
          video
        },
        output: {
          text: true,
          image: draws
        }
      },
      cost: (modelCost ? studioModelCost(item.estimated_cost) : undefined) ?? { input: 0, output: 0, cache: { read: 0, write: 0 } },
      options: {},
      headers: {},
      variants,
      status: 'active'
    };
  }

  if (Object.keys(result).length === 0) {
    throw new Error('No usable Gemini models found in AI Studio response');
  }

  setImageCatalog(catalogKey(c, opts), { images, at: Date.now(), retryAt: 0 });
  return result;
}

// imageModelOf is the aspect ratios of the image model id, which a request on Gemini's API names
// (see forward), as the backend's list says, asking it again once its last is old: null for a
// model that isn't one. When the list can't be had again, its last still holds; with none, what
// the model is isn't known, and the list's error is thrown for forward to answer with.
export async function imageModelOf(c, opts, id) {
  const key = catalogKey(c, opts);
  const cached = imageCatalogs.get(key);
  const now = Date.now();
  const stale = !cached || now - cached.at > IMAGE_CATALOG_MS;
  const inBackoff = cached && cached.retryAt > now;
  if (stale && !inBackoff) {
    try {
      await singleFlight(inFlightCatalogs, key, () => listStudioModels(c, opts));
    } catch (err) {
      if (!cached) throw err;
      cached.retryAt = Date.now() + IMAGE_CATALOG_FAIL_BACKOFF_MS;
    }
  }
  return imageCatalogs.get(key)?.images.get(id) ?? null;
}

// Magpie keeps the list it already has, and does not log an error, when a models hook
// returns one marked magpie.fellBack. The models it passed in are copied so that mark is
// not written onto its own object.
export function keptModelList(models) {
  const kept = Object.create(null);
  if (models && typeof models === 'object') Object.assign(kept, models);
  kept[Symbol.for('magpie.fellBack')] = true;
  return kept;
}
