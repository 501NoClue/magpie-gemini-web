'use strict';

process.title = 'magpie-gemini-web-cleanup';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MIN_POLL_MS = 50;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_CONFIRM_DELAY_MS = 1500;
const MIN_AUTO_CONFIRM_MS = 150;
// Keep in sync with CLAIM_STALE_MS in lib/cleanup.mjs.
const LOCK_STALE_MS = 10000;
const TOUCH_INTERVAL_MS = 10 * 60 * 1000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function clampPollMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_POLL_MS;
  return Math.max(MIN_POLL_MS, Math.floor(num));
}

function resolveConfirmDelayMs(value, safePollMs) {
  if (value !== undefined && value !== null && value !== '') {
    const num = Number(value);
    if (Number.isFinite(num)) return Math.max(0, Math.floor(num));
  }
  return Math.min(DEFAULT_CONFIRM_DELAY_MS, Math.max(safePollMs * 2, MIN_AUTO_CONFIRM_MS));
}

function normalizeLeaseUntil(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
}

function parsePidRecord(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      const pid = Number(obj?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return {
        pid,
        started: typeof obj.started === 'string' && obj.started ? obj.started : null,
        token: typeof obj.token === 'string' && obj.token ? obj.token : null,
        mode: typeof obj.mode === 'string' && obj.mode ? obj.mode : null,
        leaseUntil: normalizeLeaseUntil(obj.leaseUntil)
      };
    } catch {
      return null;
    }
  }
  const lines = text.split(/\r?\n/);
  const pid = Number((lines[0] || '').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return {
    pid,
    started: (lines[1] || '').trim() || null,
    token: (lines[2] || '').trim() || null,
    mode: null,
    leaseUntil: null
  };
}

