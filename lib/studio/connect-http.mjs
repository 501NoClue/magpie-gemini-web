import { embedJson, escapeHtml } from '../i18n.mjs';

export const CONNECT_LINGER_MS = 2 * 60 * 1000;
export const TIMEOUT_ZH = 'Magpie 本轮连接等待已到 10 分钟。已导入的账号和下载的文件会保留；浏览器仍在准备时，请等下载完成再发起连接。也可按插件说明先运行 studio:prepare-browser。';
export const TIMEOUT_EN = 'Magpie stopped waiting after 10 minutes. Imported accounts and downloaded files are kept. If the browser is still being prepared, wait for the download to finish and then start the connection again. You can also run studio:prepare-browser first, as the plugin readme describes.';
export const OFFICIAL_TIMEOUT_ZH = 'Magpie 本轮连接等待已到 10 分钟。已打开的官方账号管理页仍可继续下载浏览器和登录，已导入的账号会保留。请等准备完成，再回到 Magpie 选「添加账号并连接（推荐）」并选择已有账号。';
export const OFFICIAL_TIMEOUT_EN = 'Magpie stopped waiting after 10 minutes. The official account admin page that is already open can keep downloading the browser and signing in, and imported accounts are kept. When preparation finishes, go back to Magpie, choose "Add an account and connect (recommended)", and select the existing account.';

export const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
});

export function cspHeader(nonce) {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`;
}

export function renderHtmlTemplate(template, nonce, copy) {
  let html = template;
  for (const [key, value] of Object.entries(copy)) {
    html = html.replaceAll(`@@${key}@@`, escapeHtml(value));
  }
  return html.replaceAll('__UI__', embedJson(copy)).replaceAll('NONCE', nonce);
}

export async function listenLoopbackServer(server, onListen) {
  let bound;
  await new Promise((resolve, reject) => {
    const onError = err => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      const { port } = server.address();
      const host = `127.0.0.1:${port}`;
      bound = { host, origin: `http://${host}`, port };
      onListen?.(bound);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });
  server.unref();
  return bound;
}

export function parseLoopbackOrigin(raw, { requirePort = false } = {}) {
  if (typeof raw !== 'string' || !raw) return null;
  let target;
  try { target = new URL(raw); }
  catch { return null; }
  if (
    target.protocol !== 'http:' ||
    target.hostname !== '127.0.0.1' ||
    (requirePort && !target.port) ||
    target.username ||
    target.password ||
    target.pathname !== '/' ||
    target.search ||
    target.hash
  ) return null;
  return target;
}

export function validateLoopbackOrigin(raw, errorMessage, options) {
  const target = parseLoopbackOrigin(raw, options);
  if (!target) throw new Error(errorMessage);
  return target;
}

export function isSameOriginMutation(req, origin) {
  if (!origin || req.headers.origin !== origin) return false;
  return !(req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin');
}

export function isEligibleConnectAccount(account) {
  return typeof account?.id === 'string' && !!account.id && account.enabled !== false &&
    !['auth_required', 'disabled'].includes(account.state);
}

export function sendJsonError(res, headers, status, message) {
  if (res.headersSent) {
    if (!res.writableEnded && !res.destroyed) res.destroy();
    return;
  }
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: message }));
}

export async function readJsonBody(req, maxBytes = 4096) {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (tooLarge) continue;
    total += buf.length;
    if (total > maxBytes) {
      tooLarge = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(buf);
  }
  if (tooLarge) return { ok: false, status: 413 };
  try {
    return { ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, status: 400 };
  }
}
