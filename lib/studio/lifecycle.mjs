import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { processAlive } from '../proc.mjs';
import { t } from '../i18n.mjs';
import {
  CAMOUFOX_EXECUTABLES,
  studioDataDir,
  computeFileHash,
  studioCommand,
  withBackendLog,
  rotateLog,
  removePackage,
  removeOtherArchives,
  isStudioStagingEntry,
  isCamoufoxRuntimeEntry,
  forceRemovePath,
  sleep,
  singleFlight,
  writeFileAtomic
} from './fs-util.mjs';
import {
  ENV_KEY_SET,
  PROXY_ENV,
  PROXY_ENV_SET,
  readStudioConfig,
  binaryPath,
  binaryPathForConfig,
  validateStudioBinary,
  ensureStudioConfig,
  readStudioEnv,
  saveStudioProxy,
  serviceEnv,
  newConfigPort,
  ensurePreviewPort,
  studioConnection,
  localStudio,
  studioAutoUpdates,
  writablePackage,
  needsRoutingSeed,
  pluginProxy,
  proxyList
} from './config.mjs';
import { applyMagpieStudioProxy } from './proxy-sync.mjs';
import {
  LAUNCH_RECORD,
  verifyProcessIdentity,
  studioProcessPids,
  studioListenerPids,
  recordedPid,
  writePidFile,
  writeLaunchRecord,
  studioAuthArg,
  belongsToStudio,
  verifiedStudioPid,
  assertStudioExited,
  terminateVerifiedPids,
  withLock
} from './process.mjs';
import {
  clearAdminSessions,
  studioAdmin,
  checkStudioHealth,
  settle,
  portTaken,
  notResponding
} from './admin.mjs';
import {
  needsSignIn,
  noUsableAccountCounters,
  isEnableAccountRefusal,
  accountUsability
} from './account-state.mjs';
import {
  setSetupStep,
  clearSetupStep,
  installStudioFiles,
  swapPackageAtomically
} from './install.mjs';
import { BREAKAWAY_LEFTOVERS, clearBreakawayFiles, startManagedStudioProcess } from './win-breakaway.mjs';

const inFlightStarts = new Map();
const inFlightReady = new Map();

// Locals whose readiness check found every account turned off, or could not read the account
// list and kept that counter heuristic. A model refresh keeps the list Magpie already has
// instead of asking a generation service that will not start. Restricted and region-blocked
// accounts are not recorded here: their own errors are reported.
const accountsDisabledLocals = new WeakSet();

export function studioAccountsDisabled(local) {
  return !!local && accountsDisabledLocals.has(local);
}

async function readAccountUsability(local, fetchFn) {
  try {
    const res = await studioAdmin(local, 'GET', '/api/accounts', null, { fetchFn, timeoutMs: 3000 });
    if (!Array.isArray(res?.accounts)) return { kind: 'unlisted', message: '' };
    return accountUsability(res.accounts);
  } catch {
    return { kind: 'unlisted', message: '' };
  }
}

// explainEnableRefusal replaces "请先启用一个可用账户" unless the account list shows that every
// account is actually turned off. A turned-off pool stays quiet, matching a model refresh that
// must not log that sentence.
async function explainEnableRefusal(local, fetchFn) {
  const report = await readAccountUsability(local, fetchFn);
  if (report.kind === 'disabled') return { quiet: true };
  if (report.message) return { quiet: false, message: report.message };
  return {
    quiet: false,
    message: t(
      'AI Studio cannot start generation, and the status and error of each account could not be read. Check each account on the admin page.',
      'AI Studio 无法开始生成，且没有读到各账号的状态和错误。请在账号管理页查看每个账号的状态。'
    )
  };
}

async function handleNoUsableAccounts(local, status, fetchFn) {
  const report = await readAccountUsability(local, fetchFn);
  if (report.kind === 'blocked') throw new Error(report.message);
  // A list that still has a ready, busy, or cooling account is not the all-disabled case.
  // An unreadable list keeps the quiet path: model refresh must not throw the enable refusal.
  if (report.kind !== 'serving') {
    accountsDisabledLocals.add(local);
    if (!status.running) return true;
  }
  return false;
}

