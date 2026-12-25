// Gemini's web app marks the sentences it grounds in a source with [cite_start] … [cite: 1, 2],
// which its page turns into citation chips. The context an agent sends counts as the source.
// The optimized backend strips the same markers before it parses a ```tool_call``` fence, so a
// marker inside or beside the fence cannot make the tool JSON fail. This layer strips them
// again from every chat completion, streamed or whole: content, reasoning, and tool-call
// arguments, including when an older backend still forwards the raw text.
//
// dropLateReasoning, further down, is not citation stripping. The Gemini Web adapter applies
// it to every chat stream, including when stripping is off. Stripping runs first. A reasoning
// tail the filter is still holding is released before that choice's answer text, and reasoning
// that still comes out afterward is dropped.

const REASONING_FIELDS = ['reasoning_content', 'reasoning'];
const TEXT_FIELDS = ['content', 'reasoning_content', 'reasoning'];

function isDigit(code) {
  return code >= 48 && code <= 57;
}

function isOtherJsWhitespace(text, i, code) {
  if (code < 0x80) return code >= 0x0a && code <= 0x0d; // \n \v \f \r
  return code === 0xa0 || code === 0xfeff || /\s/.test(text[i]);
}

function isJsWhitespace(text, i, code) {
  return code === 32 || code === 9 || isOtherJsWhitespace(text, i, code);
}

function skipJsWhitespace(text, i) {
  const len = text.length;
  while (i < len && isJsWhitespace(text, i, text.charCodeAt(i))) i++;
  return i;
}

// Linear-time O(N) scanner equivalent to:
//   /[ \t]*\[cite:\s*\d+(?:\s*,\s*\d+)*\s*\]|\[cite_(?:start|end)\]/g
export function stripCites(text) {
  if (typeof text !== 'string') return text;
  let pos = text.indexOf('[cite');
  if (pos === -1) return text;

  const len = text.length;
  let out = '';
  let copyFrom = 0;
  let searchFrom = 0;

  while (pos !== -1) {
    const nextCode = text.charCodeAt(pos + 5);
    let matchStart = -1;
    let matchEnd = -1;

    if (nextCode === 95) { // '_'
      if (text.startsWith('[cite_start]', pos)) {
        matchStart = pos;
        matchEnd = pos + 12;
      } else if (text.startsWith('[cite_end]', pos)) {
        matchStart = pos;
        matchEnd = pos + 10;
      } else {
        searchFrom = pos + 5;
      }
    } else if (nextCode === 58) { // ':'
      let j = skipJsWhitespace(text, pos + 6);
      if (j < len && isDigit(text.charCodeAt(j))) {
        while (j < len && isDigit(text.charCodeAt(j))) j++;
        let ok = true;
        while (j < len) {
          j = skipJsWhitespace(text, j);
          if (j < len && text.charCodeAt(j) === 44) { // ','
            j = skipJsWhitespace(text, j + 1);
            if (j < len && isDigit(text.charCodeAt(j))) {
              while (j < len && isDigit(text.charCodeAt(j))) j++;
              continue;
            }
            ok = false;
            break;
          }
          break;
        }
        if (ok && j < len && text.charCodeAt(j) === 93) { // ']'
          matchStart = pos;
          while (matchStart > copyFrom) {
            const c = text.charCodeAt(matchStart - 1);
            if (c === 32 || c === 9) matchStart--;
            else break;
          }
          matchEnd = j + 1;
        } else {
          searchFrom = j > pos + 5 ? j : pos + 5;
        }
      } else {
        searchFrom = j > pos + 5 ? j : pos + 5;
      }
    } else {
      searchFrom = pos + 5;
    }

    if (matchEnd !== -1) {
      out += text.slice(copyFrom, matchStart);
      copyFrom = matchEnd;
      searchFrom = matchEnd;
    }
    pos = text.indexOf('[cite', searchFrom);
  }

  if (copyFrom === 0) return text;
  return copyFrom < len ? out + text.slice(copyFrom) : out;
}

