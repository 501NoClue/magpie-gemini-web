import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { validateProxyURL } from './setup.mjs';
import { processAlive } from './proc.mjs';
import {
  sleep,
  singleFlight,
  computeFileHash,
  writeFileAtomic,
  readFileTailSync,
  rotateLog,
  forceRemovePath,
  redactProxyUrl,
  withSetupLock
} from './shared/fs-utils.mjs';
import {
  verifyProcessIdentity,
  findProcessPids,
  findListenerPids
} from './shared/proc-inspect.mjs';
import {
  BACKEND_VERSION,
  normalizeBackendVersion,
  pinnedBinary,
  backendChannel,
  saveBackendChannel,
  getDataDir,
  binaryPath,
  hasCustomArgonBuild,
  trustedHashes,
  ensureDataFiles,
  applyStrictModelIfUnset,
  prepareLaunch,
  readLocalSetup
} from './native-config.mjs';

const LOG_ROTATE_BYTES = 10 * 1024 * 1024;
const VERSION_CACHE_MS = 60 * 1000;

let onBackendAssetInstalled = null;
const inFlightEnsures = new Map();
const versionCache = new Map();

export function setBackendAssetHook(fn) {
  onBackendAssetInstalled = typeof fn === 'function' ? fn : null;
}

export function clearBackendVersionCache(origin) {
  if (origin) versionCache.delete(origin);
  else versionCache.clear();
}

function withBackendLock(dataDir, fn, timeoutMs = 600000) {
  const lockPath = path.join(dataDir, '.setup.lock');
  return withSetupLock(lockPath, fn, {
    timeoutMs,
    label: 'Gemini Web setup',
    timeoutMessage: `Timed out waiting for another Gemini Web setup (${lockPath})`
  });
}

function recordedBackendPid(dataDir) {
  try {
    return Number(fs.readFileSync(path.join(dataDir, 'backend.pid'), 'utf8').trim());
  } catch {
    return NaN;
  }
}

function verifiedRunningManagedPid(dataDir, bin, platform) {
  const pid = recordedBackendPid(dataDir);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!processAlive(pid)) return null;
  return verifyProcessIdentity(pid, bin, platform) === true ? pid : null;
}

// backendState says whether the backend at setup answers with this setup's API key.
async function backendState(setup, fetchFn) {
  let res;
  try {
    res = await fetchFn(`${setup.baseURL}/models`, {
      headers: { Authorization: `Bearer ${setup.apiKey}` },
      signal: AbortSignal.timeout(2000)
    });
    res.body?.cancel?.().catch(() => {});
  } catch {
    return 'down';
  }
  return res.ok ? 'up' : 'foreign';
}

async function fetchBackendVersion(setup, fetchFn) {
  let res;
  try {
    res = await fetchFn(`${setup.origin}/`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(2000)
    });
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      return null;
    }
    const data = await res.json();
    return typeof data?.version === 'string' && data.version.trim() ? data.version.trim() : null;
  } catch {
    return null;
  }
}

// backendVersionMismatch reports when a running local backend on the default optimized channel
// is running a different version from BACKEND_VERSION (#98, #83, #136). Returns null if the
// versions match, the channel is upstream/custom, or GET / is unavailable.
export async function backendVersionMismatch(setup, options = {}) {
  if (!setup?.origin) return null;
  const dataDir = options.dataDir || getDataDir();
  const fetchFn = options.fetchFn || globalThis.fetch;
  try {
    if (backendChannel(dataDir) !== 'optimized') return null;
  } catch {
    return null;
  }
  if (hasCustomArgonBuild(dataDir)) return null;

  const useCache = options.fetchFn === undefined && options.noCache !== true;
  const now = Date.now();
  let running = null;
  const cached = useCache ? versionCache.get(setup.origin) : null;
  if (cached && now - cached.at < VERSION_CACHE_MS) {
    running = cached.version;
  } else {
    running = await fetchBackendVersion(setup, fetchFn);
    if (useCache && running) versionCache.set(setup.origin, { version: running, at: now });
  }
  if (!running) return null;
  if (normalizeBackendVersion(running) === normalizeBackendVersion(BACKEND_VERSION)) return null;
  return {
    running: running.startsWith('v') ? running : `v${running}`,
    expected: BACKEND_VERSION
  };
}

