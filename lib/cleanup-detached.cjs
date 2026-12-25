'use strict';

process.title = 'magpie-gemini-web-cleanup';

const fs = require('node:fs');
const path = require('node:path');

const MIN_POLL_MS = 50;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_CONFIRM_DELAY_MS = 1500;
const MIN_AUTO_CONFIRM_MS = 150;
// Every host generation re-arms a watch worker, so an orphaned one (pid file deleted or
// mis-verified) must never outlive this cap; otherwise detached workers accumulate for as
// long as the plugin stays installed and its downloaded assets remain on disk.
const DEFAULT_MAX_WATCH_MS = 30 * 60 * 1000;
// Keep in sync with CLAIM_STALE_MS in lib/cleanup.mjs.
const CLAIM_STALE_MS = 10000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Assigned at startup from lib/proc.mjs / lib/shared/* so the worker's liveness checks
// match the host (zombie detection, PID-reuse fingerprints, atomic pid file writes).
let processAlive;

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

// clampMaxWatchMs honors cfg.maxWatchMs / MAGPIE_CLEANUP_MAX_WATCH_MS; invalid or
// non-positive values fall back to the default so a typo cannot disable the bound.
function clampMaxWatchMs(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_WATCH_MS;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_MAX_WATCH_MS;
  return Math.floor(num);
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
        mode: typeof obj.mode === 'string' && obj.mode ? obj.mode : null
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
    mode: null
  };
}

function readWatcherRecord(filePath) {
  try {
    return parsePidRecord(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function removePidFile(pidFile, token) {
  if (!pidFile) return;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8');
    const record = parsePidRecord(raw);
    if (!record || record.pid !== process.pid) return;
    if (token && record.token && record.token !== token) return;
    if (fs.readFileSync(pidFile, 'utf8') === raw) {
      fs.rmSync(pidFile, { force: true });
    }
  } catch {}
}

// isLiveWatcherPid treats a PID as another live cleanup watcher only when the process is
// alive and its command line does not positively identify a different program; when the
// command line cannot be inspected (null) assume it is a watcher so duplicates still exit.
function isLiveWatcherPid(pid, isWatcherCommandFn) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (!processAlive?.(pid)) return false;
  try {
    return isWatcherCommandFn(pid, process.platform) !== false;
  } catch {
    return true;
  }
}

// anotherLiveWatcherExists: single-instance guard evaluated at watch-worker startup so a
// worker still exits when a previous watch worker for the same pidFile is alive, even if
// the spawning host lost or mis-verified the pid file record.
function anotherLiveWatcherExists(pidFile, isWatcherCommandFn) {
  const record = readWatcherRecord(pidFile);
  if (
    record &&
    record.pid !== process.pid &&
    record.mode !== 'immediate' &&
    isLiveWatcherPid(record.pid, isWatcherCommandFn)
  ) {
    return true;
  }
  // A fresh spawn claim held by a live process other than this worker and its own
  // spawner means another host is mid-spawn for this pidFile and its worker will own
  // the watch. The claim holder is normally the spawner itself (process.ppid).
  try {
    const claimPath = `${pidFile}.claim`;
    const stat = fs.statSync(claimPath);
    if (Date.now() - stat.mtimeMs <= CLAIM_STALE_MS) {
      const holder = readWatcherRecord(claimPath);
      if (
        holder &&
        holder.pid !== process.pid &&
        holder.pid !== process.ppid &&
        processAlive(holder.pid)
      ) {
        return true;
      }
    }
  } catch {}
  return false;
}

// acquireWorkerLock: exclusive lock file next to the pid file, owned by the worker itself.
// Unlike the pid file (which the spawning host rewrites and may delete), this lock lets a
// duplicate worker still detect a live predecessor whose pid file record was lost.
// Returns { status: 'proceed', lock } where lock is null when no lock file could be
// created (watching proceeds unlocked), or { status: 'duplicate', holder } when another
// live watch worker holds the lock.
function acquireWorkerLock(pidFile, isWatcherCommandFn) {
  const lockPath = `${pidFile}.worker`;
  const payload = JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\n';
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {}
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return { status: 'proceed', lock: { lockPath, payload } };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        // Unwritable temp dir or unexpected FS error: watch without a lock file.
        return { status: 'proceed', lock: null };
      }
      let raw = '';
      let stale = false;
      try {
        const stat = fs.statSync(lockPath);
        raw = fs.readFileSync(lockPath, 'utf8');
        const holder = parsePidRecord(raw);
        if (!holder) {
          stale = Date.now() - stat.mtimeMs > CLAIM_STALE_MS;
        } else {
          stale = !isLiveWatcherPid(holder.pid, isWatcherCommandFn);
        }
      } catch (readErr) {
        if (readErr.code === 'ENOENT') continue;
        stale = false;
      }
      if (stale) {
        try {
          if (fs.readFileSync(lockPath, 'utf8') === raw) {
            fs.rmSync(lockPath, { force: true });
          }
        } catch {}
        continue;
      }
      return { status: 'duplicate', holder: parsePidRecord(raw) };
    }
  }
  return { status: 'duplicate', holder: readWatcherRecord(lockPath) };
}

function releaseWorkerLock(lock) {
  if (!lock?.lockPath || !lock.payload) return;
  try {
    if (fs.readFileSync(lock.lockPath, 'utf8') === lock.payload) {
      fs.rmSync(lock.lockPath, { force: true });
    }
  } catch {}
}

// restorePidOwner points the pid file back at the live predecessor that still holds the
// worker lock, so the next host generation reuses it instead of spawning yet another
// duplicate whose pid file record was lost.
function restorePidOwner(pidFile, holder, processStartedFn, writeFileAtomicFn) {
  if (!pidFile || !holder || !Number.isInteger(holder.pid) || holder.pid <= 0) return;
  const current = readWatcherRecord(pidFile);
  if (current?.pid === holder.pid) return;
  let started = null;
  try {
    started = processStartedFn(holder.pid, process.platform) || null;
  } catch {}
  try {
    writeFileAtomicFn(pidFile, JSON.stringify({
      pid: holder.pid,
      started,
      token: null,
      mode: 'watch'
    }) + '\n', { mode: 0o600 });
  } catch {}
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

    // Load the cleanup module into memory immediately on startup before sleeping or polling so
    // the worker still has all code resident even if `bun remove` deletes node_modules/magpie-gemini-web.
    const {
      isPluginInMagpie,
      hasDownloadedAssets,
      cleanDownloadedAssets,
      isCleanupWatcherCommand
    } = await import('./cleanup.mjs');
    processAlive = (await import('./proc.mjs')).processAlive;
    const { processStarted } = await import('./shared/proc-inspect.mjs');
    const { writeFileAtomic } = await import('./shared/fs-utils.mjs');

    if (mode === 'immediate') {
      if (magpieDir) {
        if (safeConfirmDelayMs > 0) {
          await sleep(safeConfirmDelayMs);
        }
        if (isPluginInMagpie(magpieDir, { pluginRoot }) !== false) {
          return;
        }
      }
      await cleanDownloadedAssets({ studioDir, webDir });
      return;
    }

    // Single instance: a watch worker whose predecessor is still alive must exit at
    // startup so duplicates cannot accumulate across host generations.
    if (anotherLiveWatcherExists(pidFile, isCleanupWatcherCommand)) return;

    const workerLockResult = acquireWorkerLock(pidFile, isCleanupWatcherCommand);
    if (workerLockResult.status === 'duplicate') {
      restorePidOwner(pidFile, workerLockResult.holder, processStarted, writeFileAtomic);
      return;
    }
    workerLock = workerLockResult.lock;

    const watchDeadline = Date.now() + clampMaxWatchMs(maxWatchMs ?? process.env.MAGPIE_CLEANUP_MAX_WATCH_MS);

    let foreignOwnerSeen = false;
    for (;;) {
      // Self-retire when a newer watch worker has durably taken over the pid file, so an
      // older orphan cannot keep watching alongside its replacement.
      const owner = readWatcherRecord(pidFile);
      const foreignOwner = !!owner &&
        owner.pid !== process.pid &&
        owner.mode !== 'immediate' &&
        isLiveWatcherPid(owner.pid, isCleanupWatcherCommand);
      if (foreignOwner) {
        // Require the foreign owner to persist across two polls: a replacement worker is
        // recorded by its host before it acquires the worker lock and exits on the lock,
        // so a single sighting must not retire the current watcher.
        if (foreignOwnerSeen) return;
        foreignOwnerSeen = true;
      } else {
        foreignOwnerSeen = false;
      }

      const state = isPluginInMagpie(magpieDir, { pluginRoot });
      if (state === false) {
        // Require a second consecutive false reading after the grace delay so transient
        // plugins.json rewrites during a plugin update never wipe downloaded assets.
        if (safeConfirmDelayMs > 0) {
          await sleep(safeConfirmDelayMs);
        }
        if (isPluginInMagpie(magpieDir, { pluginRoot }) === false) {
          await cleanDownloadedAssets({ studioDir, webDir });
          return;
        }
        await sleep(safePollMs);
        continue;
      }
      if (!hasDownloadedAssets({ studioDir, webDir })) {
        return;
      }
      // Bounded lifetime: an orphaned watch worker must not outlive the cap. Cleanup for
      // a confirmed removal above still runs first; the cap only ends idle watching.
      if (Date.now() >= watchDeadline) {
        return;
      }
      await sleep(Math.min(safePollMs, Math.max(1, watchDeadline - Date.now())));
    }
  } catch {
    // Best-effort background cleanup
  } finally {
    removePidFile(pidFile, token);
    releaseWorkerLock(workerLock);
  }
})();