// readyStudio waits until the service takes generation requests, starting it when stopped.
// Once it is RUNNING it takes them: with no account ready, the backend answers each request
// saying why, so there is nothing to wait for. A STOPPED service whose every account is
// turned off refuses to start and never becomes RUNNING. The same four counters are also
// zero when every account is signed in but restricted, verification-required, or region
// blocked, so that case is read from the account list and reported. A launch already in
// progress can report those counters before an account is ready, so that one is still waited out.
async function readyStudio(local, initial, options = {}) {
  const fetchFn = options.fetchFn || globalThis.fetch;
  let status = initial;
  if (noUsableAccountCounters(status.accounts) && (status.running || status.state === 'STOPPED')) {
    if (await handleNoUsableAccounts(local, status, fetchFn)) return local;
  }
  if (status.running || status.accounts.total === 0) return local;
  let pollImmediately = false;
  let polled = false;
  if (status.state === 'STOPPED' && !needsSignIn(status.accounts)) {
    try {
      await studioAdmin(local, 'POST', '/api/control/start', null, { fetchFn, timeoutMs: 180000 });
      pollImmediately = true;
    } catch (err) {
      if (!isEnableAccountRefusal(err)) throw err;
      const explained = await explainEnableRefusal(local, fetchFn);
      if (explained.quiet) {
        accountsDisabledLocals.add(local);
        return local;
      }
      throw new Error(explained.message);
    }
  }
  const deadline = Date.now() + (options.generationTimeoutMs ?? 120000);
  for (;;) {
    if (status.running) {
      if (noUsableAccountCounters(status.accounts)) {
        await handleNoUsableAccounts(local, status, fetchFn);
      }
      return local;
    }
    if (needsSignIn(status.accounts)) {
      throw new Error(t(
        `AI Studio cannot start: its Google accounts need to sign in again (${status.accounts.auth_required} of ${status.accounts.total}). In Magpie, sign in to Google AI Studio with "Add an account and connect (recommended)" and choose the account, or run: ${studioCommand('relogin', { dataDir: local.dataDir })}`,
        `AI Studio 无法启动：其中的 Google 账号需要重新登录（${status.accounts.auth_required} / ${status.accounts.total}）。请在 Magpie 里登录 Google AI Studio，选「添加账号并连接（推荐）」并选择该账号，或运行：${studioCommand('relogin', { dataDir: local.dataDir })}`
      ));
    }
    if (polled && status.state === 'STOPPED' && noUsableAccountCounters(status.accounts)) {
      if (await handleNoUsableAccounts(local, status, fetchFn)) return local;
    }
    if (Date.now() >= deadline) {
      throw new Error(`AI Studio generation did not become ready (state ${status.state}, ${status.accounts.ready ?? 0}/${status.accounts.total} accounts ready); see ${path.join(local.dataDir, 'backend.log')}`);
    }
    if (pollImmediately) {
      pollImmediately = false;
    } else {
      await sleep(Math.min(250, Math.max(1, deadline - Date.now())));
    }
    const h = await checkStudioHealth(local, fetchFn);
    if (h.state === 'unresponsive') continue;
    if (h.state !== 'up') throw new Error('AI Studio became unavailable while starting');
    status = h.status;
    polled = true;
  }
}

function startupExitError(code, signal, logPath, platform) {
  let message = `AIStudio2API exited during startup (${signal || code}); see ${logPath}`;
  if (platform === 'win32' && !signal && Number(code) === 0) {
    message += '. On Windows the official desktop build exits immediately when another AIStudio2API instance is already running';
  }
  return withBackendLog(new Error(message), logPath);
}

async function seedRunningStudioRouting(local, dataDir, options, fetchFn) {
  const seed = needsRoutingSeed(dataDir, options);
  if (!seed) return;
  try {
    const current = await studioAdmin(local, 'GET', '/api/config', null, { fetchFn, timeoutMs: 3000 });
    if (current && typeof current === 'object') {
      const next = { ...current };
      let changed = false;
      if (seed.seedOrder && !String(current.account_order || '').trim()) {
        next.account_order = seed.seedOrder;
        changed = true;
      }
      if (seed.seedModels && !String(current.model_accounts || '').trim()) {
        next.model_accounts = seed.seedModels;
        changed = true;
      }
      if (changed) {
        await studioAdmin(local, 'PUT', '/api/config', next, { fetchFn, timeoutMs: 3000 });
      }
      return;
    }
  } catch {
    // Fall back to .env sync below when the running listener is a test stub without /api/config.
  }
  ensureStudioConfig(dataDir, options.proxy, {
    accountOrder: options.accountOrder,
    modelAccounts: options.modelAccounts
  });
}

// ensureStudio makes sure the service is installed and running, and, unless managementOnly,
// that it takes generation requests. options.proxy is a proxy it is started with over the saved
// one (studio.proxy); options.savedProxy is one saved as the service's own before it starts, as
// the admin page saves one. Callers share one start of the service and one wait for
// it to take requests; a managementOnly caller doesn't wait for the latter.
export async function ensureStudio(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  const { local, status } = await singleFlight(inFlightStarts, dataDir,
    () => launchStudio({ ...options, dataDir }).finally(() => clearSetupStep(dataDir)));
  if (options.managementOnly) return local;
  return singleFlight(inFlightReady, dataDir, () => readyStudio(local, status, options));
}