function readWatcherRecord(filePath) {
  if (!filePath) return null;
  try {
    return parsePidRecord(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function unlinkIfUnchanged(filePath, expectedRaw) {
  try {
    if (fs.readFileSync(filePath, 'utf8') === expectedRaw) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {}
}

function unlinkStaleCorruptIfUnchanged(filePath, expectedRaw, expectedMtimeMs, staleMs = LOCK_STALE_MS) {
  try {
    const latestStat = fs.statSync(filePath);
    if (latestStat.mtimeMs !== expectedMtimeMs) return;
    if (Date.now() - latestStat.mtimeMs <= staleMs) return;
    if (fs.readFileSync(filePath, 'utf8') === expectedRaw) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {}
}

function removePidFile(pidFile, token) {
  if (!pidFile) return;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8');
    const record = parsePidRecord(raw);
    if (!record || record.pid !== process.pid) return;
    if (token && record.token && record.token !== token) return;
    unlinkIfUnchanged(pidFile, raw);
  } catch {}
}

async function isVerifiedWatcherRecordAsync(record, deps) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0 || record.pid === process.pid) {
    return false;
  }
  if (!deps.processAlive(record.pid)) return false;

  if (record.started) {
    try {
      const currentStarted = await deps.processStartedAsync(record.pid, process.platform);
      if (currentStarted) {
        return currentStarted === record.started;
      }
    } catch {}
  }

  let cmdMatch = null;
  try {
    cmdMatch = await deps.isCleanupWatcherCommandAsync(record.pid, process.platform);
  } catch {}
  if (cmdMatch === false) return false;
  if (cmdMatch === null) return deps.processAlive(record.pid);
  return true;
}

function patchLockStarted(lockPath, lockToken, started, writeFileAtomicFn) {
  if (!started || !lockPath || !lockToken) return;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const record = parsePidRecord(raw);
    if (!record || record.pid !== process.pid || record.token !== lockToken) return;
    const updated = JSON.stringify({
      pid: process.pid,
      started,
      token: lockToken,
      mode: 'watch',
      ts: Date.now()
    }) + '\n';
    writeFileAtomicFn(lockPath, updated, { mode: 0o600 });
  } catch {}
}

// acquireWorkerLock creates the authoritative worker-owned singleton lock (`${pidFile}.worker`).
// Unlike the host-managed pid file, this lock is owned exclusively by the active watch worker
// and prevents duplicate workers from accumulating even when the pid file was deleted.
async function acquireWorkerLock(pidFile, deps) {
  if (!pidFile) return { status: 'proceed', lock: null };
  const lockPath = `${pidFile}.worker`;
  const lockToken = crypto.randomBytes(12).toString('hex');
  const ownStarted = process.platform === 'win32'
    ? null
    : (deps.processStarted(process.pid, process.platform) || null);
  const payload = JSON.stringify({
    pid: process.pid,
    started: ownStarted,
    token: lockToken,
    mode: 'watch',
    ts: Date.now()
  }) + '\n';

  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {}

  let emptyRetries = 0;
  for (let attempt = 0; attempt < 8; attempt++) {
    let fd;
    let wrote = false;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload);
        wrote = true;
      } finally {
        fs.closeSync(fd);
        if (!wrote) {
          try { fs.rmSync(lockPath, { force: true }); } catch {}
        }
      }
      if (process.platform === 'win32') {
        deps.processStartedAsync(process.pid, 'win32')
          .then(started => patchLockStarted(lockPath, lockToken, started, deps.writeFileAtomic))
          .catch(() => {});
      }
      return { status: 'proceed', lock: { lockPath, token: lockToken } };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        return { status: 'proceed', lock: null };
      }
      let raw = '';
      let stat;
      try {
        stat = fs.statSync(lockPath);
        raw = fs.readFileSync(lockPath, 'utf8');
      } catch (readErr) {
        if (readErr.code === 'ENOENT') continue;
        return { status: 'duplicate', holder: null };
      }
      const holder = parsePidRecord(raw);
      if (!holder) {
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          unlinkStaleCorruptIfUnchanged(lockPath, raw, stat.mtimeMs, LOCK_STALE_MS);
          continue;
        }
        // Another worker may have just called open('wx') and not finished writeFileSync yet.
        if (emptyRetries < 2) {
          emptyRetries++;
          await sleep(25);
          continue;
        }
        return { status: 'duplicate', holder: null };
      }
      const liveHolder = holder.pid !== process.pid && await isVerifiedWatcherRecordAsync(holder, deps);
      if (!liveHolder) {
        unlinkIfUnchanged(lockPath, raw);
        continue;
      }
      return { status: 'duplicate', holder };
    }
  }
  return { status: 'duplicate', holder: readWatcherRecord(lockPath) };
}

function releaseWorkerLock(lock) {
  if (!lock?.lockPath || !lock.token) return;
  try {
    const raw = fs.readFileSync(lock.lockPath, 'utf8');
    const record = parsePidRecord(raw);
    if (!record || record.pid !== process.pid || record.token !== lock.token) return;
    unlinkIfUnchanged(lock.lockPath, raw);
  } catch {}
}

