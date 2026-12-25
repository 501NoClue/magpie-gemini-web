// The line Magpie ends a drawing's prompt with when a size is asked for (drawPrompt): a ratio
// given as one, or the nearest of its usual ones to a WIDTHxHEIGHT size.
const ASPECT_LINE = /\n\nAspect ratio: (\d+(?:\.\d+)?):(\d+(?:\.\d+)?)\./;

function parseAspectLog(ratio) {
  if (typeof ratio !== 'string') return NaN;
  const sep = ratio.indexOf(':');
  if (sep <= 0) return NaN;
  const w = Number(ratio.slice(0, sep));
  const h = Number(ratio.slice(sep + 1));
  if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return NaN;
  return Math.log(w / h);
}

// aspectRatio moves the aspect ratio a generateContent request's prompt names to
// imageConfig.aspectRatio, as one of aspects, the model's: the one named when the model takes it,
// else the nearest. With the line in its prompt, gemini-3.1-flash-lite-image (seen on
// AIStudio2API 0.2.17) answered with no image at all, each of three times; with imageConfig it
// drew. A request that names a ratio in imageConfig already is left as it is.
// Returns true if body was modified.
export function aspectRatio(body, aspects) {
  if (!Array.isArray(aspects) || aspects.length === 0) return false;
  const config = body.generationConfig && typeof body.generationConfig === 'object' && !Array.isArray(body.generationConfig)
    ? body.generationConfig
    : {};
  if (config.imageConfig?.aspectRatio) return false;
  const contents = Array.isArray(body.contents) ? body.contents : [];
  const content = contents.findLast(c => c?.role === 'user' && Array.isArray(c.parts));
  const part = content?.parts.find(p => typeof p?.text === 'string' && ASPECT_LINE.test(p.text));
  if (!part) return false;
  const match = ASPECT_LINE.exec(part.text);
  const asked = `${match[1]}:${match[2]}`;
  const targetLog = parseAspectLog(asked);
  if (!Number.isFinite(targetLog)) return false;

  let nearest = null;
  if (aspects.includes(asked)) {
    nearest = asked;
  } else {
    let bestDist = Infinity;
    for (const candidate of aspects) {
      const candidateLog = parseAspectLog(candidate);
      if (!Number.isFinite(candidateLog)) continue;
      const dist = Math.abs(candidateLog - targetLog);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = candidate;
      }
    }
  }
  if (!nearest) return false;

  part.text = part.text.replace(ASPECT_LINE, '');
  body.generationConfig = { ...config, imageConfig: { ...config.imageConfig, aspectRatio: nearest } };
  return true;
}

// Gemini Web rejects a request with more than 10 attachments (gemini-web2api-go's
// maxAttachmentFiles). A signed-in prompt longer than max_prompt_bytes (default 128000)
// is uploaded as message.txt and takes one of those slots, so 10 images plus that file
// is 11. Only the Gemini Web plugin sets maxImages: 'auto'; AI Studio does not.
const GEMINI_WEB_ATTACHMENT_LIMIT = 10;
const GEMINI_WEB_MAX_PROMPT_BYTES = 128000;
// Room for formatToolResult's rewrite and for the tool-protocol wording this estimate
// approximates rather than copies. messagesToPrompt's own labels are counted below.
const GEMINI_WEB_PROMPT_SLACK = 8192;
// Raw text and tool JSON, before those labels. Past this, formatting can push the
// prompt over max_prompt_bytes, so the message.txt slot is reserved early (#106).
const GEMINI_WEB_RAW_RESERVE_AT = 96000;
const ROLE_PREFIX_BYTES = {
  system: Buffer.byteLength('[System instruction]: '),
  assistant: Buffer.byteLength('[Assistant]: '),
  tool: Buffer.byteLength('[Tool result]: ')
};
const PROMPT_GAP_BYTES = 2;
const TOOL_CALL_WRAP_BYTES = Buffer.byteLength('```tool_call\n{"name": "", "arguments": }\n```');
const TOOL_PROTOCOL_BYTES = 2048;
const TOOL_RESULT_WRAP_BYTES = 256;

function utf8Bytes(value) {
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8');
  if (value == null) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8');
  } catch {
    return GEMINI_WEB_MAX_PROMPT_BYTES;
  }
}

function textContentBytes(content) {
  if (typeof content === 'string') return content ? utf8Bytes(content) : 0;
  if (!Array.isArray(content)) return 0;
  let bytes = 0;
  let parts = 0;
  for (const part of content) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
      bytes += utf8Bytes(part.text);
      parts++;
    }
  }
  if (parts > 1) bytes += parts - 1;
  return bytes;
}

// toolDefinitionJSON is the compact tool list messagesToPrompt embeds. tool_choice "none"
// leaves the tools out of the prompt, so they do not count toward the file.
function toolDefinitionJSON(body) {
  const tools = Array.isArray(body.tools) && body.tools.length > 0 ? body.tools
    : Array.isArray(body.functions) && body.functions.length > 0 ? body.functions
    : null;
  if (!tools || body.tool_choice === 'none') return '';
  let forced = '';
  const choice = body.tool_choice;
  if (choice && typeof choice === 'object') {
    const name = choice.function?.name ?? choice.name;
    if (typeof name === 'string') forced = name;
  }
  const defs = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const fn = tool.type === 'function' && tool.function && typeof tool.function === 'object' ? tool.function : tool;
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (forced && name !== forced) continue;
    defs.push({
      name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters ?? null
    });
  }
  return defs.length ? JSON.stringify(defs) : '';
}

