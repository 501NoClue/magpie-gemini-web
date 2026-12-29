import { citeStream, citeJSON, dropLateReasoning } from './cite.mjs';
import {
  DEFAULT_BASE,
  PLUGIN_ICON,
  UNREACHABLE_HEADER,
  makeOpenAIError,
  normalizeBaseURL,
  settings,
  credentials
} from './backend-config.mjs';
import { aspectRatio, fitGeminiWebImages } from './backend-images.mjs';
import {
  listModels,
  thinkingTwin,
  geminiTarget,
  keyRefused,
  rewriteModelDowngradedText
} from './backend-models.mjs';

export {
  DEFAULT_BASE,
  PLUGIN_ICON,
  UNREACHABLE_HEADER,
  makeOpenAIError,
  normalizeBaseURL,
  settings,
  credentials,
  listModels
};

// waitTimer aborts its signal when one wait on the backend, from start() to stop(), outlasts ms.
function waitTimer(ms) {
  const controller = new AbortController();
  let timeout;
  return {
    signal: controller.signal,
    start() {
      clearTimeout(timeout);
      timeout = setTimeout(() => {
        controller.abort(new DOMException(`The backend sent nothing for ${ms} ms`, 'TimeoutError'));
      }, ms);
    },
    stop() {
      clearTimeout(timeout);
    }
  };
}

// timedBody passes a response body on, timing each read from the backend with timer. Time the
// reader of the returned stream takes between reads doesn't count.
function timedBody(body, timer) {
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      timer.start();
      let piece;
      try {
        piece = await reader.read();
      } finally {
        timer.stop();
      }
      if (piece.done) controller.close();
      else controller.enqueue(piece.value);
    },
    cancel(reason) {
      timer.stop();
      return reader.cancel(reason);
    }
  });
}

function optionEnableHint(opts, key) {
  // allowVideos is AI Studio's studio-only option: Gemini Web has no video input.
  const nested = key === 'allowVideos' || opts?.nativeThinking;
  const payload = nested ? `{"studio":{"${key}":true}}` : `{"${key}":true}`;
  return `magpie plugin options magpie-gemini-web '${payload}'`;
}