async function syncManagedStudioProxy(options, { serviceUp = false, local = null } = {}) {
  if (!options.magpieDir) return { owned: false, changed: false };
  return applyMagpieStudioProxy({
    dataDir: options.dataDir,
    magpieDir: options.magpieDir,
    magpieAccount: options.magpieAccount,
    proxy: options.proxy,
    platform: options.platform,
    fetchFn: options.fetchFn,
    signal: options.signal,
    local,
    serviceUp
  });
}

async function runningProxyDiffers(local, fetchFn) {
  let saved = '';
  try {
    saved = proxyList(readStudioEnv(local.dataDir).PROXY).join(',');
  } catch {}
  try {
    const cfg = await studioAdmin(local, 'GET', '/api/config', null, { fetchFn, timeoutMs: 3000 });
    return proxyList(cfg?.proxy).join(',') !== saved;
  } catch {
    return false;
  }
}

async function magpieProxyNeedsRestart(local, applied, fetchFn) {
  if (!applied?.owned || local?.backendMode === 'user') return false;
  if (applied.envChanged || applied.accountsChanged) return true;
  return runningProxyDiffers(local, fetchFn);
}

// launchStudio installs the official CLI only when the default executable is absent, and
// returns how to reach it with the status it last reported.
async function launchStudio(options) {
  const { dataDir } = options;
  const platform = options.platform || process.platform;
  const fetchFn = options.fetchFn || globalThis.fetch;

  const local = localStudio({ dataDir, platform });
  if (local) {
    const health = await checkStudioHealth(local, fetchFn);
    if (health.state === 'up') {
      const applied = await syncManagedStudioProxy(options, { serviceUp: true, local });
      const restart = await magpieProxyNeedsRestart(local, applied, fetchFn);
      if (!restart && !needsRoutingSeed(dataDir, options)) {
        writablePackage(dataDir, platform, { backend: local.backendMode === 'user' ? { mode: 'user' } : undefined });
        return { local, status: health.status };
      }
    }
    if (health.state === 'foreign') throw portTaken(local);
  }

  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return withLock(dataDir, () => launchLockedStudio(options));
}