// Single-pass estimator computing both the formatted messagesToPrompt byte length (`base`)
// and the raw text + tool JSON byte length (`raw`). Image URLs are not part of that prompt.
function measureGeminiWebPromptBytes(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  let base = 0;
  let raw = 0;
  let parts = 0;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const contentBytes = textContentBytes(msg.content);
    raw += contentBytes;
    let piece = contentBytes;
    const role = msg.role === 'system' || msg.role === 'assistant' || msg.role === 'tool' ? msg.role : '';
    if (role) piece += ROLE_PREFIX_BYTES[role];
    if (msg.role === 'tool') piece += TOOL_RESULT_WRAP_BYTES;
    if (typeof msg.name === 'string') piece += utf8Bytes(msg.name);
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const fn = call?.function;
        piece += TOOL_CALL_WRAP_BYTES;
        if (fn && typeof fn === 'object') {
          const fnBytes = utf8Bytes(fn.name) + utf8Bytes(fn.arguments);
          piece += fnBytes;
          raw += fnBytes;
        }
      }
    }
    if (piece > 0) {
      base += piece;
      parts++;
    }
  }
  const defs = toolDefinitionJSON(body);
  if (defs) {
    const defsBytes = utf8Bytes(defs);
    base += TOOL_PROTOCOL_BYTES + defsBytes;
    raw += defsBytes;
    parts += 2;
  }
  if (parts > 1) base += (parts - 1) * PROMPT_GAP_BYTES;
  return { base, raw };
}

function exceedsContextThreshold(base, raw) {
  return base > GEMINI_WEB_MAX_PROMPT_BYTES - GEMINI_WEB_PROMPT_SLACK
    || raw > GEMINI_WEB_RAW_RESERVE_AT;
}

function duplicateImageText(n) {
  return `[Duplicate image omitted: identical to attached image #${n} in this request]`;
}

function omittedImageText() {
  return `[Earlier image omitted to stay within Gemini Web's limit of ${GEMINI_WEB_ATTACHMENT_LIMIT} attachments per request]`;
}

function imageSpots(messages) {
  const spots = [];
  for (let mi = 0; mi < messages.length; mi++) {
    const content = messages[mi]?.content;
    if (!Array.isArray(content)) continue;
    for (let pi = 0; pi < content.length; pi++) {
      const part = content[pi];
      if (part?.type !== 'image_url') continue;
      const url = part.image_url?.url;
      if (typeof url !== 'string' || !url.trim()) continue;
      spots.push({ mi, pi, url });
    }
  }
  return spots;
}

// planImageSlots keeps the newest copy of each image URL, then the newest `limit` of those.
// Earlier copies become a short note so the model still knows an image was there.
function planImageSlots(spots, newest, uniqueIdx, limit) {
  const dropCount = Math.max(0, uniqueIdx.length - limit);
  const drop = dropCount > 0 ? new Set(uniqueIdx.slice(0, dropCount)) : null;
  const numberOf = new Map();
  let n = 0;
  for (const i of uniqueIdx) {
    if (!drop || !drop.has(i)) numberOf.set(spots[i].url, ++n);
  }
  let extra = 0;
  let changed = false;
  const texts = new Array(spots.length);
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i];
    if (newest.get(spot.url) === i && (!drop || !drop.has(i))) {
      texts[i] = null;
      continue;
    }
    const kept = numberOf.get(spot.url);
    const text = kept ? duplicateImageText(kept) : omittedImageText();
    extra += utf8Bytes(text) + 1;
    texts[i] = text;
    changed = true;
  }
  return { texts, extra, changed };
}

// fitGeminiWebImages rewrites a chat body so Gemini Web is not asked for an 11th attachment.
// Returns whether the body changed. A request that already fits is left byte for byte.
export function fitGeminiWebImages(body) {
  if (!Array.isArray(body?.messages)) return false;
  const spots = imageSpots(body.messages);
  if (!spots.length) return false;

  const newest = new Map();
  for (let i = spots.length - 1; i >= 0; i--) {
    if (!newest.has(spots[i].url)) newest.set(spots[i].url, i);
  }
  const uniqueIdx = [];
  for (let i = 0; i < spots.length; i++) {
    if (newest.get(spots[i].url) === i) uniqueIdx.push(i);
  }

  // With fewer than 10 unique images, neither limit=9 nor limit=10 can drop any unique image.
  // Skip prompt-byte estimation and tool-schema JSON serialization completely.
  let plan;
  if (uniqueIdx.length < GEMINI_WEB_ATTACHMENT_LIMIT) {
    if (uniqueIdx.length === spots.length) return false;
    plan = planImageSlots(spots, newest, uniqueIdx, GEMINI_WEB_ATTACHMENT_LIMIT);
  } else {
    const { base, raw } = measureGeminiWebPromptBytes(body);
    let limit = exceedsContextThreshold(base, raw)
      ? GEMINI_WEB_ATTACHMENT_LIMIT - 1
      : GEMINI_WEB_ATTACHMENT_LIMIT;
    plan = planImageSlots(spots, newest, uniqueIdx, limit);
    // Placeholders are new prompt text. If they cross the line, reserve the slot too.
    if (limit === GEMINI_WEB_ATTACHMENT_LIMIT && exceedsContextThreshold(base + plan.extra, raw + plan.extra)) {
      plan = planImageSlots(spots, newest, uniqueIdx, GEMINI_WEB_ATTACHMENT_LIMIT - 1);
    }
  }

  if (!plan.changed) return false;
  for (let i = 0; i < spots.length; i++) {
    if (plan.texts[i] == null) continue;
    const { mi, pi } = spots[i];
    body.messages[mi].content[pi] = { type: 'text', text: plan.texts[i] };
  }
  return true;
}
