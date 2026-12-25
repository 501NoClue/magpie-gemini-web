import { credentials, forward, makeOpenAIError, UNREACHABLE_HEADER } from './backend.mjs';
import { ensureBackend, localBackend, localSetup } from './native.mjs';
import { backendVersionMismatch } from './native-lifecycle.mjs';
import { isPluginRemovedInActiveMagpie } from './cleanup.mjs';
import {
  recoverCooledProxies,
  noteProxyPoolHealthy,
  classifyProxyFailure,
  explainProxyFailure
} from './setup.mjs';
import { t } from './i18n.mjs';

// managedBackend is the local backend this plugin set up, when baseURL points at it.
// When key is given, localSetup() already covers both installed and cleaned states in a single read.
export function managedBackend(baseURL, key) {
  if (isPluginRemovedInActiveMagpie()) return null;
  const local = key ? localSetup() : localBackend();
  return local && local.baseURL === baseURL && (!key || local.apiKey === key) ? local : null;
}

function requestURL(input) {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  if (input && typeof input.url === 'string') return input.url;
  return '';
}

function isChatCompletion(input) {
  try {
    return new URL(requestURL(input)).pathname.endsWith('/chat/completions');
  } catch {
    return false;
  }
}

function cancelBody(resOrReq) {
  try {
    resOrReq?.body?.cancel?.().catch(() => {});
  } catch {}
}

async function upstreamErrorMessage(res) {
  if (!res || res.status !== 502) return '';
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (type && !type.includes('json')) return '';
  let text;
  try {
    text = await res.clone().text();
  } catch {
    return '';
  }
  try {
    const message = JSON.parse(text)?.error?.message;
    return typeof message === 'string' ? message : '';
  } catch {
    return '';
  }
}

async function managedLocal(getAuth, opts) {
  try {
    const c = credentials(await getAuth(), opts);
    return managedBackend(c.baseURL, c.key);
  } catch {
    return null;
  }
}

function versionMismatchNote(mismatch) {
  return t(
    `Note: the running local Gemini Web backend (${mismatch.running}) is older than the version shipped by this plugin (${mismatch.expected}). Restart Magpie or stop and upgrade the local backend.`,
    `提示：当前运行的本地 Gemini Web 后端（${mismatch.running}）低于插件自带版本（${mismatch.expected}），请重启 Magpie 或停止并升级本地后端。`
  );
}

async function releaseCooledProxies(res, retryInput, init, getAuth, opts, onRetryConsumed) {
  if (!isChatCompletion(retryInput)) return res;
  let origin = '';
  try {
    origin = new URL(requestURL(retryInput)).origin;
  } catch {
    return res;
  }
  if (res.ok) {
    noteProxyPoolHealthy(origin);
    return res;
  }

  const message = await upstreamErrorMessage(res);
  const kind = classifyProxyFailure(message);
  if (!kind) {
    // On non-proxy 502s from a managed backend, surface a hint if the running daemon is stale (#98).
    if (res.status === 502 && message && res.headers.get(UNREACHABLE_HEADER) !== 'unreachable') {
      const local = await managedLocal(getAuth, opts);
      if (local) {
        const mismatch = await backendVersionMismatch(local).catch(() => null);
        if (mismatch) {
          cancelBody(res);
          return makeOpenAIError(502, `${message}\n\n${versionMismatchNote(mismatch)}`);
        }
      }
    }
    return res;
  }

  let recovery = {};
  if (kind === 'unavailable') {
    const local = await managedLocal(getAuth, opts);
    if (local) {
      try {
        recovery = await recoverCooledProxies(local);
      } catch (err) {
        recovery = { action: 'error', message: String(err?.message || err).slice(0, 300), origin: local.origin };
      }
      if (recovery.action === 'reset') {
        cancelBody(res);
        onRetryConsumed();
        const retried = await forward(retryInput, init, getAuth, opts);
        if (retried.ok) {
          noteProxyPoolHealthy(origin);
          return retried;
        }
        const retryMessage = await upstreamErrorMessage(retried);
        const retryKind = classifyProxyFailure(retryMessage);
        if (!retryKind) return retried;
        cancelBody(retried);
        const retryRecovery = retryKind === 'dial'
          ? { action: 'retried', origin: local.origin }
          : { action: 'held', origin: local.origin, backoffMs: recovery.backoffMs };
        return makeOpenAIError(502, explainProxyFailure(retryKind, retryMessage, retryRecovery));
      }
    }
  }
  cancelBody(res);
  return makeOpenAIError(502, explainProxyFailure(kind, message, recovery));
}

// forwardManaged is forward(), but when the backend this plugin manages can't be reached it
// starts the backend and tries once more. A chat the managed backend rejects because every
// proxy is in circuit-breaker cooldown is lifted once and retried (#88); a dead or disabled
// pool is explained instead of being reset on every request. Unused cloned Request bodies are
// canceled promptly so multi-MB payloads are not retained in memory.
export async function forwardManaged(input, init, getAuth, opts) {
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const canClone = input instanceof Request;
  let spare = canClone ? input.clone() : input;
  let retryInput = spare;
  let retryConsumed = false;

  try {
    let res = await forward(input, init, getAuth, opts);
    if (res.headers.get(UNREACHABLE_HEADER) === 'unreachable' && !callerSignal?.aborted) {
      let c;
      try {
        c = credentials(await getAuth(), opts);
      } catch {
        return res;
      }
      if (!managedBackend(c.baseURL, c.key)) return res;
      try {
        await ensureBackend({ proxy: opts.proxy });
      } catch {
        return res;
      }
      if (callerSignal?.aborted) return res;
      cancelBody(res);
      retryInput = canClone ? spare.clone() : spare;
      const firstRetry = spare;
      spare = null;
      res = await forward(firstRetry, init, getAuth, opts);
    }
    return await releaseCooledProxies(res, retryInput, init, getAuth, opts, () => {
      retryConsumed = true;
    });
  } finally {
    if (canClone && !retryConsumed) {
      if (retryInput && retryInput !== input) cancelBody(retryInput);
      if (spare && spare !== input && spare !== retryInput) cancelBody(spare);
    }
  }
}