async function downloadBinaryViaCurl(downloadUrl, tmpPath, proxy) {
  if (/[\x00-\x1f\x7f]/.test(proxy)) {
    throw new Error('Invalid proxy URL');
  }
  const curlArgs = [
    '--fail', '--location', '--silent', '--show-error',
    '--connect-timeout', '15', '--speed-limit', '1', '--speed-time', '60',
    '--max-time', '600'
  ];
  if (downloadUrl.startsWith('https://')) {
    curlArgs.push('--proto', '=https', '--proto-redir', '=https');
  }
  // Pass proxy via stdin config rather than argv so credentials never appear in process listings.
  curlArgs.push('--config', '-', '-o', tmpPath, downloadUrl);
  const config = `proxy = ${JSON.stringify(proxy)}\n`;

  await new Promise((resolve, reject) => {
    const child = execFile('curl', curlArgs, {
      windowsHide: true,
      timeout: 620000,
      maxBuffer: 1024 * 1024
    }, (err, _stdout, stderr) => {
      if (!err) return resolve();
      const status = err.signal ? `signal ${err.signal}` : (err.killed ? 'timeout' : (err.code || err.status || 'failed'));
      const reason = redactProxyUrl(String(stderr || '').trim()).slice(0, 500);
      reject(new Error(`Failed to download binary via curl (status: ${status})${reason ? `: ${reason}` : ''}`));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(config);
  });
  fs.chmodSync(tmpPath, 0o700);
  return computeFileHash(tmpPath);
}

async function downloadBinaryViaFetch(downloadUrl, tmpPath, proxy, fetchFn) {
  const stall = new AbortController();
  let timer;
  const rearm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(new Error('Failed to download binary: no data for 60 s')), 60000);
  };
  const hash = crypto.createHash('sha256');
  let fd;
  try {
    rearm();
    const res = await fetchFn(downloadUrl, {
      ...(proxy ? { proxy } : {}),
      signal: stall.signal
    });
    if (!res.ok) {
      res.body?.cancel?.().catch(() => {});
      throw new Error(`Failed to download binary: HTTP ${res.status}`);
    }
    if (!res.body) {
      throw new Error('Failed to download binary: empty response body');
    }
    fd = fs.openSync(tmpPath, 'w', 0o700);
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(fd, buf, offset, buf.length - offset);
      }
      rearm();
    }
  } finally {
    clearTimeout(timer);
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  fs.chmodSync(tmpPath, 0o700);
  return hash.digest('hex');
}

const REPLACE_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST']);

function binPathPresent(binPath) {
  try { return fs.existsSync(binPath); } catch { return false; }
}

function restoreBinaryBackup(backupPath, binPath) {
  if (!backupPath) return binPathPresent(binPath);
  if (binPathPresent(binPath)) return !fs.existsSync(backupPath);
  if (!fs.existsSync(backupPath)) return false;
  try { fs.renameSync(backupPath, binPath); } catch {}
  return binPathPresent(binPath) && !fs.existsSync(backupPath);
}

function unlinkBinaryBackup(backupPath) {
  if (!backupPath) return;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      if (!fs.existsSync(backupPath)) return;
      fs.unlinkSync(backupPath);
      return;
    } catch {}
  }
}