// The caller holds the setup lock, including through automatic-update rollback.
async function launchLockedStudio(options) {
  const { dataDir } = options;
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const spawnFn = options.spawnFn || spawn;
  const startTimeoutMs = options.startTimeoutMs ?? 60000;

  let existingConfig = null;
  let existingBin = null;
  let local = null;
  // Validate existing config before touching binaries, reusing the single parsed read.
  const configPath = path.join(dataDir, 'config.json');
  if (fs.existsSync(configPath)) {
    existingConfig = readStudioConfig(dataDir);
    existingBin = binaryPathForConfig(dataDir, existingConfig, platform);
    if (existingConfig.backend || fs.existsSync(existingBin)) {
      local = studioConnection(existingConfig, dataDir, platform, existingBin);
    }
  }
  if (local) {
    const health = await settle(local, await checkStudioHealth(local, fetchFn), fetchFn, options.unresponsiveTimeoutMs ?? 10000);
    if (health.state === 'up') {
      const applied = await syncManagedStudioProxy(options, { serviceUp: true, local });
      if (await magpieProxyNeedsRestart(local, applied, fetchFn)) {
        const stopped = await stopStudio({ dataDir, platform, fetchFn });
        if (!stopped.stopped) {
          throw new Error(stopped.reported || 'Could not restart AI Studio to apply the Magpie proxy');
        }
      } else {
        await seedRunningStudioRouting(local, dataDir, options, fetchFn);
        writablePackage(dataDir, platform, existingConfig);
        return { local, status: health.status };
      }
    } else {
      if (health.state === 'foreign') throw portTaken(local);
      if (health.state === 'unresponsive') throw notResponding(local, health);
    }
  }
  assertStudioExited(dataDir, platform, existingConfig, existingBin ?? undefined);

  const userManaged = existingConfig?.backend?.mode === 'user';
  let binPath = existingBin ?? binaryPathForConfig(dataDir, existingConfig, platform);
  if (userManaged) validateStudioBinary(binPath, { dataDir, platform });
  if (!userManaged && !fs.existsSync(binPath)) {
    const installedLocal = await installStudioFiles({
      dataDir,
      platform,
      arch,
      fetchFn,
      archivePath: options.archivePath,
      version: options.version,
      proxy: options.proxy ?? options.savedProxy,
      preferredPort: options.preferredPort,
      accountOrder: options.accountOrder,
      modelAccounts: options.modelAccounts
    });
    if (installedLocal) binPath = installedLocal.binaryPath;
  }

  const config = ensureStudioConfig(dataDir, options.proxy, {
    port: await newConfigPort(dataDir, options),
    accountOrder: options.accountOrder,
    modelAccounts: options.modelAccounts
  });
  const applied = await syncManagedStudioProxy(options, { serviceUp: false });
  let savedEnv = options.savedProxy !== undefined && !pluginProxy(options.proxy) && !applied.owned
    ? saveStudioProxy(dataDir, options.savedProxy)
    : readStudioEnv(dataDir);

  binPath = binaryPathForConfig(dataDir, config, platform);
  if (!config.backend && !fs.existsSync(binPath)) {
    throw new Error(`Invalid AI Studio configuration in ${dataDir}`);
  }
  local = studioConnection(config, dataDir, platform, binPath);

  const health = await checkStudioHealth(local, fetchFn);
  if (health.state === 'up') return { local, status: health.status };
  if (health.state === 'foreign') throw portTaken(local);
  if (health.state !== 'down') throw notResponding(local, health);
  assertStudioExited(dataDir, platform, config, binPath);
  savedEnv = await ensurePreviewPort(dataDir, config.port, savedEnv);
  writablePackage(dataDir, platform, config);

  // Clean environment: no host AISTUDIO_* or WAA_* vars, nor any of upstream's settings, which
  // would hide the ones saved in .env
  const cleanEnv = {};
  const savedKeys = new Set(Object.keys(savedEnv).map(k => k.toUpperCase()));
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (!upper.startsWith('AISTUDIO_') && !upper.startsWith('WAA_') && upper !== 'AI_STUDIO_GITHUB_TOKEN' &&
        !ENV_KEY_SET.has(upper) && !savedKeys.has(upper) && !PROXY_ENV_SET.has(upper)) {
      cleanEnv[k] = v;
    }
  }
  // Nor a proxy of the starter's: the service outlives Magpie, whose plugin host gives a program it
  // starts with none of these the proxy of the request it starts in, or Magpie's own, which may be
  // gone by the time the service uses it. Empty ones keep the host from adding its own.
  for (const k of PROXY_ENV) cleanEnv[k] = '';
  Object.assign(cleanEnv, serviceEnv(dataDir, config, { proxy: options.proxy }));

  setSetupStep(dataDir, { step: 'start' });
  const logPath = path.join(dataDir, 'backend.log');
  rotateLog(logPath);
  let launchError;
  const args = ['-open-ui=false', studioAuthArg(dataDir)];
  const child = await startManagedStudioProcess({
    binPath,
    args,
    dataDir,
    env: cleanEnv,
    logPath,
    platform,
    spawnFn,
    proxy: options.proxy,
    cimLaunchFn: options.cimLaunchFn,
    pidWaitMs: options.pidWaitMs
  });
  const clearChildPid = () => {
    if (child.pid && recordedPid(dataDir) === child.pid) {
      try { fs.rmSync(path.join(dataDir, 'backend.pid'), { force: true }); } catch {}
    }
  };
  child.on?.('error', err => { launchError = err; clearChildPid(); });
  child.on?.('exit', (code, signal) => {
    launchError = startupExitError(code, signal, logPath, platform);
    clearChildPid();
  });
  if (child.pid) {
    writePidFile(dataDir, child.pid);
    writeLaunchRecord(dataDir, child.pid, options.proxy, platform, binPath);
  }
  child.unref?.();

  // The service can answer with errors while it starts: only 'up' ends the wait.
  const deadline = Date.now() + startTimeoutMs;
  let replacementDeadline;
  while (Date.now() < deadline) {
    const h = await checkStudioHealth(local, fetchFn);
    if (h.state === 'up') {
      const recorded = recordedPid(dataDir);
      if (launchError || !processAlive(recorded)) {
        const replacement = verifiedStudioPid(dataDir, platform, config, binPath);
        if (replacement) {
          writePidFile(dataDir, replacement);
          writeLaunchRecord(dataDir, replacement, options.proxy, platform, binPath);
        }
      }
      return { local, status: h.status };
    }
    if (h.state === 'foreign') throw portTaken(local);
    if (!launchError && child.breakaway && child.pid && !processAlive(child.pid)) {
      launchError = startupExitError('unknown', null, logPath, platform);
    }
    if (launchError) {
      // Windows updater relaunch starts a new PID and lets the original process exit 0.
      const replacement = verifiedStudioPid(dataDir, platform, config, binPath);
      if (replacement) {
        launchError = undefined;
        replacementDeadline = undefined;
        writePidFile(dataDir, replacement);
        writeLaunchRecord(dataDir, replacement, options.proxy, platform, binPath);
        continue;
      }
      if (platform === 'win32') {
        replacementDeadline ??= Math.min(deadline, Date.now() + 2000);
        if (Date.now() < replacementDeadline) {
          await sleep(250);
          continue;
        }
      }
      throw withBackendLog(launchError, logPath);
    }
    await sleep(250);
  }
  throw withBackendLog(new Error(`AI Studio service did not start within ${Math.round(startTimeoutMs / 1000)}s; see ${logPath}`), logPath);
}

