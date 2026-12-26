import { normalizeBaseURL } from '../backend.mjs';
import { validateProxy, validateAccountOrder, validateModelAccounts } from './config.mjs';

export const STUDIO_ID = 'ai-studio';
export const STUDIO_BASE = 'http://127.0.0.1:2048/v1';

const KNOWN_STUDIO_NESTED = new Set([
  'baseURL',
  'allowTools',
  'allowImages',
  'allowVideos',
  'imageModels',
  'contextLimit',
  'outputLimit',
  'requestTimeoutMs',
  'modelTimeoutMs',
  'proxy',
  'accountOrder',
  'modelAccounts',
  'stripCitations',
  'allowInsecureBaseURL'
]);

export function studioSettings(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Plugin options must be an object');
  }

  let allowTools = true;
  if (options.allowTools !== undefined) {
    if (typeof options.allowTools !== 'boolean') {
      throw new Error('Invalid option allowTools: must be a boolean');
    }
    allowTools = options.allowTools;
  }

  // On unless turned off: AI Studio's chat models read a chat's images (seen on AIStudio2API
  // 0.2.17). Gemini Web keeps it off by default (settings), as gemini-3.6-flash there never
  // answered a chat with an image, each of two times.
  let allowImages = true;
  if (options.allowImages !== undefined) {
    if (typeof options.allowImages !== 'boolean') {
      throw new Error('Invalid option allowImages: must be a boolean');
    }
    allowImages = options.allowImages;
  }

  // On by default: AI Studio's multimodal chat models (media_resolution) take video in a chat.
  let allowVideos = true;

  let requestTimeoutMs = 30 * 60 * 1000;
  if (options.requestTimeoutMs !== undefined) {
    if (!Number.isInteger(options.requestTimeoutMs) || options.requestTimeoutMs <= 0) {
      throw new Error('Invalid option requestTimeoutMs: must be a positive integer');
    }
    requestTimeoutMs = options.requestTimeoutMs;
  }

  let modelTimeoutMs = 10000;
  if (options.modelTimeoutMs !== undefined) {
    if (!Number.isInteger(options.modelTimeoutMs) || options.modelTimeoutMs <= 0) {
      throw new Error('Invalid option modelTimeoutMs: must be a positive integer');
    }
    modelTimeoutMs = options.modelTimeoutMs;
  }

  // Shared with the Web plugin: plain HTTP to a non-local host is off unless explicitly allowed.
  let allowInsecureBaseURL = false;
  if (options.allowInsecureBaseURL !== undefined) {
    if (typeof options.allowInsecureBaseURL !== 'boolean') {
      throw new Error('Invalid option allowInsecureBaseURL: must be a boolean');
    }
    allowInsecureBaseURL = options.allowInsecureBaseURL;
  }

  let imageModels = true;
  let baseURL = STUDIO_BASE;
  let proxy;
  let accountOrder;
  let modelAccounts;
  let explicitContextLimit = null;
  let explicitOutputLimit = null;

  if (options.studio !== undefined) {
    if (!options.studio || typeof options.studio !== 'object' || Array.isArray(options.studio)) {
      throw new Error('Invalid option studio: must be an object');
    }
    for (const key of Object.keys(options.studio)) {
      if (!KNOWN_STUDIO_NESTED.has(key)) {
        throw new Error(`Unknown studio option: ${key}`);
      }
    }

    const s = options.studio;
    if (s.stripCitations !== undefined && s.stripCitations !== false) {
      throw new Error('Invalid option stripCitations: AI Studio citations cannot be stripped (must be false)');
    }

    if (s.allowInsecureBaseURL !== undefined) {
      if (typeof s.allowInsecureBaseURL !== 'boolean') {
        throw new Error('Invalid option studio.allowInsecureBaseURL: must be a boolean');
      }
      allowInsecureBaseURL = s.allowInsecureBaseURL;
    }
    if (s.baseURL !== undefined) {
      baseURL = normalizeBaseURL(s.baseURL, { allowInsecureBaseURL });
    }
    if (s.proxy !== undefined) {
      proxy = validateProxy(s.proxy);
    }
    if (s.accountOrder !== undefined) {
      accountOrder = validateAccountOrder(s.accountOrder);
    }
    if (s.modelAccounts !== undefined) {
      modelAccounts = validateModelAccounts(s.modelAccounts);
    }
    if (s.allowTools !== undefined) {
      if (typeof s.allowTools !== 'boolean') {
        throw new Error('Invalid option studio.allowTools: must be a boolean');
      }
      allowTools = s.allowTools;
    }
    if (s.allowImages !== undefined) {
      if (typeof s.allowImages !== 'boolean') {
        throw new Error('Invalid option studio.allowImages: must be a boolean');
      }
      allowImages = s.allowImages;
    }
    if (s.allowVideos !== undefined) {
      if (typeof s.allowVideos !== 'boolean') {
        throw new Error('Invalid option studio.allowVideos: must be a boolean');
      }
      allowVideos = s.allowVideos;
    }
    if (s.imageModels !== undefined) {
      if (typeof s.imageModels !== 'boolean') {
        throw new Error('Invalid option studio.imageModels: must be a boolean');
      }
      imageModels = s.imageModels;
    }
    if (s.requestTimeoutMs !== undefined) {
      if (!Number.isInteger(s.requestTimeoutMs) || s.requestTimeoutMs <= 0) {
        throw new Error('Invalid option studio.requestTimeoutMs: must be a positive integer');
      }
      requestTimeoutMs = s.requestTimeoutMs;
    }
    if (s.modelTimeoutMs !== undefined) {
      if (!Number.isInteger(s.modelTimeoutMs) || s.modelTimeoutMs <= 0) {
        throw new Error('Invalid option studio.modelTimeoutMs: must be a positive integer');
      }
      modelTimeoutMs = s.modelTimeoutMs;
    }
    if (s.contextLimit !== undefined) {
      if (!Number.isInteger(s.contextLimit) || s.contextLimit <= 0) {
        throw new Error('Invalid option studio.contextLimit: must be a positive integer');
      }
      explicitContextLimit = s.contextLimit;
    }
    if (s.outputLimit !== undefined) {
      if (!Number.isInteger(s.outputLimit) || s.outputLimit <= 0) {
        throw new Error('Invalid option studio.outputLimit: must be a positive integer');
      }
      explicitOutputLimit = s.outputLimit;
    }
    if (explicitContextLimit !== null && explicitOutputLimit !== null && explicitOutputLimit > explicitContextLimit) {
      throw new Error('Invalid option studio.outputLimit: cannot exceed contextLimit');
    }
  }

  return {
    baseURL,
    allowInsecureBaseURL,
    allowTools,
    allowImages,
    allowVideos,
    imageModels,
    requestTimeoutMs,
    modelTimeoutMs,
    proxy,
    accountOrder,
    modelAccounts,
    stripCitations: false,
    nativeThinking: true,
    explicitContextLimit,
    explicitOutputLimit
  };
}
