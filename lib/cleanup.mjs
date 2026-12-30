import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { processAlive } from './proc.mjs';
import { writeFileAtomic } from './shared/fs-utils.mjs';
import { processStarted, processStartedAsync } from './shared/proc-inspect.mjs';
import { magpieSettingsPath } from './i18n.mjs';
import {
  studioDataDir,
  cleanStudio,
  hasStudioAssets,
  hasStudioPersistedState,
  purgeStudioPersistedState,
  studioConfigKind,
  registerStudioHost,
  pruneStudioHost,
  inspectStudioHosts,
  setStudioAssetHook
} from './studio-native.mjs';
import {
  getDataDir,
  cleanBackend,
  hasBackendAssets,
  setBackendAssetHook
} from './native.mjs';

export const PLUGIN_PACKAGE_NAME = 'magpie-gemini-web';
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DETACHED_WORKER_PATH = fileURLToPath(new URL('./cleanup-detached.cjs', import.meta.url));

const TARBALL_BASENAME_RE = /^magpie-gemini-web(?:-[^/\\]+)?\.tgz$/i;
const REMOTE_SPEC_RE = /(?:^|[/:])magpie-gemini-web(?:\.git|(?:-[^/\\?#]+)?\.tgz)?(?:[#@/?].*)?$/i;
const MIN_POLL_MS = 50;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_CONFIRM_DELAY_MS = 1500;
const MIN_AUTO_CONFIRM_MS = 150;
const CLAIM_STALE_MS = 10000;
const MAX_REARM_INTERVAL_MS = 15 * 60 * 1000;

// Detached watch workers extend their lease while a registered host is active and exit
// cleanly once idle past this cap after the host exits (or if orphaned without a host).
// MAGPIE_CLEANUP_MAX_WATCH_MS overrides it; invalid or non-positive values fall back.
export const DEFAULT_MAX_WATCH_MS = 30 * 60 * 1000;

export function resolveMaxWatchMs(value = process.env.MAGPIE_CLEANUP_MAX_WATCH_MS) {
  if (value === undefined || value === null || value === '') return DEFAULT_MAX_WATCH_MS;
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MAX_WATCH_MS;
  const floored = Math.floor(num);
  if (floored <= 0) return DEFAULT_MAX_WATCH_MS;
  return floored;
}

function normalizeComparePath(p, platform = process.platform) {
  let resolved = path.resolve(p);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync(resolved);
  } catch {}
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isLocalPathSpec(spec) {
  return (
    spec.startsWith('/') ||
    spec.startsWith('./') ||
    spec.startsWith('../') ||
    spec.startsWith('.\\') ||
    spec.startsWith('..\\') ||
    spec.startsWith('file:') ||
    /^[a-zA-Z]:[\\/]/.test(spec)
  );
}

function resolvePathSpec(magpieDir, spec) {
  if (spec.startsWith('file:')) {
    try {
      return fileURLToPath(spec);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(spec) ? path.resolve(spec) : path.resolve(magpieDir, spec);
}

function matchesPluginDirectory(dir, pluginRoot) {
  if (pluginRoot && normalizeComparePath(dir) === normalizeComparePath(pluginRoot)) {
    return true;
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg?.name === PLUGIN_PACKAGE_NAME;
  } catch {
    return false;
  }
}

function matchesPluginSpec(magpieDir, rawSpec, pluginRoot = PLUGIN_ROOT) {
  if (typeof rawSpec !== 'string') return false;
  const spec = rawSpec.trim();
  if (!spec) return false;

  if (spec === PLUGIN_PACKAGE_NAME || spec.startsWith(`${PLUGIN_PACKAGE_NAME}@`)) {
    return true;
  }

  if (!isLocalPathSpec(spec)) {
    return REMOTE_SPEC_RE.test(spec);
  }

  const target = resolvePathSpec(magpieDir, spec);
  if (!target) return false;

  const base = path.basename(target);
  const isTgz = /\.tgz$/i.test(base);

  let stat;
  try {
    stat = fs.statSync(target);
  } catch (err) {
    // Users often delete a downloaded .tgz from Downloads after installing it;
    // keep matching the tarball basename so cleanup does not falsely treat it as uninstalled.
    if (err?.code === 'ENOENT' && isTgz) {
      return TARBALL_BASENAME_RE.test(base);
    }
    return false;
  }

  if (stat.isFile()) {
    if (isTgz) {
      return TARBALL_BASENAME_RE.test(base);
    }
    return matchesPluginDirectory(path.dirname(target), pluginRoot);
  }

  if (stat.isDirectory()) {
    return matchesPluginDirectory(target, pluginRoot);
  }

  return false;
}

// isPluginInMagpie checks whether magpie-gemini-web is still listed in Magpie's plugins.json
// (including when disabled with "off": true). Returns:
//   - true  when the plugin is present in plugins.json
//   - false when plugins.json is valid and the plugin has been removed from it
//   - null  when plugins.json does not exist or cannot be parsed right now
export function isPluginInMagpie(magpieDir, options = {}) {
  if (typeof magpieDir !== 'string' || !magpieDir.trim()) return null;
  const pluginsPath = path.join(magpieDir, 'plugins.json');
  let raw;
  try {
    raw = fs.readFileSync(pluginsPath, 'utf8');
  } catch {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.plugins)) {
    return null;
  }

  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  for (const item of parsed.plugins) {
    const spec = typeof item === 'string' ? item : item?.spec;
    if (matchesPluginSpec(magpieDir, spec, pluginRoot)) {
      return true;
    }
  }

  return false;
}

export function hasDownloadedAssets(options = {}) {
  const studioDir = options.studioDir || studioDataDir();
  const webDir = options.webDir || getDataDir();
  return hasStudioAssets(studioDir) || hasStudioPersistedState(studioDir) || hasBackendAssets(webDir);
}

// cleanDownloadedAssets stops and deletes downloaded local binaries, archives, and Camoufox
// for both AI Studio and Gemini Web. Plugin uninstall also removes managed AI Studio accounts
// and backend configuration so a reinstall cannot reuse a stale proxy. Gemini Web still keeps
// its database and secrets. CLI studio:clean keeps AI Studio accounts and config.
function hostStillHasPlugin(host, pluginRoot) {
  if (!fs.existsSync(host)) return false;
  const present = isPluginInMagpie(host, { pluginRoot });
  if (present === false) return false;
  return true;
}

function sameStudioHost(left, right) {
  if (!left || !right) return false;
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function defaultMagpieConfigDir(env = process.env, home = os.homedir()) {
  return path.dirname(magpieSettingsPath(env, home));
}

function defaultPluginsJsonState(magpieDir) {
  try {
    fs.lstatSync(path.join(magpieDir, 'plugins.json'));
    return 'present';
  } catch (err) {
    return err?.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

function implicitDefaultMagpiePeer(current, pluginRoot, defaultMagpieDir) {
  const fallback = typeof defaultMagpieDir === 'string' && defaultMagpieDir.trim()
    ? path.resolve(defaultMagpieDir.trim())
    : '';
  if (!fallback || sameStudioHost(fallback, current)) return '';
  // Missing plugins.json (ENOENT) means this default dir is not an install. A
  // present file, or a non-ENOENT lstat/access error, fails closed unless
  // plugins.json is valid and the plugin is gone — matching recorded hosts.
  if (defaultPluginsJsonState(fallback) === 'missing') return '';
  return isPluginInMagpie(fallback, { pluginRoot }) !== false ? fallback : '';
}

function remainingStudioHosts(studioDir, magpieDir, pluginRoot, defaultMagpieDir) {
  const current = typeof magpieDir === 'string' && magpieDir.trim() ? path.resolve(magpieDir.trim()) : '';
  const before = inspectStudioHosts(studioDir);
  if (!before.ok) return { blocked: 'hosts_unreadable', hosts: [] };
  if (current) pruneStudioHost(studioDir, current);
  const after = inspectStudioHosts(studioDir);
  if (!after.ok) return { blocked: 'hosts_unreadable', hosts: [] };
  const hosts = after.hosts.filter(host => !sameStudioHost(host, current) && hostStillHasPlugin(host, pluginRoot));
  const implicit = implicitDefaultMagpiePeer(current, pluginRoot, defaultMagpieDir);
  if (implicit && !hosts.some(host => sameStudioHost(host, implicit))) hosts.push(implicit);
  return { blocked: null, hosts };
}

export async function cleanDownloadedAssets(options = {}) {
  const studioDir = options.studioDir || studioDataDir();
  const webDir = options.webDir || getDataDir();
  const platform = options.platform || process.platform;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  const magpieDir = options.magpieDir;
  const defaultMagpieDir = options.defaultMagpieDir ?? defaultMagpieConfigDir();
  const remaining = remainingStudioHosts(studioDir, magpieDir, pluginRoot, defaultMagpieDir);

  if (remaining.blocked || remaining.hosts.length) {
    const skipped = remaining.blocked || 'other_host';
    return {
      studio: { stopped: false, cleaned: false, removed: [], dataDir: studioDir, skipped, hosts: remaining.hosts },
      web: { stopped: false, cleaned: false, removed: [], dataDir: webDir, skipped }
    };
  }

  const [studio, web] = await Promise.all([
    cleanStudio({ dataDir: studioDir, platform, fetchFn }).catch(err => ({
      stopped: false,
      cleaned: false,
      removed: [],
      dataDir: studioDir,
      error: err.message
    })),
    cleanBackend({ dataDir: webDir, platform, fetchFn }).catch(err => ({
      stopped: false,
      cleaned: false,
      removed: [],
      dataDir: webDir,
      error: err.message
    }))
  ]);

  const kind = studioConfigKind(studioDir);
  const canPurge = studio.cleaned === true && !studio.error && (kind === 'managed' || kind === 'missing');
  if (canPurge) {
    studio.persisted = await purgeStudioPersistedState({ dataDir: studioDir, platform }).catch(err => ({
      purged: false,
      removed: [],
      dataDir: studioDir,
      error: err.message
    }));
  } else {
    studio.persisted = {
      purged: false,
      removed: [],
      dataDir: studioDir,
      skipped: studio.error ? 'clean_failed' : (kind === 'invalid' ? 'invalid_config' : (studio.skipped || 'not_cleaned'))
    };
  }

  return { studio, web };
}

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

function watcherPidFilePath(magpieDir) {
  const key = crypto.createHash('sha256').update(path.resolve(magpieDir)).digest('hex').slice(0, 16);
  return path.join(os.tmpdir(), `magpie-gemini-web-cleanup-${key}.pid`);
}

function normalizeLeaseUntil(value) {
  if (value === undefined || value === null || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
}

function parseWatcherPidRecord(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const pid = Number(parsed?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return {
        pid,
        started: typeof parsed.started === 'string' && parsed.started ? parsed.started : null,
        token: typeof parsed.token === 'string' && parsed.token ? parsed.token : null,
        mode: typeof parsed.mode === 'string' && parsed.mode ? parsed.mode : null,
        leaseUntil: normalizeLeaseUntil(parsed.leaseUntil)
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

function applyWatcherStarted(pidFile, pid, token, mode, started) {
  try {
    if (!started || !pidFile) return;
    const raw = fs.readFileSync(pidFile, 'utf8');
    const record = parseWatcherPidRecord(raw);
    if (!record || record.pid !== pid) return;
    if (token && record.token && record.token !== token) return;
    writeWatcherPidRecord(pidFile, {
      pid,
      started,
      token: record.token || token,
      mode: record.mode || mode,
      leaseUntil: record.leaseUntil
    });
  } catch {}
}

function fillWatcherStart(pidFile, pid, token, mode, platform, getStarted) {
  // Windows processStarted launches PowerShell through execFileSync. Deferring that
  // lookup with setImmediate still blocks the parent event loop for ~1-2s, which
  // can expire the detached worker's confirmDelayMs grace window before the host
  // restores plugins.json. Query the start fingerprint asynchronously instead.
  if (platform === 'win32') {
    processStartedAsync(pid, platform)
      .then(started => applyWatcherStarted(pidFile, pid, token, mode, started))
      .catch(() => {});
    return null;
  }
  try {
    return getStarted(pid, platform) || null;
  } catch {
    return null;
  }
}

function writeWatcherPidRecord(pidFile, record) {
  if (!pidFile || !Number.isInteger(record?.pid) || record.pid <= 0) return;
  const leaseUntil = normalizeLeaseUntil(record.leaseUntil);
  const body = {
    pid: record.pid,
    started: record.started || null,
    token: record.token || null,
    mode: record.mode || 'watch'
  };
  if (leaseUntil !== null) body.leaseUntil = leaseUntil;
  const payload = JSON.stringify(body) + '\n';
  try {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    writeFileAtomic(pidFile, payload, { mode: 0o600 });
  } catch {}
}

function renewWatcherLease(pidFile, pid, leaseUntil) {
  const nextLease = normalizeLeaseUntil(leaseUntil);
  if (!pidFile || !Number.isInteger(pid) || pid <= 0 || nextLease === null) return;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8');
    const record = parseWatcherPidRecord(raw);
    if (!record || record.pid !== pid || record.mode === 'immediate') return;
    if (record.leaseUntil !== null && record.leaseUntil >= nextLease) return;
    writeWatcherPidRecord(pidFile, {
      pid: record.pid,
      started: record.started,
      token: record.token,
      mode: record.mode || 'watch',
      leaseUntil: nextLease
    });
  } catch {}
}

const WIN_WATCHER_CMD_SCRIPT =
  '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [Text.UTF8Encoding]::new(); $p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:TARGET_PID"; if ($p) { $p.CommandLine }';

function matchesCleanupWatcherCmd(cmd) {
  const trimmed = String(cmd ?? '').trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  return lower.includes('cleanup-detached.cjs') || lower.includes('magpie-gemini-web-cleanup');
}

// isCleanupWatcherCommand checks whether a running PID's command line identifies
// cleanup-detached.cjs (used to guard legacy plain-integer PID files against OS PID reuse).
// Returns true/false when inspectable, or null when inspection is unavailable.
export function isCleanupWatcherCommand(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    let cmd = '';
    if (platform === 'linux') {
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim();
    } else if (platform === 'win32') {
      cmd = execFileSync('powershell', [
        '-NoProfile', '-NonInteractive', '-Command',
        WIN_WATCHER_CMD_SCRIPT
      ], {
        env: { ...process.env, TARGET_PID: String(pid) },
        encoding: 'utf8',
        timeout: 20000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim();
    } else {
      cmd = execFileSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      }).trim();
    }
    return matchesCleanupWatcherCmd(cmd);
  } catch {
    return null;
  }
}

// Non-blocking command-line check for async detached workers and host lease renewals so
// Windows never blocks the event loop on synchronous PowerShell execution.
export function isCleanupWatcherCommandAsync(pid, platform = process.platform, run = execFile) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  if (platform !== 'win32') {
    return Promise.resolve(isCleanupWatcherCommand(pid, platform));
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const child = run(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', WIN_WATCHER_CMD_SCRIPT],
        {
          env: { ...process.env, TARGET_PID: String(pid) },
          encoding: 'utf8',
          timeout: 20000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        },
        (err, stdout) => {
          if (err) {
            finish(null);
            return;
          }
          finish(matchesCleanupWatcherCmd(stdout));
        }
      );
      child?.unref?.();
      child?.stdout?.unref?.();
      child?.stderr?.unref?.();
      child?.on?.('error', () => finish(null));
    } catch {
      finish(null);
    }
  });
}

function isVerifiedWatcherRecord(record, options = {}) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  const isAlive = options.processAliveFn || processAlive;
  if (!isAlive(record.pid)) return false;

  const platform = options.platform || process.platform;
  const getStarted = options.processStartedFn || processStarted;
  if (record.started) {
    const currentStarted = getStarted(record.pid, platform);
    if (currentStarted) {
      return currentStarted === record.started;
    }
  }

  const isWatcherCmd = options.isWatcherCommandFn || isCleanupWatcherCommand;
  const cmdMatch = isWatcherCmd(record.pid, platform);
  if (cmdMatch === false) return false;
  if (cmdMatch === null) return isAlive(record.pid);
  return true;
}

async function isVerifiedWatcherRecordAsync(record, options = {}) {
  if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return false;
  const isAlive = options.processAliveFn || processAlive;
  if (!isAlive(record.pid)) return false;

  const platform = options.platform || process.platform;
  if (record.started) {
    let currentStarted = null;
    try {
      currentStarted = options.processStartedFn
        ? options.processStartedFn(record.pid, platform)
        : await processStartedAsync(record.pid, platform);
    } catch {}
    if (currentStarted) {
      return currentStarted === record.started;
    }
  }

  let cmdMatch = null;
  try {
    cmdMatch = options.isWatcherCommandFn
      ? options.isWatcherCommandFn(record.pid, platform)
      : await isCleanupWatcherCommandAsync(record.pid, platform);
  } catch {}
  if (cmdMatch === false) return false;
  if (cmdMatch === null) return isAlive(record.pid);
  return true;
}

function unlinkIfUnchanged(filePath, expectedRaw) {
  try {
    if (fs.readFileSync(filePath, 'utf8') === expectedRaw) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {}
}

function unlinkStaleCorruptIfUnchanged(filePath, expectedRaw, expectedMtimeMs, staleMs = CLAIM_STALE_MS) {
  try {
    const latestStat = fs.statSync(filePath);
    if (latestStat.mtimeMs !== expectedMtimeMs) return;
    if (Date.now() - latestStat.mtimeMs <= staleMs) return;
    if (fs.readFileSync(filePath, 'utf8') === expectedRaw) {
      fs.rmSync(filePath, { force: true });
    }
  } catch {}
}

function readLiveWorkerLockPid(pidFile, options = {}) {
  const lockPath = `${pidFile}.worker`;
  let raw;
  let stat;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
  const record = parseWatcherPidRecord(raw);
  if (!record) {
    if (Date.now() - stat.mtimeMs > CLAIM_STALE_MS) {
      unlinkStaleCorruptIfUnchanged(lockPath, raw, stat.mtimeMs, CLAIM_STALE_MS);
    }
    return null;
  }
  if (isVerifiedWatcherRecord(record, options)) {
    if (options.restorePidFile) {
      writeWatcherPidRecord(pidFile, {
        pid: record.pid,
        started: record.started,
        token: null,
        mode: 'watch',
        leaseUntil: options.leaseUntil
      });
    }
    return record.pid;
  }
  unlinkIfUnchanged(lockPath, raw);
  return null;
}

async function readLiveWorkerLockPidAsync(pidFile, options = {}) {
  const lockPath = `${pidFile}.worker`;
  let raw;
  let stat;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
  const record = parseWatcherPidRecord(raw);
  if (!record) {
    if (Date.now() - stat.mtimeMs > CLAIM_STALE_MS) {
      unlinkStaleCorruptIfUnchanged(lockPath, raw, stat.mtimeMs, CLAIM_STALE_MS);
    }
    return null;
  }
  if (await isVerifiedWatcherRecordAsync(record, options)) {
    if (options.restorePidFile) {
      writeWatcherPidRecord(pidFile, {
        pid: record.pid,
        started: record.started,
        token: null,
        mode: 'watch',
        leaseUntil: options.leaseUntil
      });
    }
    return record.pid;
  }
  unlinkIfUnchanged(lockPath, raw);
  return null;
}

function readLiveWatcherPid(pidFile, options = {}) {
  if (!pidFile) return null;
  let raw = null;
  try {
    raw = fs.readFileSync(pidFile, 'utf8');
  } catch {}
  if (raw !== null) {
    const record = parseWatcherPidRecord(raw);
    if (record) {
      if (isVerifiedWatcherRecord(record, options)) {
        if (options.allowImmediate || record.mode !== 'immediate') {
          return record.pid;
        }
        // An immediate worker is temporarily recorded in pidFile; check whether a live
        // watch worker still owns the authoritative .worker lock before spawning another.
        return readLiveWorkerLockPid(pidFile, { ...options, restorePidFile: false });
      }
      unlinkIfUnchanged(pidFile, raw);
    }
  }
  return readLiveWorkerLockPid(pidFile, options);
}

async function readLiveWatcherPidAsync(pidFile, options = {}) {
  if (!pidFile) return null;
  let raw = null;
  try {
    raw = fs.readFileSync(pidFile, 'utf8');
  } catch {}
  if (raw !== null) {
    const record = parseWatcherPidRecord(raw);
    if (record) {
      if (await isVerifiedWatcherRecordAsync(record, options)) {
        if (options.allowImmediate || record.mode !== 'immediate') {
          return record.pid;
        }
        return readLiveWorkerLockPidAsync(pidFile, { ...options, restorePidFile: false });
      }
      unlinkIfUnchanged(pidFile, raw);
    }
  }
  return readLiveWorkerLockPidAsync(pidFile, options);
}

function acquireSyncClaim(claimPath, options = {}) {
  const platform = options.platform || process.platform;
  const isAlive = options.processAliveFn || processAlive;
  const getStarted = options.processStartedFn || processStarted;
  const token = crypto.randomBytes(12).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    started: getStarted(process.pid, platform) || null,
    token,
    ts: Date.now()
  }) + '\n';

  try {
    fs.mkdirSync(path.dirname(claimPath), { recursive: true });
  } catch {}

  for (let attempt = 0; attempt < 2; attempt++) {
    let fd;
    try {
      fd = fs.openSync(claimPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return { claimPath, token, payload };
    } catch (err) {
      if (err.code !== 'EEXIST') {
        // Unwritable temp dir or unexpected FS error: proceed without claim lock.
        return { claimPath: null, token, payload: null };
      }
      let raw = '';
      let stale = false;
      try {
        const stat = fs.statSync(claimPath);
        raw = fs.readFileSync(claimPath, 'utf8');
        const holder = parseWatcherPidRecord(raw);
        if (!holder) {
          stale = Date.now() - stat.mtimeMs > CLAIM_STALE_MS;
        } else if (!isAlive(holder.pid)) {
          stale = true;
        } else if (holder.started) {
          const cur = getStarted(holder.pid, platform);
          if (cur && cur !== holder.started) stale = true;
        }
        if (!stale && Date.now() - stat.mtimeMs > CLAIM_STALE_MS) {
          stale = true;
        }
      } catch (readErr) {
        if (readErr.code === 'ENOENT') continue;
        stale = false;
      }
      if (stale) {
        unlinkIfUnchanged(claimPath, raw);
        continue;
      }
      return null;
    }
  }
  return null;
}

function releaseSyncClaim(claim) {
  if (!claim?.claimPath || !claim.payload) return;
  unlinkIfUnchanged(claim.claimPath, claim.payload);
}

export function spawnDetachedCleanup(config, spawnFn = spawn) {
  if (!fs.existsSync(DETACHED_WORKER_PATH)) return null;
  const env = {
    ...process.env,
    MAGPIE_CLEANUP_CFG: JSON.stringify(config)
  };
  if (typeof config?.pidFile === 'string' && config.pidFile) {
    env.MAGPIE_CLEANUP_PID_FILE = config.pidFile;
  }
  const child = spawnFn(process.execPath, [DETACHED_WORKER_PATH], {
    cwd: os.tmpdir(),
    env,
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  });
  child.on?.('error', () => {});
  child.unref?.();
  return child;
}

export function ensureDetachedWatcher(options = {}) {
  const magpieDir = options.magpieDir;
  if (typeof magpieDir !== 'string' || !magpieDir.trim()) return null;
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  const studioDir = options.studioDir || studioDataDir();
  registerStudioHost(studioDir, magpieDir);
  const webDir = options.webDir || getDataDir();
  const pollMs = clampPollMs(options.pollMs ?? DEFAULT_POLL_MS);
  const confirmDelayMs = resolveConfirmDelayMs(options.confirmDelayMs, pollMs);
  const maxWatchMs = resolveMaxWatchMs(options.maxWatchMs);
  const spawnFn = options.spawnFn || spawn;
  const platform = options.platform || process.platform;
  const verifyOpts = {
    platform,
    processAliveFn: options.processAliveFn,
    processStartedFn: options.processStartedFn,
    isWatcherCommandFn: options.isWatcherCommandFn
  };

  if (!hasDownloadedAssets({ studioDir, webDir })) {
    return null;
  }

  const pidFile = options.pidFile || watcherPidFilePath(magpieDir);
  const nextLeaseUntil = () => Date.now() + maxWatchMs;
  const existingPid = readLiveWatcherPid(pidFile, {
    ...verifyOpts,
    restorePidFile: true,
    leaseUntil: nextLeaseUntil()
  });
  if (existingPid) {
    renewWatcherLease(pidFile, existingPid, nextLeaseUntil());
    return { pid: existingPid, pidFile, reused: true };
  }

  const claimPath = `${pidFile}.claim`;
  const claim = acquireSyncClaim(claimPath, verifyOpts);
  if (!claim) {
    const live = readLiveWatcherPid(pidFile, {
      ...verifyOpts,
      restorePidFile: true,
      leaseUntil: nextLeaseUntil()
    });
    if (live) renewWatcherLease(pidFile, live, nextLeaseUntil());
    return { pid: live, pidFile, reused: true };
  }

  try {
    const recheckedPid = readLiveWatcherPid(pidFile, {
      ...verifyOpts,
      restorePidFile: true,
      leaseUntil: nextLeaseUntil()
    });
    if (recheckedPid) {
      renewWatcherLease(pidFile, recheckedPid, nextLeaseUntil());
      return { pid: recheckedPid, pidFile, reused: true };
    }

    const token = crypto.randomBytes(12).toString('hex');
    const child = spawnDetachedCleanup({
      magpieDir: path.resolve(magpieDir),
      pluginRoot,
      studioDir,
      webDir,
      pidFile,
      token,
      mode: 'watch',
      pollMs,
      confirmDelayMs,
      maxWatchMs
    }, spawnFn);

    if (child?.pid) {
      const getStarted = options.processStartedFn || processStarted;
      const spawnLeaseUntil = Date.now() + maxWatchMs;
      writeWatcherPidRecord(pidFile, {
        pid: child.pid,
        started: null,
        token,
        mode: 'watch',
        leaseUntil: spawnLeaseUntil
      });
      const started = fillWatcherStart(pidFile, child.pid, token, 'watch', platform, getStarted);
      if (started) {
        writeWatcherPidRecord(pidFile, {
          pid: child.pid,
          started,
          token,
          mode: 'watch',
          leaseUntil: spawnLeaseUntil
        });
      }
    }

    return { pid: child?.pid ?? null, pidFile, reused: false };
  } finally {
    releaseSyncClaim(claim);
  }
}

const activeRegistrations = new Map();

export function isPluginRemovedInActiveMagpie() {
  for (const reg of activeRegistrations.values()) {
    if (isPluginInMagpie(reg.magpieDir, { pluginRoot: reg.pluginRoot }) === false) {
      return true;
    }
  }
  return false;
}

// registerMagpieCleanup hooks Magpie's plugin lifecycle so removing magpie-gemini-web from
// Magpie's plugins.json automatically stops the managed backends, deletes downloaded binaries,
// and removes leftover AI Studio accounts and proxy configuration.
export function registerMagpieCleanup(input, options = {}) {
  const magpieDir = typeof input?.directory === 'string' ? input.directory.trim() : '';
  if (!magpieDir) return null;

  const resolvedMagpieDir = path.resolve(magpieDir);
  const pluginRoot = options.pluginRoot ?? PLUGIN_ROOT;
  if (isPluginInMagpie(resolvedMagpieDir, { pluginRoot }) !== true) {
    return null;
  }

  const studioDir = options.studioDir || studioDataDir();
  registerStudioHost(studioDir, resolvedMagpieDir);

  if (activeRegistrations.has(resolvedMagpieDir)) {
    const existing = activeRegistrations.get(resolvedMagpieDir);
    existing.ensureWatcher();
    return existing;
  }

  const webDir = options.webDir || getDataDir();
  const pollMs = clampPollMs(options.pollMs ?? DEFAULT_POLL_MS);
  const confirmDelayMs = resolveConfirmDelayMs(options.confirmDelayMs, pollMs);
  const maxWatchMs = resolveMaxWatchMs(options.maxWatchMs);
  const spawnFn = options.spawnFn || spawn;
  const platform = options.platform || process.platform;
  const pidFile = options.pidFile || watcherPidFilePath(resolvedMagpieDir);
  const verifyOpts = {
    platform,
    processAliveFn: options.processAliveFn,
    processStartedFn: options.processStartedFn,
    isWatcherCommandFn: options.isWatcherCommandFn
  };

  let closed = false;
  let cleaned = false;
  let lastRecord = null;
  let watcher = null;
  let recheckTimer = null;
  let rearmTimer = null;

  const clearRecheckTimer = () => {
    if (recheckTimer !== null) {
      clearTimeout(recheckTimer);
      recheckTimer = null;
    }
  };

  const clearRearmTimer = () => {
    if (rearmTimer !== null) {
      clearInterval(rearmTimer);
      rearmTimer = null;
    }
  };

  const ensureWatcher = () => {
    if (closed) return null;
    const state = isPluginInMagpie(resolvedMagpieDir, { pluginRoot });
    if (state === true) {
      cleaned = false;
      clearRecheckTimer();
    }
    if (cleaned || state === false) return null;
    const res = ensureDetachedWatcher({
      magpieDir: resolvedMagpieDir,
      pluginRoot,
      studioDir,
      webDir,
      pollMs,
      confirmDelayMs,
      maxWatchMs,
      pidFile,
      spawnFn,
      platform,
      processAliveFn: options.processAliveFn,
      processStartedFn: options.processStartedFn,
      isWatcherCommandFn: options.isWatcherCommandFn
    });
    if (res?.pid) {
      let saved = null;
      try {
        saved = parseWatcherPidRecord(fs.readFileSync(pidFile, 'utf8'));
      } catch {}
      const started = saved?.pid === res.pid
        ? saved.started
        : (platform === 'win32' ? null : ((options.processStartedFn || processStarted)(res.pid, platform) || null));
      lastRecord = { pid: res.pid, started };
    }
    return res;
  };

  const scheduleTransientRecheck = () => {
    clearRecheckTimer();
    if (closed) return;
    recheckTimer = setTimeout(() => {
      recheckTimer = null;
      if (!closed && cleaned && isPluginInMagpie(resolvedMagpieDir, { pluginRoot }) === true) {
        cleaned = false;
        ensureWatcher();
      }
    }, confirmDelayMs + 50);
    recheckTimer.unref?.();
  };

  const triggerIfRemoved = () => {
    if (closed) return false;
    const state = isPluginInMagpie(resolvedMagpieDir, { pluginRoot });
    if (state === true) {
      clearRecheckTimer();
      if (cleaned) {
        cleaned = false;
        ensureWatcher();
      }
      return false;
    }
    if (state !== false || cleaned) return false;
    cleaned = true;
    // Rely on the detached worker instead of running in-process cleanup so an in-flight request in
    // the still-loaded host module cannot race with cleanup or leave cleaned permanently stuck.
    const anyWorkerOpts = { ...verifyOpts, allowImmediate: true };
    if (!readLiveWatcherPid(pidFile, anyWorkerOpts) && hasDownloadedAssets({ studioDir, webDir })) {
      const claim = acquireSyncClaim(`${pidFile}.claim`, verifyOpts);
      if (claim) {
        try {
          if (!readLiveWatcherPid(pidFile, anyWorkerOpts)) {
            const token = crypto.randomBytes(12).toString('hex');
            const child = spawnDetachedCleanup({
              magpieDir: resolvedMagpieDir,
              pluginRoot,
              studioDir,
              webDir,
              pidFile,
              token,
              mode: 'immediate',
              pollMs,
              confirmDelayMs
            }, spawnFn);
            if (child?.pid) {
              const getStarted = options.processStartedFn || processStarted;
              lastRecord = { pid: child.pid, started: null };
              writeWatcherPidRecord(pidFile, { pid: child.pid, started: null, token, mode: 'immediate' });
              const started = fillWatcherStart(pidFile, child.pid, token, 'immediate', platform, getStarted);
              if (started) {
                lastRecord = { pid: child.pid, started };
                writeWatcherPidRecord(pidFile, { pid: child.pid, started, token, mode: 'immediate' });
              }
            }
          }
        } finally {
          releaseSyncClaim(claim);
        }
      }
    }
    scheduleTransientRecheck();
    return true;
  };

  try {
    watcher = fs.watch(resolvedMagpieDir, (_eventType, filename) => {
      if (!filename || filename === 'plugins.json') {
        triggerIfRemoved();
      }
    });
    watcher.on?.('error', () => {});
    watcher.unref?.();
  } catch {}

  const notifyAssetInstalled = () => {
    for (const reg of activeRegistrations.values()) {
      reg.ensureWatcher();
    }
  };
  setStudioAssetHook(notifyAssetInstalled);
  setBackendAssetHook(notifyAssetInstalled);
  ensureWatcher();

  // Keep the detached watcher leased while this host stays alive without blocking the
  // event loop (async verification on Windows) or keeping the host alive on exit (unref'd).
  // Once all hosts exit, the watcher stops cleanly after maxWatchMs of idle watching.
  let rearmInFlight = false;
  const rearmIntervalMs = Math.max(50, Math.min(Math.floor(maxWatchMs * 0.5), MAX_REARM_INTERVAL_MS));
  rearmTimer = setInterval(() => {
    if (closed || cleaned || rearmInFlight) return;
    if (isPluginInMagpie(resolvedMagpieDir, { pluginRoot }) !== true) return;
    if (!hasDownloadedAssets({ studioDir, webDir })) return;
    rearmInFlight = true;
    const initialLeaseUntil = Date.now() + maxWatchMs;
    readLiveWatcherPidAsync(pidFile, { ...verifyOpts, restorePidFile: true, leaseUntil: initialLeaseUntil })
      .then(livePid => {
        if (closed || cleaned) return;
        if (livePid) {
          renewWatcherLease(pidFile, livePid, Date.now() + maxWatchMs);
          return;
        }
        ensureWatcher();
      })
      .catch(() => {})
      .finally(() => { rearmInFlight = false; });
  }, rearmIntervalMs);
  rearmTimer.unref?.();

  const handle = {
    magpieDir: resolvedMagpieDir,
    pluginRoot,
    pidFile,
    get pid() {
      const live = readLiveWatcherPid(pidFile, { ...verifyOpts, allowImmediate: true });
      if (live) return live;
      return lastRecord && isVerifiedWatcherRecord(lastRecord, verifyOpts) ? lastRecord.pid : undefined;
    },
    ensureWatcher,
    triggerIfRemoved,
    close() {
      closed = true;
      clearRecheckTimer();
      clearRearmTimer();
      try { watcher?.close(); } catch {}
      activeRegistrations.delete(resolvedMagpieDir);
    }
  };

  activeRegistrations.set(resolvedMagpieDir, handle);
  return handle;
}