export async function stopStudio(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  const platform = options.platform || process.platform;
  const fetchFn = options.fetchFn || globalThis.fetch;
  const pidFile = path.join(dataDir, 'backend.pid');

  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error('Cannot stop: missing configuration in data directory');
  }
  let config;
  let local;
  try {
    config = readStudioConfig(dataDir);
    if (!config) throw new Error('invalid config');
    // During replacement the executable pathname can be absent while its old image is live.
    local = studioConnection(config, dataDir, platform);
  } catch {
    throw new Error('Cannot stop: invalid configuration in data directory');
  }

  let health = await checkStudioHealth(local, fetchFn);
  if (health.state === 'foreign') {
    throw new Error(`Cannot stop unknown or foreign process listening on port ${local.port}`);
  }

  let pid = recordedPid(dataDir);
  const bin = local.binaryPath;
  const trackedAlive = processAlive(pid);
  const trackedIdentity = trackedAlive ? verifyProcessIdentity(pid, bin, platform) : false;
  const trackedScope = trackedAlive ? belongsToStudio(pid, dataDir, platform, config, bin) : false;
  let alive = trackedAlive && trackedIdentity === true && trackedScope === true;
  if (trackedAlive && trackedIdentity !== false && trackedScope !== false && !alive) {
    return { stopped: false, reported: `Cannot inspect AI Studio process ${pid} safely. Its PID record was kept. Check process-inspection permissions, wait for the update to finish, then retry: ${studioCommand('stop', { dataDir })}` };
  }
  let discoveryError;
  let discovered = [];
  if (!alive) {
    fs.rmSync(pidFile, { force: true });
    // Upstream's Windows updater starts a new PID. Recover only an executable
    // at this installation's exact path; never signal a port owner by name alone.
    try {
      let candidates;
      if (health.state === 'down') {
        candidates = studioProcessPids(bin, platform);
      } else {
        try {
          candidates = studioListenerPids(local.port, platform);
        } catch (listenerErr) {
          // Minimal Linux containers often lack both lsof and ss; fall back to /proc discovery.
          if (platform !== 'linux') throw listenerErr;
          candidates = studioProcessPids(bin, platform);
        }
      }
      const scopeByPid = new Map();
      const scoped = [];
      for (const candidate of candidates) {
        const scope = belongsToStudio(candidate, dataDir, platform, config, bin);
        if (scope !== false) {
          scopeByPid.set(candidate, scope);
          scoped.push(candidate);
        }
      }
      discovered = scoped;
      const verified = scoped.filter(
        p => scopeByPid.get(p) === true && processAlive(p) && verifyProcessIdentity(p, bin, platform) === true
      );
      if (verified.length === 1) {
        pid = verified[0];
        alive = true;
        writePidFile(dataDir, pid);
      }
    } catch (err) { discoveryError = err.message; }
  }

  if (!alive) {
    fs.rmSync(pidFile, { force: true });
    if (health.state === 'down' && !discoveryError && discovered.length === 0) return { stopped: true };
    return { stopped: false, reported: `Cannot identify a verified AIStudio2API process for port ${local.port}. Wait for any update/restart to finish, then retry: ${studioCommand('stop', { dataDir })}. ${discoveryError ? `Process inspection failed: ${discoveryError}` : 'Check the listener PID and its executable path if this persists.'}` };
  }

  health = await checkStudioHealth(local, fetchFn);
  if (health.state === 'foreign') {
    throw new Error(`Cannot stop unknown or foreign process listening on port ${local.port}`);
  }

  if (health.state === 'up') {
    try {
      await studioAdmin(local, 'POST', '/api/control/stop', null, { fetchFn, timeoutMs: 5000 });
    } catch {}
  }

  // Re-verify identity after the async health/stop awaits before signaling SIGTERM.
  if (verifyProcessIdentity(pid, bin, platform) !== true || belongsToStudio(pid, dataDir, platform, config, bin) !== true) {
    throw new Error(`Process identity changed before signal for PID ${pid}`);
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {}

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) {
      alive = false;
      break;
    }
    await sleep(150);
  }

  if (alive) {
    return { stopped: false, reported: `Process ${pid} did not exit after SIGTERM` };
  }

  fs.rmSync(pidFile, { force: true });
  clearAdminSessions(local.origin);
  // A pooled HTTP connection may reset just after the process exits (especially
  // on Windows). Wait for a confirmed refusal, without treating a reset as proof
  // that the port is free or overlooking a replacement listener.
  let after = await checkStudioHealth(local, fetchFn);
  const closeDeadline = Date.now() + 5000;
  while (after.state === 'unresponsive' && Date.now() < closeDeadline) {
    await sleep(150);
    after = await checkStudioHealth(local, fetchFn);
  }
  if (after.state !== 'down') {
    return { stopped: false, reported: `Port ${local.port} is not confirmed closed (${after.state}: ${after.reason || 'service responds'}); retry: ${studioCommand('stop', { dataDir })}` };
  }
  return { stopped: true };
}