// O(tail) backward scanner for the end of a piece that may be the start of a marker the next
// piece finishes, with the blanks before it, which go with a [cite: n]. Equivalent to:
//   /[ \t]*(?:\[(?:c(?:i(?:t(?:e(?:_(?:s(?:t(?:a(?:r(?:t)?)?)?)?|e(?:n(?:d)?)?)?|:[\d,\s]*)?)?)?)?)?)?$/
function partialTailLength(text) {
  const len = text.length;
  if (len === 0) return 0;

  let i = len - 1;
  let trailingHorizWs = 0;
  let countingHorizWs = true;
  while (i >= 0) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 9) {
      if (countingHorizWs) trailingHorizWs++;
      i--;
    } else if (isDigit(code) || code === 44 || isOtherJsWhitespace(text, i, code)) {
      countingHorizWs = false;
      i--;
    } else {
      break;
    }
  }

  if (i < len - 1) {
    if (i >= 5 && text.charCodeAt(i) === 58 && text.startsWith('[cite:', i - 5)) {
      let start = i - 5;
      while (start > 0) {
        const c = text.charCodeAt(start - 1);
        if (c === 32 || c === 9) start--;
        else break;
      }
      return len - start;
    }
    return trailingHorizWs;
  }

  const minPos = len > 11 ? len - 11 : 0;
  for (let k = len - 1; k >= minPos; k--) {
    if (text.charCodeAt(k) === 91) { // '['
      const suffix = text.slice(k);
      if ('[cite_start'.startsWith(suffix) || '[cite_end'.startsWith(suffix) || suffix === '[cite:') {
        let start = k;
        while (start > 0) {
          const c = text.charCodeAt(start - 1);
          if (c === 32 || c === 9) start--;
          else break;
        }
        return len - start;
      }
      return 0;
    }
  }
  return 0;
}

function nonEmptyContent(delta) {
  return typeof delta?.content === 'string' && delta.content.length > 0;
}

// CiteFilter strips one streamed text: push gives what can go now, holding back an end that may
// be a marker's start; flush gives what it held.
export class CiteFilter {
  held = '';

  push(piece) {
    const input = this.held ? this.held + piece : piece;
    if (!input) return '';
    const text = stripCites(input);
    const tailLen = partialTailLength(text);
    if (tailLen === 0) {
      this.held = '';
      return text;
    }
    this.held = text.slice(text.length - tailLen);
    return text.slice(0, text.length - tailLen);
  }

  flush() {
    const rest = this.held;
    this.held = '';
    return rest;
  }
}

// Parses one SSE event block (already split on blank lines). Returns { data, prefix }
// when the event has at least one `data:` line, or null for comment/metadata-only events.
function parseSseEvent(raw) {
  if (!raw.includes('\n') && !raw.includes('\r')) {
    if (raw.startsWith('data:')) {
      const data = raw.charCodeAt(5) === 32 ? raw.slice(6) : raw.slice(5);
      return { data, prefix: '' };
    }
    return raw === 'data' ? { data: '', prefix: '' } : null;
  }
  const lines = raw.split(/\r?\n/);
  const dataLines = [];
  const prefixLines = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('data:')) {
      dataLines.push(line.charCodeAt(5) === 32 ? line.slice(6) : line.slice(5));
    } else if (line === 'data') {
      dataLines.push('');
    } else if (line) {
      prefixLines.push(line);
    }
  }
  if (!dataLines.length) return null;
  return {
    data: dataLines.length === 1 ? dataLines[0] : dataLines.join('\n'),
    prefix: prefixLines.length ? prefixLines.join('\n') + '\n' : ''
  };
}

function encodeRawEvent(raw, encoder) {
  return encoder.encode((raw.includes('\r') ? raw.replace(/\r\n?/g, '\n') : raw) + '\n\n');
}

function choiceFiltersFor(filters, index) {
  let entry = filters.get(index);
  if (!entry) {
    entry = { content: null, reasoning_content: null, reasoning: null, tools: null };
    filters.set(index, entry);
  }
  return entry;
}

function flushChoiceFilters(entry) {
  let delta = null;
  for (let i = 0; i < TEXT_FIELDS.length; i++) {
    const field = TEXT_FIELDS[i];
    const f = entry[field];
    if (f && f.held) {
      const rest = f.flush();
      if (rest) (delta ??= {})[field] = rest;
    }
  }
  if (entry.tools) {
    for (const [callIndex, f] of entry.tools) {
      if (!f.held) continue;
      const rest = f.flush();
      if (rest) ((delta ??= {}).tool_calls ??= []).push({ index: callIndex, function: { arguments: rest } });
    }
  }
  return delta;
}