export async function forward(input, init, getAuth, opts) {
  let req;
  try {
    req = new Request(input, init);
  } catch {
    return makeOpenAIError(400, 'Invalid request URL');
  }

  let auth;
  try {
    auth = await getAuth();
  } catch {
    return makeOpenAIError(401, 'Authentication loader failed');
  }

  if (!auth || auth.type !== 'api') {
    return makeOpenAIError(401, 'Unauthorized: backend API key required');
  }

  let c;
  try {
    c = credentials(auth, opts);
  } catch (err) {
    return makeOpenAIError(401, 'Unauthorized: ' + err.message);
  }

  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return makeOpenAIError(400, 'Invalid request URL');
  }

  // AI Studio's image models are asked on Gemini's own API (opts.imageModel, see imageModelOf)
  const gemini = opts.imageModel ? geminiTarget(reqUrl, c.baseURL) : null;
  const geminiUrl = gemini?.url;

  if ((reqUrl.search || reqUrl.hash) && !geminiUrl) {
    return makeOpenAIError(400, 'Query parameters and fragments are not allowed');
  }

  const chatUrl = `${c.baseURL}/chat/completions`;
  const modelsUrl = `${c.baseURL}/models`;
  const incomingUrl = `${reqUrl.origin}${reqUrl.pathname}`;

  if (incomingUrl !== chatUrl && incomingUrl !== modelsUrl && !geminiUrl) {
    return makeOpenAIError(404, 'Endpoint not found');
  }

  if (incomingUrl === chatUrl && req.method !== 'POST') {
    return makeOpenAIError(400, 'Method not allowed: /chat/completions requires POST');
  }
  if (geminiUrl && req.method !== 'POST') {
    return makeOpenAIError(400, 'Method not allowed: generateContent requires POST');
  }
  if (incomingUrl === modelsUrl && req.method !== 'GET') {
    return makeOpenAIError(400, 'Method not allowed: /models requires GET');
  }

  const headers = new Headers();
  headers.set('Authorization', `Bearer ${c.key}`);
  const accept = req.headers.get('accept');
  headers.set('accept', accept || 'application/json');
  const contentType = req.headers.get('content-type');
  if (contentType) {
    headers.set('content-type', contentType);
  }
  // Caller-supplied X-AIStudio-Account is never copied: headers are rebuilt
  // from the plugin's own values. A managed single-account card sets the
  // account the service must use (see boundStudioAccount).
  if (typeof opts.studioAccount === 'string' && opts.studioAccount) {
    headers.set('X-AIStudio-Account', opts.studioAccount);
  }

  let rawBody = null;
  const askedModels = [];
  if (incomingUrl === chatUrl) {
    try {
      rawBody = await req.text();
    } catch {
      return makeOpenAIError(400, 'Failed to read request body');
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return makeOpenAIError(400, 'Invalid JSON body');
    }

    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return makeOpenAIError(400, 'Request body must be a JSON object');
    }

    const hasTools = (Array.isArray(body.tools) && body.tools.length > 0) ||
                     (Array.isArray(body.functions) && body.functions.length > 0);
    if (!opts.allowTools && hasTools) {
      return makeOpenAIError(400, `Tool calls are turned off for magpie-gemini-web. Turn them on with: ${optionEnableHint(opts, 'allowTools')}`);
    }

    if (body.messages !== undefined) {
      if (!Array.isArray(body.messages)) {
        return makeOpenAIError(400, 'messages must be an array');
      }
      for (const msg of body.messages) {
        if (!msg || typeof msg !== 'object') {
          return makeOpenAIError(400, 'Message entries must be objects');
        }
        if (Array.isArray(msg.content)) {
          for (const part of msg.content) {
            if (!part || typeof part !== 'object') {
              return makeOpenAIError(400, 'Message content parts must be objects');
            }
            if (part.type === 'text') {
              if (typeof part.text !== 'string') {
                return makeOpenAIError(400, 'Text content must contain a text string');
              }
            } else if (part.type === 'image_url') {
              if (!opts.allowImages) {
                return makeOpenAIError(400, `Image input is turned off for magpie-gemini-web. Turn it on with: ${optionEnableHint(opts, 'allowImages')}`);
              }
              if (!part.image_url || typeof part.image_url.url !== 'string' || !part.image_url.url.trim()) {
                return makeOpenAIError(400, 'Image content must contain an image_url URL');
              }
            } else if (part.type === 'video_url') {
              if (opts.allowVideos === undefined) {
                return makeOpenAIError(400, 'Unsupported content type; only text and image_url are supported');
              }
              if (!opts.allowVideos) {
                return makeOpenAIError(400, `Video input is turned off for magpie-gemini-web. Turn it on with: ${optionEnableHint(opts, 'allowVideos')}`);
              }
              if (!part.video_url || typeof part.video_url.url !== 'string' || !part.video_url.url.trim()) {
                return makeOpenAIError(400, 'Video content must contain a video_url URL');
              }
            } else {
              const supported = opts.allowVideos === true ? 'text, image_url and video_url' : 'text and image_url';
              return makeOpenAIError(400, `Unsupported content type; only ${supported} are supported`);
            }
          }
        } else if (msg.content !== null && msg.content !== undefined && typeof msg.content !== 'string') {
          return makeOpenAIError(400, 'Message content must be string or array of parts');
        }
      }
    }

    const imagesTrimmed = opts?.maxImages === 'auto' && fitGeminiWebImages(body);

    // Magpie's rest key is the model it asked for, which may be the base ID
    // before a thinking twin rewrite. Keep both IDs so the 429 names Magpie's.
    if (typeof body.model === 'string' && body.model) askedModels.push(body.model);
    const twin = opts.nativeThinking ? null : await thinkingTwin(body, c, opts, req.signal);
    if (twin) {
      body.model = twin;
      if (twin !== askedModels[0]) askedModels.push(twin);
      rawBody = JSON.stringify(body);
    } else if (imagesTrimmed) {
      rawBody = JSON.stringify(body);
    }
  } else if (geminiUrl) {
    try {
      rawBody = await req.text();
    } catch {
      return makeOpenAIError(400, 'Failed to read request body');
    }

    let body;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return makeOpenAIError(400, 'Invalid JSON body');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return makeOpenAIError(400, 'Request body must be a JSON object');
    }

    if (!opts.allowTools && Array.isArray(body.tools) && body.tools.length > 0) {
      return makeOpenAIError(400, `Tool calls are turned off for magpie-gemini-web. Turn them on with: ${optionEnableHint(opts, 'allowTools')}`);
    }

    // A text model is asked on chat completions, where allowImages holds. One the service's list
    // can't tell of goes no further: an unreachable service is answered as one, for a managed one
    // to be started again (forwardManagedStudio).
    let aspects;
    try {
      aspects = await opts.imageModel(c, gemini.model);
    } catch (err) {
      if (err?.unreachable) {
        return makeOpenAIError(502, 'Bad gateway: failed to reach backend service', { [UNREACHABLE_HEADER]: 'unreachable' });
      }
      if (err?.signIn === 'expired') {
        return makeOpenAIError(401, 'Unauthorized: AI Studio refused the key');
      }
      return makeOpenAIError(503, `Can't tell whether ${gemini.model} is one of AI Studio's image models: ${err?.message || err}`);
    }
    if (!aspects) {
      return makeOpenAIError(400, `${gemini.model} isn't one of AI Studio's image models: generateContent here is for those alone, and a text model is asked on /chat/completions`);
    }
    if (aspectRatio(body, aspects)) {
      rawBody = JSON.stringify(body);
    }
  }

  // requestTimeoutMs bounds each wait on the backend, for the response headers and then for each
  // piece of the body, so a long streamed reply that keeps coming is never cut off.
  const timer = waitTimer(opts.requestTimeoutMs);
  const signal = AbortSignal.any([req.signal, timer.signal]);

  let upstreamRes;
  timer.start();
  try {
    // Bun's fetch drops a connection idle for 300 s; the timer sets the deadline instead.
    upstreamRes = await fetch(geminiUrl || incomingUrl, {
      method: req.method,
      headers,
      body: rawBody,
      signal,
      redirect: 'error',
      timeout: false
    });
  } catch (err) {
    if (req.signal.aborted) {
      throw req.signal.reason || new DOMException('The operation was aborted.', 'AbortError');
    }
    if (timer.signal.aborted || err?.name === 'TimeoutError') {
      return makeOpenAIError(504, 'Gateway timeout: backend request timed out');
    }
    if (err?.name === 'AbortError') {
      throw err;
    }
    return makeOpenAIError(502, 'Bad gateway: failed to reach backend service', { [UNREACHABLE_HEADER]: 'unreachable' });
  } finally {
    timer.stop();
  }

  const respHeaders = new Headers(upstreamRes.headers);
  respHeaders.delete('content-encoding');
  respHeaders.delete('content-length');
  if (upstreamRes.status === 401) {
    respHeaders.set('X-Magpie-Sign-In', 'expired');
  }

  // Gemini's citation markers come out of a chat reply, streamed or whole (see cite.mjs).
  // On a Gemini Web chat stream, stripping and dropLateReasoning run in a single fused SSE pass
  // when stripping is on (releasing a held reasoning tail before the answer text, then dropping
  // any reasoning after the answer). When stripping is off, dropLateReasoning runs alone.
  // AI Studio sets nativeThinking and keeps its reasoning stream, including Deep Research.
  let respBody = upstreamRes.body && timedBody(upstreamRes.body, timer);
  if (geminiUrl && (upstreamRes.status === 400 || upstreamRes.status === 403) && respBody) {
    const text = await new Response(respBody).text();
    if (keyRefused(upstreamRes.status, text)) {
      return makeOpenAIError(401, 'Unauthorized: AI Studio refused the key');
    }
    respBody = text;
  }
  const type = (upstreamRes.headers.get('content-type') || '').toLowerCase();
  const chatBody = incomingUrl === chatUrl && upstreamRes.ok && respBody;
  if (chatBody && type.includes('text/event-stream')) {
    if (opts.stripCitations) {
      respBody = citeStream(respBody, {
        releaseReasoningBeforeContent: !opts.nativeThinking,
        dropLateReasoning: !opts.nativeThinking
      });
    } else if (!opts.nativeThinking) {
      respBody = dropLateReasoning(respBody);
    }
  } else if (opts.stripCitations && chatBody && type.includes('json')) {
    respBody = citeJSON(await new Response(respBody).text());
  } else if (incomingUrl === chatUrl && upstreamRes.status === 429 && respBody) {
    // writeModelDowngraded answers JSON 429 before any SSE starts.
    const text = await new Response(respBody).text();
    respBody = rewriteModelDowngradedText(text, askedModels) ?? text;
  }

  return new Response(respBody, {
    status: upstreamRes.status,
    statusText: upstreamRes.statusText,
    headers: respHeaders
  });
}