// restorePidOwner points the pid file back at the live predecessor holding the worker lock
// (re-verifying lock ownership after any async lookup and preserving the newest leaseUntil)
// so future hosts reuse the predecessor directly.
async function restorePidOwner(pidFile, holder, deps) {
  if (!pidFile || !holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return;
  const lockPath = `${pidFile}.worker`;
  const current = readWatcherRecord(pidFile);
  if (current?.pid === holder.pid && current.mode !== 'immediate') return;
  let started = holder.started || null;
  if (!started) {
    try {
      started = await deps.processStartedAsync(holder.pid, process.platform) || null;
    } catch {}
  }

  // Re-verify after async lookup so we never clobber a newer replacement worker,
  // an active immediate worker, or a fresher host leaseUntil.
  const lockNow = readWatcherRecord(lockPath);
  if (!lockNow || lockNow.pid !== holder.pid || !deps.processAlive(holder.pid)) return;
  const latest = readWatcherRecord(pidFile);
  if (latest?.pid === holder.pid && latest.mode !== 'immediate') return;
  if (latest?.mode === 'immediate' && deps.processAlive(latest.pid)) return;

  const mergedLeaseUntil = Math.max(current?.leaseUntil || 0, latest?.leaseUntil || 0) || null;
  const body = {
    pid: holder.pid,
    started: lockNow.started || started,
    token: null,
    mode: 'watch'
  };
  if (mergedLeaseUntil) body.leaseUntil = mergedLeaseUntil;
  try {
    deps.writeFileAtomic(pidFile, JSON.stringify(body) + '\n', { mode: 0o600 });
  } catch {}
}

function touchOwnedFiles(pidFile, token, workerLock) {
  const now = new Date();
  if (workerLock?.lockPath && workerLock.token) {
    const lockRec = readWatcherRecord(workerLock.lockPath);
    if (lockRec && lockRec.pid === process.pid && lockRec.token === workerLock.token) {
      try { fs.utimesSync(workerLock.lockPath, now, now); } catch {}
    }
  }
  if (pidFile) {
    const pidRec = readWatcherRecord(pidFile);
    if (pidRec && pidRec.pid === process.pid && (!token || !pidRec.token || pidRec.token === token)) {
      try { fs.utimesSync(pidFile, now, now); } catch {}
    }
  }
}

(async () => {
  let pidFile = process.env.MAGPIE_CLEANUP_PID_FILE || '';
  let token = '';
  let workerLock = null;
  try {
    let cfg;
    try {
      cfg = JSON.parse(process.env.MAGPIE_CLEANUP_CFG || '{}');
    } catch {
      return;
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return;

    const {
      magpieDir,
      pluginRoot,
      studioDir,
      webDir,
      mode = 'watch',
      pollMs = DEFAULT_POLL_MS,
      confirmDelayMs,
      maxWatchMs
    } = cfg;
    if (typeof cfg.pidFile === 'string' && cfg.pidFile) pidFile = cfg.pidFile;
    if (typeof cfg.token === 'string' && cfg.token) token = cfg.token;

    const safePollMs = clampPollMs(pollMs);
    const safeConfirmDelayMs = resolveConfirmDelayMs(confirmDelayMs, safePollMs);

    // Load the cleanup module and helpers into memory immediately on startup before sleeping
    // or polling so the worker stays resident even if `bun remove` deletes node_modules.
    const [cleanupMod, procMod, inspectMod, fsUtilsMod] = await Promise.all([
      import('./cleanup.mjs'),
      import('./proc.mjs'),
      import('./shared/proc-inspect.mjs'),
      import('./shared/fs-utils.mjs')
    ]);
    const {
      isPluginInMagpie,
      hasDownloadedAssets,
      cleanDownloadedAssets,
      isCleanupWatcherCommandAsync,
      resolveMaxWatchMs
    } = cleanupMod;
    const deps = {
      processAlive: procMod.processAlive,
      processStarted: inspectMod.processStarted,
      processStartedAsync: inspectMod.processStartedAsync,
      isCleanupWatcherCommandAsync,
      writeFileAtomic: fsUtilsMod.writeFileAtomic
    };

    if (mode === 'immediate') {
      if (magpieDir) {
        if (safeConfirmDelayMs > 0) {
          await sleep(safeConfirmDelayMs);
        }
        if (isPluginInMagpie(magpieDir, { pluginRoot }) !== false) {
          return;
        }
      }
      await cleanDownloadedAssets({ studioDir, webDir, magpieDir, pluginRoot });
      return;
    }

    // Single instance at startup (only when pidFile is configured):
    // 1. Respect a legacy pre-lock watch worker recorded in pidFile (legacy hosts never wrote
    //    leaseUntil). Lock-capable workers (leaseUntil !== null) settle atomically on the
    //    .worker lock below so two racing boots can never mutually exit.
    if (pidFile) {
      const pidOwner = readWatcherRecord(pidFile);
      if (
        pidOwner &&
        pidOwner.pid !== process.pid &&
        pidOwner.mode !== 'immediate' &&
        pidOwner.leaseUntil === null &&
        await isVerifiedWatcherRecordAsync(pidOwner, deps)
      ) {
        return;
      }

      // 2. Acquire the authoritative worker lock. Concurrent watch workers race atomically
      //    here rather than inspecting the host's .claim file, guaranteeing exactly one winner.
      const lockResult = await acquireWorkerLock(pidFile, deps);
      if (lockResult.status === 'duplicate') {
        await restorePidOwner(pidFile, lockResult.holder, deps);
        return;
      }
      workerLock = lockResult.lock;
    }

    const safeMaxWatchMs = resolveMaxWatchMs(maxWatchMs ?? process.env.MAGPIE_CLEANUP_MAX_WATCH_MS);
    let watchDeadline = Date.now() + safeMaxWatchMs;
    let appliedLeaseUntil = 0;
    let lastTouchAt = Date.now();

    for (;;) {
      // Authoritative takeover check: self-retire ONLY when another live verified watcher
      // owns the authoritative .worker lock (or pidFile when running unlocked). A temporary
      // pidFile overwrite by a racing host cannot cause mutual exit while we hold .worker.
      if (workerLock) {
        const lockHolder = readWatcherRecord(workerLock.lockPath);
        if (
          lockHolder &&
          lockHolder.pid !== process.pid &&
          await isVerifiedWatcherRecordAsync(lockHolder, deps)
        ) {
          return;
        }
      } else if (pidFile) {
        const owner = readWatcherRecord(pidFile);
        if (
          owner &&
          owner.pid !== process.pid &&
          owner.mode !== 'immediate' &&
          await isVerifiedWatcherRecordAsync(owner, deps)
        ) {
          return;
        }
      }

      const state = isPluginInMagpie(magpieDir, { pluginRoot });
      if (state === false) {
        // Require a second consecutive false reading after the grace delay so transient
        // plugins.json rewrites during a plugin update never wipe downloaded assets.
        if (safeConfirmDelayMs > 0) {
          await sleep(safeConfirmDelayMs);
        }
        if (isPluginInMagpie(magpieDir, { pluginRoot }) === false) {
          const cleaned = await cleanDownloadedAssets({ studioDir, webDir, magpieDir, pluginRoot });
          if (cleaned?.studio?.skipped === 'other_host' || cleaned?.studio?.skipped === 'hosts_unreadable') return;
          if (!hasDownloadedAssets({ studioDir, webDir })) return;
        }
      }
      if (!hasDownloadedAssets({ studioDir, webDir })) {
        return;
      }

      const now = Date.now();
      if (now - lastTouchAt >= TOUCH_INTERVAL_MS) {
        touchOwnedFiles(pidFile, token, workerLock);
        lastTouchAt = now;
      }

      // Bounded idle lifetime: extend the deadline if an active host wrote a newer leaseUntil
      // into pidFile (bounded to safeMaxWatchMs per renewal so corrupt timestamps cannot
      // disable the cap); otherwise exit cleanly once expired.
      if (now >= watchDeadline) {
        if (pidFile) {
          const rec = readWatcherRecord(pidFile);
          if (
            rec &&
            rec.pid === process.pid &&
            rec.mode !== 'immediate' &&
            rec.leaseUntil &&
            rec.leaseUntil > appliedLeaseUntil
          ) {
            appliedLeaseUntil = rec.leaseUntil;
            watchDeadline = Math.max(watchDeadline, Math.min(rec.leaseUntil, now + safeMaxWatchMs));
          }
        }
        if (now >= watchDeadline) {
          return;
        }
      }

      await sleep(Math.min(safePollMs, Math.max(1, watchDeadline - now)));
    }
  } catch {
    // Best-effort background cleanup
  } finally {
    removePidFile(pidFile, token);
    releaseWorkerLock(workerLock);
  }
})();