// heldChunk is a chunk carrying what the filters still hold, for the end of a stream, made
// after last, the stream's last chunk.
function heldChunk(filters, last) {
  const choices = [];
  for (const [index, entry] of filters) {
    const delta = flushChoiceFilters(entry);
    if (delta) choices.push({ index, delta });
  }
  if (!choices.length) return null;
  const { id, object, created, model } = last || {};
  return { id, object, created, model, choices };
}

// mergeHeld adds what the filters hold to chunk for ONLY the choice(s) that finished in this
// chunk, leaving still-streaming choices' filters intact. Returns true if chunk was modified.
function mergeHeld(chunk, filters, finishedIndices) {
  let changed = false;
  for (const index of finishedIndices) {
    const entry = filters.get(index);
    if (!entry) continue;
    const heldDelta = flushChoiceFilters(entry);
    if (!heldDelta) continue;
    changed = true;
    const c = chunk.choices.find(x => (x?.index ?? 0) === index);
    if (!c) {
      chunk.choices.push({ index, delta: heldDelta });
      continue;
    }
    const d = (c.delta ??= {});
    for (const [field, rest] of Object.entries(heldDelta)) {
      if (field !== 'tool_calls') {
        d[field] = (typeof d[field] === 'string' ? d[field] : '') + rest;
        continue;
      }
      for (const call of rest) {
        const same = (d.tool_calls ??= []).find(x => (x?.index ?? 0) === call.index);
        if (same) (same.function ??= {}).arguments = (same.function.arguments ?? '') + call.function.arguments;
        else d.tool_calls.push(call);
      }
    }
  }
  return changed;
}