// All automatic update work shares the lifecycle lock. The operation may download
// while HTTP stays up, then calls replace only after taking its request/login gate.
export async function withStudioUpdate(options, operation) {
  const dataDir = options.dataDir || studioDataDir();
  if (!studioAutoUpdates(dataDir)) return { state: 'disabled' };
  return withLock(dataDir, async () => {
    const local = localStudio({ ...options, dataDir });
    if (!local || !studioAutoUpdates(dataDir)) return { state: 'disabled' };
    return operation({ local, replace: prepared => replaceStudioPackage(prepared, { ...options, dataDir }) });
  }, options.lockTimeoutMs ?? 600000);
}

async function replaceStudioPackage(prepared, options) {
  const { dataDir } = options;
  const platform = options.platform || process.platform;
  const preparedManifestPath = path.join(prepared, 'install-manifest.json');
  const manifestBytes = fs.readFileSync(preparedManifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  const preparedBin = binaryPath(prepared, platform);
  if (manifest.source !== 'official' || computeFileHash(preparedBin) !== manifest.binarySha256) {
    throw new Error('Prepared official backend failed integrity verification');
  }
  const stage = path.join(dataDir, `.package.stage.${crypto.randomUUID()}`);
  let stopped = false;
  let enteredSwap = false;
  let triedNew = false;

  try {
    fs.cpSync(path.join(prepared, 'package'), stage, { recursive: true });
    if (platform === 'win32') fs.copyFileSync(preparedBin, path.join(stage, 'aistudio2api.exe'));

    const result = await stopStudio(options);
    if (!result.stopped) throw new Error(result.reported || 'Could not safely stop AI Studio for updating');
    stopped = true;
    assertStudioExited(dataDir, platform);
    writablePackage(dataDir, platform);

    enteredSwap = true;
    await swapPackageAtomically({
      dataDir,
      platform,
      stagePackageDir: stage,
      manifestBytes,
      afterSwap: async () => {
        triedNew = true;
        const launched = await launchLockedStudio(options);
        if (launched.status.version?.replace(/^v/, '') !== manifest.version) {
          throw new Error('Updated AI Studio did not report the prepared version');
        }
      },
      onRollbackBeforeRestore: async (err, { installed }) => {
        err.studioRejectedRelease = triedNew;
        if (installed) {
          const stopRes = await stopStudio(options);
          if (!stopRes.stopped) {
            throw Object.assign(
              new Error('Updated AI Studio could not be stopped safely; the previous executable backup was retained'),
              { studioRejectedRelease: triedNew }
            );
          }
        }
      },
      onRollbackAfterRestore: async () => {
        await launchLockedStudio(options).catch(restoreError => {
          restoreError.studioRejectedRelease = triedNew;
          throw restoreError;
        });
      }
    });
  } catch (err) {
    if (err && typeof err === 'object' && err.studioRejectedRelease === undefined) {
      err.studioRejectedRelease = triedNew;
    }
    if (stopped && !enteredSwap) {
      await launchLockedStudio(options).catch(restoreError => {
        restoreError.studioRejectedRelease = triedNew;
        throw restoreError;
      });
    }
    throw err;
  } finally {
    try { removePackage(stage, platform); } catch {}
  }
  removeOtherArchives(dataDir, manifest.asset);
}

export function hasStudioAssets(dataDir = studioDataDir(), platform = process.platform) {
  if (!fs.existsSync(dataDir)) return false;
  // User-owned backends and their runtimes survive uninstall, including a corrupt selection.
  let config;
  try {
    config = readStudioConfig(dataDir);
    if (config?.backend?.mode === 'user') return false;
  } catch { return false; }
  for (const name of ['package', 'install-manifest.json', ...(platform === 'win32' ? ['aistudio2api.exe'] : [])]) {
    if (fs.existsSync(path.join(dataDir, name))) return true;
  }
  try {
    if (fs.readdirSync(dataDir).some(isStudioStagingEntry)) return true;
  } catch {}
  const runtimeDir = path.join(dataDir, 'runtime');
  try {
    if (fs.existsSync(runtimeDir) && fs.readdirSync(runtimeDir).some(isCamoufoxRuntimeEntry)) return true;
  } catch {}
  const pidFile = path.join(dataDir, 'backend.pid');
  const launchFile = path.join(dataDir, LAUNCH_RECORD);
  if (fs.existsSync(pidFile) || fs.existsSync(launchFile)) {
    const pid = recordedPid(dataDir);
    const bin = binaryPathForConfig(dataDir, config, platform);
    if (processAlive(pid) && verifyProcessIdentity(pid, bin, platform) !== false) {
      return true;
    }
    try { fs.rmSync(pidFile, { force: true }); } catch {}
    try { fs.rmSync(launchFile, { force: true }); } catch {}
  }
  return false;
}

// cleanStudio stops any running managed AIStudio2API or Camoufox process in dataDir and deletes
// downloaded binaries, archives, and the Camoufox browser runtime while preserving accounts
// (auth/), configuration (config.json, .env), and logs.
export async function cleanStudio(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  const platform = options.platform || process.platform;
  const fetchFn = options.fetchFn || globalThis.fetch;

  if (!fs.existsSync(dataDir)) {
    return { stopped: true, cleaned: true, removed: [], dataDir };
  }

  return withLock(dataDir, async () => {
    const config = readStudioConfig(dataDir);
    if (config?.backend?.mode === 'user') {
      return { stopped: false, cleaned: false, removed: [], dataDir, skipped: 'user_backend' };
    }
    try {
      await stopStudio({ dataDir, platform, fetchFn });
    } catch {}

    // Even when the binary pathname was already removed or renamed to .old, a running process
    // may still be alive and verifiable via deleted/.old path identity.
    const bin = binaryPathForConfig(dataDir, config, platform);
    const candidates = [];
    const tracked = recordedPid(dataDir);
    if (Number.isInteger(tracked) && tracked > 0) candidates.push(tracked);
    try {
      candidates.push(...studioProcessPids(bin, platform));
    } catch {}
    if (candidates.length) {
      await terminateVerifiedPids(candidates, bin, platform, 3000, pid => belongsToStudio(pid, dataDir, platform, config, bin));
    }
    try { assertStudioExited(dataDir, platform, config, bin); } catch (err) {
      return { stopped: false, cleaned: false, removed: [], dataDir, reported: err.message };
    }

    const camoufoxExe = CAMOUFOX_EXECUTABLES[platform];
    if (camoufoxExe) {
      for (const camoufoxBin of [
        path.join(dataDir, 'runtime', 'camoufox', camoufoxExe),
        path.join(dataDir, 'package', 'runtime', 'camoufox', camoufoxExe)
      ]) {
        if (!fs.existsSync(camoufoxBin)) continue;
        let pids = [];
        try {
          pids = studioProcessPids(camoufoxBin, platform);
        } catch {}
        await terminateVerifiedPids(pids, camoufoxBin, platform, 2000);
      }
    }

    clearAdminSessions(config ? `http://127.0.0.1:${config.port}` : undefined);

    const removed = [];
    for (const name of ['package', 'install-manifest.json', 'backend.pid', LAUNCH_RECORD, ...(platform === 'win32' ? ['aistudio2api.exe'] : [])]) {
      if (await forceRemovePath(path.join(dataDir, name), platform)) {
        removed.push(name);
      }
    }
    for (const name of BREAKAWAY_LEFTOVERS) {
      if (await forceRemovePath(path.join(dataDir, name), platform)) {
        removed.push(name);
      }
    }
    clearBreakawayFiles(dataDir);

    let rootEntries = [];
    try { rootEntries = fs.readdirSync(dataDir); } catch {}
    for (const name of rootEntries) {
      if (isStudioStagingEntry(name)) {
        if (await forceRemovePath(path.join(dataDir, name), platform)) {
          removed.push(name);
        }
      }
    }

    const runtimeDir = path.join(dataDir, 'runtime');
    if (fs.existsSync(runtimeDir)) {
      let runtimeEntries = [];
      try { runtimeEntries = fs.readdirSync(runtimeDir); } catch {}
      for (const name of runtimeEntries) {
        if (isCamoufoxRuntimeEntry(name)) {
          if (await forceRemovePath(path.join(runtimeDir, name), platform)) {
            removed.push(path.join('runtime', name));
          }
        }
      }
      try {
        if (fs.readdirSync(runtimeDir).length === 0) {
          fs.rmdirSync(runtimeDir);
        }
      } catch {}
    }

    return { stopped: true, cleaned: true, removed, dataDir };
  }, options.lockTimeoutMs ?? 600000);
}

export const STUDIO_HOSTS_FILE = 'managed-hosts.json';
export const STUDIO_HOSTS_DIR = 'managed-hosts';

function studioHostsPath(dataDir) {
  return path.join(dataDir, STUDIO_HOSTS_FILE);
}

function studioHostsDir(dataDir) {
  return path.join(dataDir, STUDIO_HOSTS_DIR);
}

function normalizeHostDir(magpieDir) {
  return typeof magpieDir === 'string' && magpieDir.trim() ? path.resolve(magpieDir.trim()) : '';
}

function hostRecordName(magpieDir) {
  const resolved = normalizeHostDir(magpieDir);
  const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return crypto.createHash('sha256').update(key).digest('hex') + '.json';
}

function readLegacyStudioHosts(dataDir) {
  const filePath = studioHostsPath(dataDir);
  if (!fs.existsSync(filePath)) return { ok: true, hosts: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.hosts)) {
      return { ok: false, hosts: [] };
    }
    return { ok: true, hosts: parsed.hosts.map(normalizeHostDir).filter(Boolean) };
  } catch {
    return { ok: false, hosts: [] };
  }
}

