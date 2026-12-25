import http from 'node:http';
import { SECURITY_HEADERS, isSameOriginMutation, sendJsonError } from './connect-http.mjs';

const BLOCKED_PROXY_PREFIXES = ['/v1', '/v1beta', '/upload', '/health', '/media'];
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding',
  'upgrade', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization'
]);
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function parseLoopbackPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\') || raw.includes('\0') || raw.includes('://')) return null;
  let parsed;
  try { parsed = new URL(raw, 'http://127.0.0.1'); }
  catch { return null; }
  if (parsed.username || parsed.password || parsed.host !== '127.0.0.1') return null;
  let decoded = parsed.pathname;
  for (let i = 0; i < 3; i++) {
    let next;
    try { next = decodeURIComponent(decoded); }
    catch { return null; }
    if (next === decoded) break;
    decoded = next;
  }
  if (!decoded.startsWith('/') || decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) return null;
  return { pathname: parsed.pathname, decoded, forward: parsed.pathname + parsed.search };
}

export function requestPath(raw) {
  return parseLoopbackPath(raw)?.pathname || null;
}

export function blockedProxyPath(pathname) {
  return BLOCKED_PROXY_PREFIXES.some(
    prefix => pathname === prefix || pathname.startsWith(`${prefix}/`) ||
      pathname.startsWith(`${prefix}%2f`) || pathname.startsWith(`${prefix}%2F`)
  );
}

export function proxyAllowed(method, parsed) {
  if (blockedProxyPath(parsed.pathname) || blockedProxyPath(parsed.decoded)) return false;
  if (parsed.pathname === '/api' || parsed.pathname.startsWith('/api/')) {
    return ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  }
  return method === 'GET' || method === 'HEAD';
}

export function headerList(value) {
  return (Array.isArray(value) ? value : [value])
    .filter(item => item != null)
    .map(item => String(item).replace(/[\r\n]/g, ''));
}

export function upstreamHeaders(req, target) {
  const forwarded = {};
  for (const [key, value] of Object.entries(req.headers)) {
    const lower = key.toLowerCase();
    if (
      HOP_HEADERS.has(lower) ||
      lower === 'host' ||
      lower === 'origin' ||
      lower === 'referer' ||
      lower === 'forwarded' ||
      lower === 'expect' ||
      lower.startsWith('x-forwarded-')
    ) continue;
    forwarded[lower] = value;
  }
  forwarded.host = target.host;
  forwarded.origin = target.origin;
  return forwarded;
}

export function forwardedHeaders(received, target, origin) {
  const copy = {};
  for (const [key, value] of Object.entries(received)) {
    const lower = key.toLowerCase();
    if (HOP_HEADERS.has(lower) || lower.startsWith('access-control-')) continue;
    copy[lower] = value;
  }
  if (copy.location) {
    let next;
    try { next = new URL(headerList(copy.location)[0], target.origin); }
    catch { return null; }
    if (next.origin !== target.origin || next.username || next.password) return null;
    copy.location = `${origin}${next.pathname}${next.search}${next.hash}`;
  }
  if (copy['set-cookie']) {
    copy['set-cookie'] = headerList(copy['set-cookie']).map(cookie => cookie.replace(/;\s*Domain=[^;]*/ig, ''));
  }
  return copy;
}

export function proxyRequest(req, res, { origin, target, trackUpstream, headers = SECURITY_HEADERS, adminDown, timeoutMs = 10000 }) {
  const parsed = parseLoopbackPath(req.url);
  if (!parsed || !target || !proxyAllowed(req.method, parsed)) return Promise.resolve(false);
  if (MUTATION_METHODS.has(req.method) && !isSameOriginMutation(req, origin)) {
    res.writeHead(403, headers).end();
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve(true);
    };
    const sendBody = req.method !== 'GET' && req.method !== 'HEAD';
    const headersToSend = upstreamHeaders(req, target);
    // A GET has no body. Leaving a copied length would make the managed service wait.
    if (!sendBody) delete headersToSend['content-length'];
    const upstream = http.request({
      hostname: '127.0.0.1', port: target.port, method: req.method, path: parsed.forward,
      headers: headersToSend
    }, response => {
      upstream.setTimeout(0);
      trackUpstream?.(response.socket);
      const forwarded = forwardedHeaders(response.headers, target, origin);
      if (!forwarded) {
        response.resume();
        sendJsonError(res, headers, 502, adminDown);
        done();
        return;
      }
      if (res.destroyed || res.writableEnded) {
        response.destroy();
        done();
        return;
      }
      res.writeHead(response.statusCode || 502, forwarded);
      const abortDownstream = () => { if (!res.destroyed) res.destroy(); };
      response.on('error', abortDownstream);
      response.on('aborted', abortDownstream);
      response.pipe(res);
      done();
    });
    upstream.on('socket', socket => trackUpstream?.(socket));
    // Headers must arrive promptly. A live event stream or file download is not cut off afterwards.
    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('error', () => {
      sendJsonError(res, headers, 502, adminDown);
      done();
    });
    // Bun may omit 'error' on destroy(); ensure pre-header abort/timeout always settles with 502.
    upstream.once('close', () => {
      if (!settled) {
        sendJsonError(res, headers, 502, adminDown);
        done();
      }
    });
    // Destroy upstream only when the browser leaves before the response ends.
    // Bun may emit client aborts on req/socket without firing res 'close'.
    const abortUpstream = () => { if (!res.writableEnded) upstream.destroy(new Error('client aborted')); };
    const onReqClose = () => { if (req.aborted || req.socket?.destroyed) abortUpstream(); };
    const cleanupAbort = () => {
      res.off('finish', cleanupAbort);
      res.off('close', onResClose);
      req.off('close', onReqClose);
      req.socket?.off('close', abortUpstream);
    };
    const onResClose = () => { abortUpstream(); cleanupAbort(); };
    res.once('finish', cleanupAbort);
    res.once('close', onResClose);
    req.on('close', onReqClose);
    req.socket?.once('close', abortUpstream);
    // Piping a request whose body already ended never signals the upstream, so the response hangs.
    if (!sendBody) upstream.end();
    else if (req.readableEnded) {
      const chunks = [];
      let chunk;
      while ((chunk = req.read()) !== null) chunks.push(chunk);
      upstream.end(chunks.length ? Buffer.concat(chunks) : undefined);
    } else {
      req.on('error', () => upstream.destroy(new Error('client request error')));
      req.pipe(upstream);
    }
  });
}