async function replaceBinary(tmpPath, binPath, platform) {
  const attempts = platform === 'win32' ? 25 : 3;
  let lastErr;
  let backupPath = null;

  const restoreIfMissing = () => {
    if (!backupPath) return binPathPresent(binPath);
    if (restoreBinaryBackup(backupPath, binPath)) {
      backupPath = null;
      return true;
    }
    return binPathPresent(binPath);
  };

  const finishSuccessfulSwap = () => {
    if (backupPath) {
      unlinkBinaryBackup(backupPath);
      if (!fs.existsSync(backupPath)) backupPath = null;
    }
  };

  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        if (platform === 'win32') {
          if (!binPathPresent(binPath)) restoreIfMissing();

          if (binPathPresent(binPath)) {
            // Windows cannot rename over a mapped .exe. Move the stopped image aside,
            // install the verified replacement, and restore the previous file if that fails.
            if (!backupPath || !fs.existsSync(backupPath)) {
              backupPath = `${binPath}.old.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}`;
              fs.renameSync(binPath, backupPath);
            }
            try {
              fs.renameSync(tmpPath, binPath);
            } catch (err) {
              restoreIfMissing();
              throw err;
            }
            finishSuccessfulSwap();
            return;
          }

          // Destination is still missing after restore attempts. Install the verified
          // staged binary into the empty path, then drop any leftover backup.
          fs.renameSync(tmpPath, binPath);
          finishSuccessfulSwap();
          return;
        }

        fs.renameSync(tmpPath, binPath);
        return;
      } catch (err) {
        lastErr = err;
        restoreIfMissing();
        if (!REPLACE_RETRY_CODES.has(err?.code) || attempt === attempts) throw err;
        await sleep(Math.min(200, 40 + attempt * 10));
      }
    }
    throw lastErr;
  } finally {
    if (!binPathPresent(binPath)) restoreIfMissing();
    else finishSuccessfulSwap();
  }
}

async function installBackendLocked(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const channel = options.channel ?? 'optimized';
  const pin = options.expectedHash && options.url ? null : pinnedBinary(platform, arch, channel);
  const expectedHash = options.expectedHash || pin.sha256;
  const downloadUrl = options.url || pin.url;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const proxy = validateProxyURL(options.proxy ?? process.env.GEMINI_WEB_PROXY ?? '');

  const dataDir = options.dataDir || getDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);

  const binDir = path.join(dataDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(binDir, 0o700);

  const binPath = binaryPath(dataDir, platform);
  let binaryReady = false;

  if (fs.existsSync(binPath)) {
    const existingHash = computeFileHash(binPath);
    if (existingHash === expectedHash) {
      binaryReady = true;
      console.log(`Backend binary verified: ${binPath}`);
    }
  }

  if (!binaryReady) {
    const reuseStaged = typeof options.stagedPath === 'string'
      && options.stagedPath
      && fs.existsSync(options.stagedPath);
    const tmpPath = reuseStaged
      ? options.stagedPath
      : path.join(binDir, `gemini-web2api-go.tmp.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`);
    let verified = false;
    let stoppedForSwap = false;
    let swapped = false;
    try {
      let downloadedHash;
      if (reuseStaged) {
        downloadedHash = computeFileHash(tmpPath);
      } else {
        console.log(`Downloading backend binary from ${downloadUrl}...`);
        // A slow download goes on while data keeps coming; a minute without any gives it up.
        downloadedHash = (proxy && (!options.fetchFn || options.fetchFn === globalThis.fetch))
          ? await downloadBinaryViaCurl(downloadUrl, tmpPath, proxy)
          : await downloadBinaryViaFetch(downloadUrl, tmpPath, proxy, fetchFn);
      }

      if (downloadedHash !== expectedHash) {
        throw new Error(`SHA256 checksum mismatch: expected ${expectedHash}, got ${downloadedHash}`);
      }
      verified = true;

      if (typeof options.beforeReplace === 'function') {
        const proceed = await options.beforeReplace();
        if (proceed === false) {
          return { binPath, sha256: expectedHash, swapped: false };
        }
        stoppedForSwap = true;
      }

      await replaceBinary(tmpPath, binPath, platform);
      swapped = true;
      fs.chmodSync(binPath, 0o700);
      console.log(`Backend binary installed: ${binPath}`);
    } catch (err) {
      if (verified && stoppedForSwap && fs.existsSync(tmpPath)) {
        err.stagedPath = tmpPath;
      }
      throw err;
    } finally {
      // Keep a verified staged binary after the live daemon was stopped so the
      // caller can retry the swap without downloading again. Clean up on
      // download/verification failure, aborted replace, or successful swap.
      const keepStaged = verified && stoppedForSwap && !swapped && fs.existsSync(tmpPath);
      if (!keepStaged && fs.existsSync(tmpPath)) {
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    }
  }

  const files = ensureDataFiles(dataDir);
  // A local custom build keeps the user's channel. Official installs record their
  // selection only after verification and replacement succeeded.
  if ((!options.expectedHash && !options.url) || options.channel !== undefined) saveBackendChannel(dataDir, channel);
  onBackendAssetInstalled?.();
  return { binPath, sha256: expectedHash, swapped: true, ...files };
}

export async function installBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const run = async () => {
    const { binPath, configPath, secretsPath } = await installBackendLocked({ ...options, dataDir });
    return { binPath, configPath, secretsPath };
  };
  if (options._locked === true) return run();
  return withBackendLock(dataDir, run, options.lockTimeoutMs ?? 600000);
}