// inspectStudioHosts fails closed: an unreadable host record is not treated as
// an empty peer list, so uninstall cannot wipe another host's shared state.
export function inspectStudioHosts(dataDir = studioDataDir()) {
  const hosts = [];
  const legacy = readLegacyStudioHosts(dataDir);
  if (!legacy.ok) return { ok: false, hosts: [] };
  hosts.push(...legacy.hosts);

  const dir = studioHostsDir(dataDir);
  if (!fs.existsSync(dir)) {
    return { ok: true, hosts: [...new Set(hosts)] };
  }
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { ok: false, hosts: [] };
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
      const host = normalizeHostDir(parsed?.magpieDir);
      if (!host) return { ok: false, hosts: [] };
      hosts.push(host);
    } catch {
      return { ok: false, hosts: [] };
    }
  }
  return { ok: true, hosts: [...new Set(hosts)] };
}

export function readStudioHosts(dataDir = studioDataDir()) {
  const inspected = inspectStudioHosts(dataDir);
  return inspected.ok ? inspected.hosts : [];
}

export function registerStudioHost(dataDir, magpieDir) {
  const host = normalizeHostDir(magpieDir);
  if (!host) return readStudioHosts(dataDir);
  fs.mkdirSync(studioHostsDir(dataDir), { recursive: true, mode: 0o700 });
  writeFileAtomic(
    path.join(studioHostsDir(dataDir), hostRecordName(host)),
    JSON.stringify({ magpieDir: host }, null, 2) + '\n',
    { mode: 0o600 }
  );
  return readStudioHosts(dataDir);
}