// citeStream strips the markers from an SSE stream of chat completion chunks. An event that
// isn't a chunk goes on as it came; what the filters hold goes out before the stream ends.
// releaseReasoningBeforeContent is the Gemini Web chat path: a held reasoning tail is sent
// before the answer text instead of on the finish chunk or just before [DONE].
// dropLateReasoning fuses late-reasoning removal into the same SSE decode/parse/stringify pass.
export function citeStream(body, opts) {
  const releaseReasoning = opts?.releaseReasoningBeforeContent === true;
  const dropLate = opts?.dropLateReasoning === true;
  const filters = new Map();
  const started = dropLate ? new Set() : null;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  let last = null;

  const encodeJson = (data, prefix = '') => encoder.encode(`${prefix}data: ${JSON.stringify(data)}\n\n`);

  const emitSynthetic = (chunk, controller) => {
    if (!chunk) return;
    if (dropLate) {
      const next = scrubChunk(chunk, started);
      if (next !== DROP) controller.enqueue(encodeJson(next));
      return;
    }
    controller.enqueue(encodeJson(chunk));
  };

  const flushAll = controller => {
    emitSynthetic(heldChunk(filters, last), controller);
  };

  const handle = (raw, controller) => {
    const parsed = parseSseEvent(raw);
    if (!parsed) return controller.enqueue(encodeRawEvent(raw, encoder));
    const { data, prefix } = parsed;
    if (data.trim() === '[DONE]') {
      flushAll(controller);
      return controller.enqueue(encodeRawEvent(raw, encoder));
    }
    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch {
      return controller.enqueue(encodeRawEvent(raw, encoder));
    }
    if (chunk && typeof chunk === 'object' && !Array.isArray(chunk)) last = chunk;

    let changed = false;
    let pushedSingleIdx = -1;
    let pushedSingleMask = 0;
    let pushedMulti = null;
    let finishedIndices = null;
    let hasNonEmptyContent = false;

    const choices = Array.isArray(chunk?.choices) ? chunk.choices : null;
    if (choices) {
      for (let i = 0; i < choices.length; i++) {
        const choice = choices[i];
        if (!choice || typeof choice !== 'object') continue;
        const at = choice.index ?? 0;
        if (choice.finish_reason) (finishedIndices ??= new Set()).add(at);
        const d = choice.delta;
        if (!d || typeof d !== 'object' || Array.isArray(d)) continue;

        let entry = null;
        if (typeof d.content === 'string') {
          entry = choiceFiltersFor(filters, at);
          const f = (entry.content ??= new CiteFilter());
          const next = f.push(d.content);
          if (next !== d.content) { d.content = next; changed = true; }
          if (d.content.length > 0) hasNonEmptyContent = true;
        }
        if (typeof d.reasoning_content === 'string') {
          if (releaseReasoning) {
            if (choices.length === 1) { pushedSingleIdx = at; pushedSingleMask |= 1; }
            else (pushedMulti ??= new Map()).set(at, (pushedMulti.get(at) ?? 0) | 1);
          }
          entry ??= choiceFiltersFor(filters, at);
          const f = (entry.reasoning_content ??= new CiteFilter());
          const next = f.push(d.reasoning_content);
          if (next !== d.reasoning_content) { d.reasoning_content = next; changed = true; }
        }
        if (typeof d.reasoning === 'string') {
          if (releaseReasoning) {
            if (choices.length === 1) { pushedSingleIdx = at; pushedSingleMask |= 2; }
            else (pushedMulti ??= new Map()).set(at, (pushedMulti.get(at) ?? 0) | 2);
          }
          entry ??= choiceFiltersFor(filters, at);
          const f = (entry.reasoning ??= new CiteFilter());
          const next = f.push(d.reasoning);
          if (next !== d.reasoning) { d.reasoning = next; changed = true; }
        }
        if (Array.isArray(d.tool_calls)) {
          for (let j = 0; j < d.tool_calls.length; j++) {
            const call = d.tool_calls[j];
            const fn = call?.function;
            if (typeof fn?.arguments === 'string') {
              entry ??= choiceFiltersFor(filters, at);
              const tools = (entry.tools ??= new Map());
              const callIdx = call.index ?? 0;
              let f = tools.get(callIdx);
              if (!f) { f = new CiteFilter(); tools.set(callIdx, f); }
              const next = f.push(fn.arguments);
              if (next !== fn.arguments) { fn.arguments = next; changed = true; }
            }
          }
        }
      }
    }

    // Release held reasoning tails ahead of a choice's answer text. A tail of reasoning this
    // chunk just carried stays on that reasoning; an earlier tail goes out on its own first.
    let lead = null;
    if (releaseReasoning && hasNonEmptyContent && choices) {
      const leadChoices = [];
      for (let i = 0; i < choices.length; i++) {
        const choice = choices[i];
        const d = choice?.delta;
        if (!d || typeof d !== 'object' || Array.isArray(d) || !nonEmptyContent(d)) continue;
        const at = choice.index ?? 0;
        const entry = filters.get(at);
        if (!entry) continue;
        const pushedMask = pushedMulti ? (pushedMulti.get(at) ?? 0) : (pushedSingleIdx === at ? pushedSingleMask : 0);
        let leadDelta = null;
        if (entry.reasoning_content?.held) {
          const rest = entry.reasoning_content.flush();
          if (rest) {
            if (pushedMask & 1) {
              d.reasoning_content = (typeof d.reasoning_content === 'string' ? d.reasoning_content : '') + rest;
              changed = true;
            } else {
              (leadDelta ??= {}).reasoning_content = rest;
            }
          }
        }
        if (entry.reasoning?.held) {
          const rest = entry.reasoning.flush();
          if (rest) {
            if (pushedMask & 2) {
              d.reasoning = (typeof d.reasoning === 'string' ? d.reasoning : '') + rest;
              changed = true;
            } else {
              (leadDelta ??= {}).reasoning = rest;
            }
          }
        }
        if (leadDelta) leadChoices.push({ index: at, delta: leadDelta });
      }
      if (leadChoices.length) {
        const { id, object, created, model } = chunk;
        lead = { id, object, created, model, choices: leadChoices };
      }
    }

    // a client may take the chunk that finishes a choice for its end: what is held goes in it
    if (finishedIndices && mergeHeld(chunk, filters, finishedIndices)) {
      changed = true;
    }

    if (lead) emitSynthetic(lead, controller);

    if (dropLate) {
      const next = scrubChunk(chunk, started);
      if (next === DROP) return;
      if (next === chunk && !changed) {
        controller.enqueue(encodeRawEvent(raw, encoder));
        return;
      }
      controller.enqueue(encodeJson(next, prefix));
      return;
    }

    if (!changed) {
      controller.enqueue(encodeRawEvent(raw, encoder));
      return;
    }
    controller.enqueue(encodeJson(chunk, prefix));
  };

  return body.pipeThrough(new TransformStream({
    transform(piece, controller) {
      buffer += decoder.decode(piece, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const raw of events) if (raw) handle(raw, controller);
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer.replace(/\s+$/, ''), controller);
      flushAll(controller);
    }
  }));
}