export function proxyUpgrade(req, socket, head, { origin, originHost, target, trackUpstream, timeoutMs = 10000 }) {
  const parsed = parseLoopbackPath(req.url);
  const match = parsed && /^\/api\/login-view\/([^/]+)$/.exec(parsed.pathname);
  let view = '';
  try { view = match ? decodeURIComponent(match[1]) : ''; }
  catch { view = ''; }
  if (
    !origin || !originHost || !target ||
    !/^[A-Za-z0-9._~-]{1,128}$/.test(view) ||
    req.headers.host !== originHost ||
    req.headers.origin !== origin ||
    !req.headers['sec-websocket-key']
  ) {
    socket.on('error', () => {});
    socket.destroy();
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let settled = false;
    let upSocketRef = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const headersToSend = upstreamHeaders(req, target);
    headersToSend.connection = 'Upgrade';
    headersToSend.upgrade = 'websocket';
    const upstream = http.request({
      hostname: '127.0.0.1', port: target.port, method: 'GET', path: parsed.forward, headers: headersToSend
    });
    const teardownUpstream = () => {
      if (upSocketRef && !upSocketRef.destroyed) upSocketRef.destroy();
      if (!upstream.destroyed) upstream.destroy(new Error('client closed'));
      finish();
    };
    const teardownClient = () => {
      if (!socket.destroyed) socket.destroy();
      finish();
    };
    // Attach client socket listeners immediately so disconnects or errors during
    // the upstream handshake abort upstream cleanly instead of leaking or crashing.
    socket.on('error', teardownUpstream);
    socket.on('close', teardownUpstream);
    if (socket.destroyed) {
      teardownUpstream();
      return;
    }
    upstream.on('socket', upSock => trackUpstream?.(upSock));
    upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('upstream timeout')));
    upstream.on('upgrade', (response, upSocket, upHead) => {
      upSocketRef = upSocket;
      upstream.setTimeout(0);
      trackUpstream?.(upSocket);
      // Attach upstream socket listeners immediately before writing any bytes.
      upSocket.on('error', teardownClient);
      upSocket.on('close', teardownClient);
      if (socket.destroyed || upSocket.destroyed) {
        if (!upSocket.destroyed) upSocket.destroy();
        if (!socket.destroyed) socket.destroy();
        finish();
        return;
      }
      const forwarded = forwardedHeaders(response.headers, target, origin);
      if (!forwarded) {
        upSocket.destroy();
        socket.destroy();
        finish();
        return;
      }
      let raw = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (const [key, value] of Object.entries(forwarded)) {
        for (const item of headerList(value)) raw += `${key}: ${item}\r\n`;
      }
      if (!Object.keys(forwarded).some(key => key.toLowerCase() === 'upgrade')) raw += 'Upgrade: websocket\r\n';
      if (!Object.keys(forwarded).some(key => key.toLowerCase() === 'connection')) raw += 'Connection: Upgrade\r\n';
      socket.write(`${raw}\r\n`);
      if (upHead?.length && !socket.destroyed) socket.write(upHead);
      if (head?.length && !upSocket.destroyed) upSocket.write(head);
      if (!socket.destroyed && !upSocket.destroyed) {
        upSocket.pipe(socket);
        socket.pipe(upSocket);
      }
      finish();
    });
    upstream.on('response', response => {
      response.resume();
      teardownClient();
    });
    upstream.on('error', teardownClient);
    // Bun may omit 'error' on destroy(); ensure pre-upgrade timeout/abort tears down client and settles.
    upstream.once('close', () => {
      if (!settled) teardownClient();
    });
    upstream.end();
  });
}