export function startBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const expectedHash = options.expectedHash || pinnedBinary(process.platform, process.arch, backendChannel(dataDir)).sha256;
  const spawnFn = options.spawnFn || spawn;
  const { binPath, args, env } = prepareLaunch(dataDir, [expectedHash]);

  const child = spawnFn(binPath, args, {
    env,
    stdio: 'inherit'
  });

  const onSigInt = () => child.kill('SIGINT');
  const onSigTerm = () => child.kill('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  const cleanupListeners = () => {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  };

  child.on('error', () => {
    cleanupListeners();
    console.error('Failed to start backend process');
    process.exitCode = 1;
  });

  child.on('exit', (code, signal) => {
    cleanupListeners();
    if (typeof options.exitFn === 'function') {
      options.exitFn(code, signal);
      return;
    }
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exit(code ?? 0);
    }
  });

  return child;
}

function findVerifiedManagedPid(dataDir, bin, platform, allowProcessScan = false) {
  const pid = verifiedRunningManagedPid(dataDir, bin, platform);
  if (pid) return pid;
  if (!allowProcessScan) return null;
  try {
    for (const candidate of findProcessPids(bin, platform)) {
      if (processAlive(candidate) && verifyProcessIdentity(candidate, bin, platform) === true) {
        return candidate;
      }
    }
  } catch {}
  return null;
}

async function isManagedDaemonStale(dataDir, setup, binPath, platform, arch, fetchFn, knownDiskHash = undefined) {
  let channel;
  try {
    channel = backendChannel(dataDir);
  } catch {
    return false;
  }
  if (channel !== 'optimized' || hasCustomArgonBuild(dataDir)) return false;
  let pin;
  try {
    pin = pinnedBinary(platform, arch, 'optimized');
  } catch {
    return false;
  }
  const diskHash = knownDiskHash !== undefined
    ? knownDiskHash
    : (fs.existsSync(binPath) ? computeFileHash(binPath) : null);
  if (!diskHash || diskHash !== pin.sha256) return true;
  const runningVersion = await fetchBackendVersion(setup, fetchFn);
  if (runningVersion && normalizeBackendVersion(runningVersion) !== normalizeBackendVersion(BACKEND_VERSION)) {
    return true;
  }
  return false;
}

function formatLogTailHint(logPath) {
  const tail = readFileTailSync(logPath, 4000).trim();
  return tail ? `\nLast backend log output:\n${tail}` : '';
}

function stopSpawnedChild(child) {
  try { child?.kill?.('SIGTERM'); } catch {}
  if (child?.pid && typeof child?.kill !== 'function') {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
  }
}