export function pruneStudioHost(dataDir, magpieDir) {
  const host = normalizeHostDir(magpieDir);
  if (!host) return readStudioHosts(dataDir);
  try {
    fs.rmSync(path.join(studioHostsDir(dataDir), hostRecordName(host)), { force: true });
  } catch {}
  const legacy = readLegacyStudioHosts(dataDir);
  if (legacy.ok && legacy.hosts.length) {
    const remaining = legacy.hosts.filter(item => item !== host);
    if (remaining.length) {
      writeFileAtomic(studioHostsPath(dataDir), JSON.stringify({ hosts: remaining }, null, 2) + '\n', { mode: 0o600 });
    } else {
      fs.rmSync(studioHostsPath(dataDir), { force: true });
    }
  }
  return readStudioHosts(dataDir);
}

// studioConfigKind is managed only when config.json is absent or parses as a
// non-user backend. Unreadable or invalid config is never treated as managed.
export function studioConfigKind(dataDir = studioDataDir()) {
  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) return 'missing';
  try {
    const config = readStudioConfig(dataDir);
    if (!config) return 'missing';
    if (config.backend?.mode === 'user') return 'user';
    return 'managed';
  } catch {
    return 'invalid';
  }
}

export function hasStudioPersistedState(dataDir = studioDataDir()) {
  if (!fs.existsSync(dataDir)) return false;
  const kind = studioConfigKind(dataDir);
  if (kind === 'user' || kind === 'invalid') return false;
  for (const name of ['config.json', '.env']) {
    if (fs.existsSync(path.join(dataDir, name))) return true;
  }
  try {
    if (fs.existsSync(path.join(dataDir, 'auth')) && fs.readdirSync(path.join(dataDir, 'auth')).length) {
      return true;
    }
  } catch {}
  return hasStudioAssets(dataDir);
}

// purgeStudioPersistedState removes managed AI Studio accounts and backend
// configuration after plugin uninstall. CLI studio:clean keeps those files.
// User-managed, unreadable, or invalid configs are left untouched.
export async function purgeStudioPersistedState(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  const platform = options.platform || process.platform;
  if (!fs.existsSync(dataDir)) {
    return { purged: true, removed: [], dataDir };
  }

  const kind = studioConfigKind(dataDir);
  if (kind === 'user') {
    return { purged: false, removed: [], dataDir, skipped: 'user_backend' };
  }
  if (kind === 'invalid') {
    return { purged: false, removed: [], dataDir, skipped: 'invalid_config' };
  }

  return withLock(dataDir, async () => {
    const removed = [];
    for (const name of ['auth', 'config.json', '.env', 'backend.log', 'backend.log.1', 'backend.magpie-proxy.json', STUDIO_HOSTS_FILE, STUDIO_HOSTS_DIR]) {
      if (await forceRemovePath(path.join(dataDir, name), platform)) {
        removed.push(name);
      }
    }
    return { purged: true, removed, dataDir };
  }, options.lockTimeoutMs ?? 600000);
}