// citeJSON strips the markers from a whole chat completion.
export function citeJSON(text) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return text;
  }
  let changed = false;
  for (const choice of Array.isArray(body?.choices) ? body.choices : []) {
    const m = choice?.message;
    if (!m || typeof m !== 'object') continue;
    for (const field of TEXT_FIELDS) {
      if (typeof m[field] === 'string') {
        const cleaned = stripCites(m[field]);
        if (cleaned !== m[field]) { m[field] = cleaned; changed = true; }
      }
    }
    for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
      const fn = call?.function;
      if (typeof fn?.arguments === 'string') {
        const cleaned = stripCites(fn.arguments);
        if (cleaned !== fn.arguments) { fn.arguments = cleaned; changed = true; }
      }
    }
  }
  return changed ? JSON.stringify(body) : text;
}

const CHUNK_ENVELOPE = new Set(['id', 'object', 'created', 'model', 'choices']);
const DROP = Symbol('dropLateReasoning');

// A choice that only carried late reasoning is omitted. finish_reason null is the backend's
// ordinary "not finished" mark, so it does not by itself keep the choice; a real finish does.
function choiceKept(choice, delta) {
  if (Object.keys(delta).length > 0) return true;
  if (choice.finish_reason != null) return true;
  return Object.keys(choice).some(key => key !== 'index' && key !== 'delta' && key !== 'finish_reason');
}

function chunkKept(chunk, choices) {
  if (choices.length > 0) return true;
  return Object.keys(chunk).some(key => !CHUNK_ENVELOPE.has(key));
}

function scrubChoice(choice, started) {
  if (!choice || typeof choice !== 'object') return choice;
  const delta = choice.delta;
  if (!delta || typeof delta !== 'object' || Array.isArray(delta)) return choice;
  const index = choice.index ?? 0;
  const late = started.has(index);
  let next = delta;
  if (late && REASONING_FIELDS.some(field => Object.hasOwn(delta, field))) {
    next = { ...delta };
    for (const field of REASONING_FIELDS) delete next[field];
  }
  // The answer starts only after this choice's reasoning has been kept or dropped, so reasoning
  // that shares a chunk with the first answer text is still the pre-answer phase.
  if (nonEmptyContent(next)) started.add(index);
  if (next === delta) return choice;
  if (!choiceKept(choice, next)) return DROP;
  return { ...choice, delta: next };
}

function scrubChunk(chunk, started) {
  if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk) || !Array.isArray(chunk.choices)) return chunk;
  let changed = false;
  const choices = [];
  for (const choice of chunk.choices) {
    const next = scrubChoice(choice, started);
    if (next === DROP) {
      changed = true;
      continue;
    }
    if (next !== choice) changed = true;
    choices.push(next);
  }
  if (!changed) return chunk;
  if (!chunkKept(chunk, choices)) return DROP;
  return { ...chunk, choices };
}

// dropLateReasoning removes reasoning that arrives after a choice has already streamed a
// non-empty answer. Gemini Web sends the answer as it grows, then may send a further reasoning
// delta for the part of the final summary that was not in the streamed prefix. A client that
// opens a section per reasoning span then folds the earlier answer away. Reasoning from before
// the answer stays, including a citation tail released ahead of the answer text. A tail the
// citation filter still flushes later — on the finish chunk, or just before [DONE] — is
// removed here. An empty content string does not count as the answer. Each choice index is
// tracked on its own. Events that are not chat chunks — comments, [DONE], usage — pass through.
export function dropLateReasoning(body) {
  const started = new Set();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';

  const handle = (raw, controller) => {
    const parsed = parseSseEvent(raw);
    if (!parsed || parsed.data.trim() === '[DONE]') {
      controller.enqueue(encodeRawEvent(raw, encoder));
      return;
    }
    let chunk;
    try {
      chunk = JSON.parse(parsed.data);
    } catch {
      controller.enqueue(encodeRawEvent(raw, encoder));
      return;
    }
    const next = scrubChunk(chunk, started);
    if (next === chunk) {
      controller.enqueue(encodeRawEvent(raw, encoder));
      return;
    }
    if (next !== DROP) controller.enqueue(encoder.encode(`${parsed.prefix}data: ${JSON.stringify(next)}\n\n`));
  };

  return body.pipeThrough(new TransformStream({
    transform(piece, controller) {
      buffer += decoder.decode(piece, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/);
      buffer = events.pop();
      for (const raw of events) if (raw) handle(raw, controller);
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) handle(buffer.replace(/\s+$/, ''), controller);
    }
  }));
}