async function ensureBackendOnce(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const spawnFn = options.spawnFn || spawn;
  const startTimeoutMs = options.startTimeoutMs ?? 20000;
  const binPath = binaryPath(dataDir, platform);

  let setup = readLocalSetup(dataDir);
  if (setup && fs.existsSync(binPath) && await backendState(setup, fetchFn) === 'up') {
    const managedPid = options.autoUpgrade === false ? null : verifiedRunningManagedPid(dataDir, binPath, platform);
    const stale = managedPid ? await isManagedDaemonStale(dataDir, setup, binPath, platform, arch, fetchFn) : false;
    if (!stale) {
      await applyStrictModelIfUnset(dataDir, setup, fetchFn);
      return setup;
    }
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return withBackendLock(dataDir, async () => {
    setup = readLocalSetup(dataDir);
    const trusted = trustedHashes(dataDir, platform, arch);
    let verifiedHash = fs.existsSync(binPath) ? computeFileHash(binPath) : null;
    const binExists = verifiedHash !== null;
    let preinstalled = false;
    let recoveredHash = null;
    let stagedPath = null;

    if (setup && await backendState(setup, fetchFn) === 'up') {
      const managedPid = options.autoUpgrade === false
        ? null
        : findVerifiedManagedPid(dataDir, binPath, platform, !binExists);
      const needsMissingRepair = !binExists && managedPid !== null && !hasCustomArgonBuild(dataDir);
      const stale = managedPid
        ? (needsMissingRepair || await isManagedDaemonStale(dataDir, setup, binPath, platform, arch, fetchFn, verifiedHash))
        : false;
      if (!stale) {
        await applyStrictModelIfUnset(dataDir, setup, fetchFn);
        return setup;
      }

      // Verified managed daemon is stale or its binary was unlinked while serving (#98, #83, #136).
      // Download and SHA-256-verify the replacement into a temp file BEFORE stopping the live
      // daemon, so an offline or failed download never kills an already-working backend.
      const stopForSwap = async () => {
        const stopped = await stopBackend({ dataDir, platform, fetchFn, force: true }).catch(err => ({
          stopped: false,
          reported: err?.message || String(err)
        }));
        if (!stopped.stopped) {
          console.error(`[gemini-web] could not stop stale local backend for upgrade: ${stopped.reported || 'unknown error'}`);
          return false;
        }
        if (platform === 'win32') {
          // Give Windows a brief window to drop the executable image mapping.
          const unlockDeadline = Date.now() + 1000;
          while (Date.now() < unlockDeadline) {
            try {
              fs.accessSync(binPath, fs.constants.R_OK | fs.constants.W_OK);
              break;
            } catch {
              await sleep(40);
            }
          }
        }
        clearBackendVersionCache(setup.origin);
        return true;
      };

      if (!verifiedHash || !trusted.includes(verifiedHash)) {
        let installed;
        let stoppedForUpgrade = false;
        try {
          installed = await installBackendLocked({
            dataDir,
            platform,
            arch,
            fetchFn,
            channel: backendChannel(dataDir),
            proxy: options.proxy,
            beforeReplace: async () => {
              const stopped = await stopForSwap();
              if (stopped) stoppedForUpgrade = true;
              return stopped;
            }
          });
        } catch (err) {
          if (!stoppedForUpgrade) {
            console.error(`[gemini-web] could not download backend upgrade; keeping running backend: ${err?.message || err}`);
            await applyStrictModelIfUnset(dataDir, setup, fetchFn);
            return setup;
          }
          // Download succeeded and the stale daemon was stopped, but the swap failed.
          // Keep the verified staged binary and retry without a second network fetch.
          stagedPath = typeof err?.stagedPath === 'string' ? err.stagedPath : null;
          console.error(`[gemini-web] could not replace backend binary after stopping stale daemon: ${err?.message || err}`);
        }
        if (installed?.swapped) {
          verifiedHash = installed.sha256;
          preinstalled = true;
        } else if (!stoppedForUpgrade) {
          await applyStrictModelIfUnset(dataDir, setup, fetchFn);
          return setup;
        } else {
          if (stagedPath && fs.existsSync(stagedPath)) {
            try {
              installed = await installBackendLocked({
                dataDir,
                platform,
                arch,
                fetchFn,
                channel: backendChannel(dataDir),
                proxy: options.proxy,
                stagedPath,
                beforeReplace: async () => true
              });
              if (installed?.swapped) {
                verifiedHash = installed.sha256;
                preinstalled = true;
              }
            } catch (retryErr) {
              stagedPath = typeof retryErr?.stagedPath === 'string' ? retryErr.stagedPath : stagedPath;
              console.error(`[gemini-web] staged backend swap retry failed: ${retryErr?.message || retryErr}`);
            }
          }
          if (!preinstalled) {
            verifiedHash = fs.existsSync(binPath) ? computeFileHash(binPath) : null;
            if (verifiedHash) {
              // Previous binary was restored. Relaunch it instead of requiring GitHub.
              recoveredHash = verifiedHash;
              preinstalled = true;
            } else if (stagedPath && fs.existsSync(stagedPath)) {
              try {
                installed = await installBackendLocked({
                  dataDir,
                  platform,
                  arch,
                  fetchFn,
                  channel: backendChannel(dataDir),
                  proxy: options.proxy,
                  stagedPath
                });
                if (installed?.swapped) {
                  verifiedHash = installed.sha256;
                  preinstalled = true;
                }
              } catch (installErr) {
                stagedPath = typeof installErr?.stagedPath === 'string' ? installErr.stagedPath : stagedPath;
                console.error(`[gemini-web] could not install staged backend binary: ${installErr?.message || installErr}`);
              }
            }
          }
          if (stagedPath && fs.existsSync(stagedPath) && fs.existsSync(binPath)) {
            try { fs.unlinkSync(stagedPath); } catch {}
            stagedPath = null;
          }
        }
      } else {
        // On-disk binary already matches the pinned hash; only the in-memory daemon is older.
        if (!(await stopForSwap())) {
          await applyStrictModelIfUnset(dataDir, setup, fetchFn);
          return setup;
        }
      }
    }

    if (!preinstalled) {
      if (!verifiedHash || !trusted.includes(verifiedHash)) {
        const installed = await installBackendLocked({
          dataDir,
          platform,
          arch,
          fetchFn,
          channel: backendChannel(dataDir),
          proxy: options.proxy
        });
        verifiedHash = installed.sha256;
      } else {
        ensureDataFiles(dataDir);
      }
    } else if (recoveredHash) {
      ensureDataFiles(dataDir);
    }
    setup = readLocalSetup(dataDir);
    if (!setup) throw new Error(`Invalid Gemini Web backend config in ${dataDir}`);
    if (await backendState(setup, fetchFn) === 'foreign') {
      throw new Error(`${setup.origin} is already used by another service; change "port" in ${path.join(dataDir, 'config.json')}`);
    }

    const launchTrusted = recoveredHash && !trusted.includes(recoveredHash)
      ? [...trusted, recoveredHash]
      : trusted;
    const launch = prepareLaunch(dataDir, launchTrusted, platform, { verifiedHash });
    const logPath = path.join(dataDir, 'backend.log');
    rotateLog(logPath, LOG_ROTATE_BYTES);
    const pidFile = path.join(dataDir, 'backend.pid');
    const log = fs.openSync(logPath, 'a', 0o600);
    let child;
    let spawnError = null;
    let earlyExit = null;
    try {
      child = spawnFn(launch.binPath, launch.args, {
        env: launch.env,
        detached: true,
        stdio: ['ignore', log, log],
        windowsHide: true
      });
      child.on?.('error', err => { spawnError = err; });
      child.on?.('exit', (code, signal) => { earlyExit = { code, signal }; });
      if (child.pid) writeFileAtomic(pidFile, `${child.pid}\n`, { mode: 0o600 });
      child.unref?.();
    } finally {
      fs.closeSync(log);
    }

    const deadline = Date.now() + startTimeoutMs;
    while (Date.now() < deadline) {
      if (spawnError) {
        fs.rmSync(pidFile, { force: true });
        throw new Error(`Gemini Web backend failed to start (${spawnError.message}); see ${logPath}${formatLogTailHint(logPath)}`);
      }
      if (earlyExit) {
        fs.rmSync(pidFile, { force: true });
        const why = earlyExit.signal ? `signal ${earlyExit.signal}` : `exit code ${earlyExit.code ?? 'unknown'}`;
        throw new Error(`Gemini Web backend exited early (${why}); see ${logPath}${formatLogTailHint(logPath)}`);
      }
      const state = await backendState(setup, fetchFn);
      if (state === 'up') {
        clearBackendVersionCache(setup.origin);
        await applyStrictModelIfUnset(dataDir, setup, fetchFn);
        return setup;
      }
      if (state === 'foreign') {
        stopSpawnedChild(child);
        if (!child?.pid || !processAlive(child.pid)) fs.rmSync(pidFile, { force: true });
        throw new Error(`${setup.origin} is already used by another service; change "port" in ${path.join(dataDir, 'config.json')}`);
      }
      await sleep(Math.min(300, Math.max(1, deadline - Date.now())));
    }

    if (spawnError) {
      fs.rmSync(pidFile, { force: true });
      throw new Error(`Gemini Web backend failed to start (${spawnError.message}); see ${logPath}${formatLogTailHint(logPath)}`);
    }
    if (earlyExit) {
      fs.rmSync(pidFile, { force: true });
      const why = earlyExit.signal ? `signal ${earlyExit.signal}` : `exit code ${earlyExit.code ?? 'unknown'}`;
      throw new Error(`Gemini Web backend exited early (${why}); see ${logPath}${formatLogTailHint(logPath)}`);
    }

    stopSpawnedChild(child);
    if (!child?.pid || !processAlive(child.pid)) {
      fs.rmSync(pidFile, { force: true });
    }
    throw new Error(`Gemini Web backend did not start within ${Math.round(startTimeoutMs / 1000)}s; see ${logPath}${formatLogTailHint(logPath)}`);
  }, options.lockTimeoutMs ?? 600000);
}

// ensureBackend makes sure the local backend is installed and running, and returns how to reach
// it. Concurrent callers for the same dataDir share one in-flight startup. A running verified
// managed backend on the optimized channel that is older than the pinned release is stopped,
// upgraded, and relaunched under the setup lock.
export function ensureBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  return singleFlight(inFlightEnsures, path.resolve(dataDir), () => ensureBackendOnce({ ...options, dataDir }));
}

