import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { processExists } from '../proc.mjs';
import { processStarted } from './proc-inspect.mjs';

const HASH_CHUNK_BYTES = 256 * 1024;
const PROXY_CRED_RE = /([a-z][a-z0-9+.-]{0,20}:\/\/)([^/\s?#'"`<>\\,\r\n]+)@/gi;

export function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function singleFlight(map, key, fn) {
  if (map.has(key)) return map.get(key);
  let promise;
  try {
    promise = Promise.resolve(fn());
  } catch (err) {
    return Promise.reject(err);
  }
  const tracked = promise.finally(() => {
    if (map.get(key) === tracked) map.delete(key);
  });
  map.set(key, tracked);
  return tracked;
}

export function computeFileHash(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, HASH_CHUNK_BYTES, null)) > 0) {
      hash.update(bytesRead === HASH_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function writeFileAtomic(filePath, content, options = {}) {
  const { mode, encoding } = options;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const writeOpts = {};
  if (mode !== undefined) writeOpts.mode = mode;
  if (encoding !== undefined) writeOpts.encoding = encoding;
  let renamed = false;
  try {
    fs.writeFileSync(tmpPath, content, writeOpts);
    if (mode !== undefined) {
      try { fs.chmodSync(tmpPath, mode); } catch {}
    }
    fs.renameSync(tmpPath, filePath);
    renamed = true;
    if (mode !== undefined) {
      try {
        fs.chmodSync(filePath, mode);
      } catch (err) {
        if (err?.code !== 'EPERM' && err?.code !== 'ENOSYS' && err?.code !== 'ENOTSUP') throw err;
      }
    }
  } finally {
    if (!renamed) {
      try { fs.rmSync(tmpPath, { force: true }); } catch {}
    }
  }
}

export function writePrivateJson(filePath, value, mode = 0o600) {
  writeFileAtomic(filePath, JSON.stringify(value, null, 2) + '\n', { mode });
}

export function readFileTailSync(filePath, maxBytes = 65536) {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return '';
    const length = Math.min(size, Math.floor(maxBytes));
    const start = size - length;
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const n = fs.readSync(fd, buf, totalRead, length - totalRead, start + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    let sliceStart = 0;
    if (start > 0) {
      // Skip orphaned UTF-8 continuation bytes when seeking mid-character.
      while (sliceStart < totalRead && sliceStart < 3 && (buf[sliceStart] & 0xc0) === 0x80) {
        sliceStart++;
      }
    }
    return buf.subarray(sliceStart, totalRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function rotateLog(logPath, maxBytes = 2 * 1024 * 1024) {
  try {
    if (fs.statSync(logPath).size > maxBytes) {
      fs.renameSync(logPath, `${logPath}.1`);
      return true;
    }
  } catch {}
  return false;
}

function entryExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function unlockDirectoriesRecursive(targetPath, platform = process.platform) {
  if (!targetPath) return;
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (!st.isDirectory()) {
    if (platform === 'win32' && (st.mode & 0o200) === 0) {
      try { fs.chmodSync(targetPath, (st.mode & 0o777) | 0o600); } catch {}
    }
    return;
  }
  if ((st.mode & 0o700) !== 0o700) {
    try { fs.chmodSync(targetPath, (st.mode & 0o777) | 0o700); } catch {}
  }
  let entries = [];
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const childPath = path.join(targetPath, entry.name);
    if (entry.isDirectory()) {
      unlockDirectoriesRecursive(childPath, platform);
    } else if (platform === 'win32') {
      try {
        const childStat = fs.lstatSync(childPath);
        if (!childStat.isSymbolicLink() && (childStat.mode & 0o200) === 0) {
          fs.chmodSync(childPath, (childStat.mode & 0o777) | 0o600);
        }
      } catch {}
    }
  }
}

export async function forceRemovePath(targetPath, platformOrOptions = process.platform) {
  if (!targetPath || !entryExists(targetPath)) return false;
  const opts = platformOrOptions && typeof platformOrOptions === 'object'
    ? platformOrOptions
    : { platform: platformOrOptions };
  const platform = opts.platform ?? process.platform;
  const maxAttempts = opts.maxAttempts ?? (platform === 'win32' ? 25 : 3);
  const retryDelayMs = opts.retryDelayMs ?? 100;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      unlockDirectoriesRecursive(targetPath, platform);
      fs.rmSync(targetPath, { recursive: true, force: true });
      if (!entryExists(targetPath)) return true;
    } catch {}
    if (attempt < maxAttempts) {
      await sleep(retryDelayMs);
    }
  }
  return !entryExists(targetPath);
}

export function redactProxyUrl(text) {
  const str = String(text ?? '');
  if (!str.includes('://') || !str.includes('@')) return str;
  return str.replace(PROXY_CRED_RE, '$1***@');
}

let cachedOwnStarted = null;
let cachedOwnStartedPlatform = null;

function ownProcessStarted(startedFn, platform, explicitStartedFn) {
  if (!explicitStartedFn && cachedOwnStarted && cachedOwnStartedPlatform === platform) {
    return cachedOwnStarted;
  }
  const started = startedFn(process.pid) || '';
  if (!explicitStartedFn && started) {
    cachedOwnStarted = started;
    cachedOwnStartedPlatform = platform;
  }
  return started;
}

function parseSetupLock(raw) {
  if (typeof raw !== 'string') return null;
  const lines = raw.split(/\r?\n/);
  const pidStr = (lines[0] ?? '').trim();
  if (!/^\d+$/.test(pidStr)) return null;
  const pid = Number(pidStr);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const tsStr = (lines[1] ?? '').trim();
  const timestamp = /^\d+$/.test(tsStr) ? Number(tsStr) : NaN;
  const token = (lines[2] ?? '').trim();
  const started = (lines[3] ?? '').trim();
  return { pid, timestamp, token, started };
}

function unlinkStaleIfUnchanged(lockPath, expectedRaw, expectedStat = null, staleMs = 30000) {
  try {
    if (expectedStat) {
      const latestStat = fs.statSync(lockPath);
      if (latestStat.mtimeMs !== expectedStat.mtimeMs || Date.now() - latestStat.mtimeMs <= staleMs) {
        return false;
      }
    }
    const latest = fs.readFileSync(lockPath, 'utf8');
    if (latest !== expectedRaw) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

export async function withSetupLock(lockPath, fn, options = {}) {
  const timeoutMs = options.timeoutMs ?? 600000;
  const staleMs = options.staleMs ?? 30000;
  const pollMs = options.pollMs ?? 250;
  const platform = options.platform ?? process.platform;
  const label = options.label ?? 'setup';
  const existsFn = options.processExists ?? processExists;
  const startedFn = options.processStarted ?? (pid => processStarted(pid, platform));

  const token = crypto.randomBytes(16).toString('hex');
  const ownStarted = ownProcessStarted(startedFn, platform, Boolean(options.processStarted));
  const deadline = Date.now() + timeoutMs;

  let immediateRetries = 0;
  for (;;) {
    let fd;
    let wrote = false;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n${token}\n${ownStarted}\n`);
      wrote = true;
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    } finally {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
        if (!wrote) {
          try { fs.unlinkSync(lockPath); } catch {}
        }
      }
    }

    let stat = null;
    let raw = null;
    try {
      stat = fs.statSync(lockPath);
      raw = fs.readFileSync(lockPath, 'utf8');
    } catch (readErr) {
      if (readErr.code === 'ENOENT' && ++immediateRetries <= 8) {
        continue;
      }
    }

    if (raw !== null) {
      const parsed = parseSetupLock(raw);
      if (parsed) {
        const alive = existsFn(parsed.pid);
        let reused = false;
        if (alive && parsed.started) {
          const currentStarted = startedFn(parsed.pid);
          if (currentStarted && currentStarted !== parsed.started) {
            reused = true;
          }
        }
        if ((!alive || reused) && unlinkStaleIfUnchanged(lockPath, raw) && ++immediateRetries <= 8) {
          continue;
        }
      } else if (stat && Date.now() - stat.mtimeMs > staleMs) {
        if (unlinkStaleIfUnchanged(lockPath, raw, stat, staleMs) && ++immediateRetries <= 8) {
          continue;
        }
      }
    }

    if (Date.now() >= deadline) {
      throw new Error(options.timeoutMessage || `Timed out waiting for another ${label} lock (${lockPath})`);
    }
    immediateRetries = 0;
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }

  const heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.min(30000, Math.floor(staleMs / 2)));
  const keepFresh = setInterval(() => {
    try {
      const current = fs.readFileSync(lockPath, 'utf8');
      if (parseSetupLock(current)?.token === token) {
        const now = new Date();
        fs.utimesSync(lockPath, now, now);
      }
    } catch {}
  }, heartbeatMs);
  keepFresh.unref?.();

  try {
    return await fn();
  } finally {
    clearInterval(keepFresh);
    try {
      const current = fs.readFileSync(lockPath, 'utf8');
      if (parseSetupLock(current)?.token === token) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {}
  }
}