export async function statusBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const configPath = path.join(dataDir, 'config.json');
  const fetchFn = options.fetchFn || globalThis.fetch;

  let host = '127.0.0.1';
  let port = 8083;

  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (config.host === '127.0.0.1') host = config.host;
      if (Number.isInteger(config.port) && config.port > 0) port = config.port;
    } catch {}
  }

  const statusUrl = `http://${host}:${port}/`;
  let res;
  try {
    res = await fetchFn(statusUrl, {
      signal: AbortSignal.timeout(2000)
    });
  } catch (err) {
    throw new Error(`Failed to connect to backend at ${statusUrl}: ${err.message}`);
  }

  if (!res.ok) {
    throw new Error(`Backend returned HTTP ${res.status}`);
  }

  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error('Backend returned invalid JSON response');
  }

  const version = data.version || 'unknown';
  const models = Array.isArray(data.models) ? data.models.join(', ') : 'none';
  let outdated = false;
  try {
    if (version !== 'unknown' && backendChannel(dataDir) === 'optimized' && !hasCustomArgonBuild(dataDir)) {
      outdated = normalizeBackendVersion(version) !== normalizeBackendVersion(BACKEND_VERSION);
    }
  } catch {}

  console.log(`Backend status: ok`);
  console.log(`Version: ${version}`);
  if (outdated) {
    console.log(`Update available: pinned ${BACKEND_VERSION} (running ${version})`);
  }
  console.log(`Available models: ${models}`);

  return { status: 'ok', version, expectedVersion: BACKEND_VERSION, outdated, models: data.models };
}

export function hasBackendAssets(dataDir = getDataDir(), platform = process.platform) {
  if (!fs.existsSync(dataDir)) return false;
  for (const name of ['bin', 'backend-channel.json', 'argon-build.json']) {
    if (fs.existsSync(path.join(dataDir, name))) return true;
  }
  const pidFile = path.join(dataDir, 'backend.pid');
  if (fs.existsSync(pidFile)) {
    const pid = recordedBackendPid(dataDir);
    const bin = binaryPath(dataDir, platform);
    if (processAlive(pid) && verifyProcessIdentity(pid, bin, platform) === true) {
      return true;
    }
    try { fs.rmSync(pidFile, { force: true }); } catch {}
  }
  return false;
}

export async function stopBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const platform = options.platform || process.platform;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const pidFile = path.join(dataDir, 'backend.pid');
  const bin = binaryPath(dataDir, platform);

  if (!fs.existsSync(dataDir)) return { stopped: true };

  const setup = readLocalSetup(dataDir);
  const state = setup ? await backendState(setup, fetchFn) : 'down';
  if (state === 'foreign') {
    throw new Error(`Cannot stop unknown or foreign process listening on ${setup.origin}`);
  }

  const candidates = [];
  const tracked = recordedBackendPid(dataDir);
  if (Number.isInteger(tracked) && tracked > 0) candidates.push(tracked);
  // Inspect running processes even when bin was already unlinked/renamed while still running.
  if (fs.existsSync(bin) || state === 'up' || (Number.isInteger(tracked) && tracked > 0) || platform === 'linux') {
    try {
      candidates.push(...findProcessPids(bin, platform));
    } catch {}
  }
  if (setup && state === 'up') {
    const port = Number(new URL(setup.origin).port);
    try {
      candidates.push(...findListenerPids(port, platform));
    } catch {}
  }

  const verified = [...new Set(candidates)].filter(p => processAlive(p) && verifyProcessIdentity(p, bin, platform) === true);
  if (!verified.length) {
    try { fs.rmSync(pidFile, { force: true }); } catch {}
    if (state === 'up') {
      return { stopped: false, reported: `Cannot identify a verified gemini-web2api-go process for ${setup.origin}` };
    }
    return { stopped: true };
  }

  for (const pid of verified) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (verified.every(p => !processAlive(p))) break;
    await sleep(100);
  }

  if (options.force && verified.some(p => processAlive(p))) {
    for (const pid of verified) {
      if (processAlive(pid) && verifyProcessIdentity(pid, bin, platform) === true) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
    }
    const killDeadline = Date.now() + 1000;
    while (Date.now() < killDeadline) {
      if (verified.every(p => !processAlive(p))) break;
      await sleep(50);
    }
  }

  const survivors = verified.filter(p => processAlive(p));
  if (survivors.length) {
    return { stopped: false, reported: `Process ${survivors.join(', ')} did not exit after SIGTERM` };
  }

  try { fs.rmSync(pidFile, { force: true }); } catch {}

  if (setup && state === 'up') {
    let down = false;
    const closeDeadline = Date.now() + 2000;
    while (Date.now() < closeDeadline) {
      if (await backendState(setup, fetchFn) === 'down') {
        down = true;
        break;
      }
      await sleep(100);
    }
    if (!down) {
      return { stopped: false, reported: `${setup.origin} is still responding after stop` };
    }
  }

  if (setup) clearBackendVersionCache(setup.origin);
  return { stopped: true };
}

// cleanBackend stops any running managed gemini-web2api-go process in dataDir and deletes the
// downloaded binary and channel metadata while preserving config.json, secrets.json, gemini.db,
// and logs.
export async function cleanBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const platform = options.platform || process.platform;

  if (!fs.existsSync(dataDir)) {
    return { stopped: true, cleaned: true, removed: [], dataDir };
  }

  return withBackendLock(dataDir, async () => {
    const stopRes = await stopBackend({ dataDir, platform, fetchFn: options.fetchFn, force: true }).catch(err => ({
      stopped: false,
      reported: err?.message || String(err)
    }));

    const removed = [];
    for (const name of ['bin', 'backend.pid', 'backend-channel.json', 'argon-build.json']) {
      if (await forceRemovePath(path.join(dataDir, name), platform)) {
        removed.push(name);
      }
    }

    const cleaned = !hasBackendAssets(dataDir, platform);
    return {
      stopped: stopRes.stopped === true,
      cleaned,
      removed,
      dataDir,
      ...(stopRes.reported ? { reported: stopRes.reported } : {})
    };
  }, options.lockTimeoutMs ?? 600000);
}
