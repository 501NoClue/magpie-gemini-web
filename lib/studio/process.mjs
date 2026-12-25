import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { processAlive } from '../proc.mjs';
import { withSetupLock, writeFileAtomic } from '../shared/fs-utils.mjs';
import {
  sameExecutable,
  processStarted,
  verifyProcessIdentity,
  findProcessPids,
  findListenerPids,
  terminateVerifiedPids as terminateVerifiedPidsShared
} from '../shared/proc-inspect.mjs';
import { studioCommand } from './fs-util.mjs';
import { binaryPath, pluginProxy, PROXY_SOURCES, readStudioConfig } from './config.mjs';

// LAUNCH_RECORD says, for the service process this plugin last started, whether it was started
// with a PROXY of the plugin's over the saved one, and whose: 'option' or 'env' (see pluginProxy),
// null for none. A caller that doesn't know the plugin's options (the CLI) reads it from there.
// proxyEnv 'none' says it was started with no *_PROXY in its environment (see launchStudio); a
// record without it is an older plugin's, whose service may have had one: Magpie's, a shell's,
// or none, which nothing kept tells apart.
export const LAUNCH_RECORD = 'backend.launch.json';

export {
  verifyProcessIdentity,
  processStarted as studioProcessStarted,
  findListenerPids as studioListenerPids
};

export function studioProcessPids(bin, platform = process.platform, run = undefined) {
  return findProcessPids(bin, platform, run, {
    onWinError(err, dataDir) {
      return new Error(
        `Cannot check for remaining AIStudio2API processes. Check that PowerShell/CIM is available and permitted, then run: ${studioCommand('stop', { dataDir })}. No binary was replaced or new process started.`,
        { cause: err }
      );
    }
  });
}

export function recordedPid(dataDir) {
  try { return Number(fs.readFileSync(path.join(dataDir, 'backend.pid'), 'utf8').trim()); } catch { return NaN; }
}

export function writePidFile(dataDir, pid) {
  writeFileAtomic(path.join(dataDir, 'backend.pid'), `${pid}\n`, { mode: 0o600 });
}

export function writeLaunchRecord(dataDir, pid, proxy, platform, resolvedBin = undefined) {
  const record = {
    pid,
    proxy: pluginProxy(proxy)?.source ?? null,
    proxyEnv: 'none',
    processStarted: processStarted(pid, platform),
    binaryPath: resolvedBin ?? binaryPath(dataDir, platform),
    authDir: path.resolve(dataDir, 'auth')
  };
  try {
    writeFileAtomic(path.join(dataDir, LAUNCH_RECORD), JSON.stringify(record) + '\n', { mode: 0o600 });
  } catch {}
}

// launchRecord is the record of the running service's start, or null when the running service
// isn't the one it was written for (or an older plugin started it, which wrote none).
export function launchRecord(dataDir) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, LAUNCH_RECORD), 'utf8'));
    if (record?.pid !== recordedPid(dataDir) || !(record.proxy === null || record.proxy in PROXY_SOURCES)) return null;
    return record;
  } catch {
    return null;
  }
}

export function studioAuthArg(dataDir) {
  return `-auth=${path.resolve(dataDir, 'auth')}`;
}

function recordedInstance(pid, dataDir, platform, resolvedBin = undefined) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, LAUNCH_RECORD), 'utf8'));
    return record.pid === pid && record.processStarted &&
      record.authDir === path.resolve(dataDir, 'auth') &&
      sameExecutable(record.binaryPath, resolvedBin ?? binaryPath(dataDir, platform), platform) &&
      record.processStarted === processStarted(pid, platform);
  } catch { return false; }
}

// Several installations may share one user-owned executable. Its launch arguments identify
// this data directory even after an updater replaces the PID or temporarily closes HTTP.
export function hasStudioAuthArg(pid, dataDir, platform = process.platform, run = execFileSync) {
  const authDir = path.resolve(dataDir, 'auth');
  const arg = `-auth=${authDir}`;
  try {
    if (platform === 'linux' && run === execFileSync) {
      const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      if (!args[0]) return processAlive(pid) ? null : false;
      return args.includes(arg) ? true : args.some(a => /^--?auth(?:=|$)/.test(a)) ? false : undefined;
    }
    const command = platform === 'win32'
      ? run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
          '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [Text.UTF8Encoding]::new(); $p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:TARGET_PID"; if (-not $p) { return }; $p.CommandLine'],
        { env: { ...process.env, TARGET_PID: String(pid) }, encoding: 'utf8', timeout: 20000, windowsHide: true })
      : run('ps', ['-ww', '-p', String(pid), '-o', 'command='], {
          encoding: 'utf8', timeout: 5000,
          env: { ...process.env, LC_ALL: process.env.LC_ALL || process.env.LANG || 'en_US.UTF-8', LANG: process.env.LANG || 'en_US.UTF-8' }
        });
    if (!command.trim()) return processAlive(pid) ? null : false;
    const escapedDir = authDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Our auth argument is last; upstream can append only -open-ui=false on relaunch.
    // Match unquoted `-auth=DIR`, whole-arg `"-auth=DIR"`, and Windows value-quoted `-auth="DIR"`.
    // An arbitrary whitespace boundary would also match '/ours/auth another-dir/auth'.
    const pattern = `(?:^|\\s)(?:"-auth=${escapedDir}"|-auth="${escapedDir}"|-auth=${escapedDir})(?:\\s+-open-ui=false)?\\s*$`;
    if (new RegExp(pattern, platform === 'win32' ? 'i' : '').test(command)) return true;
    return /(?:^|[\s"])--?auth(?:=|\s)/.test(command) ? false : undefined;
  } catch { return processAlive(pid) ? null : false; }
}

export function belongsToStudio(pid, dataDir, platform = process.platform, existingConfig = undefined, resolvedBin = undefined) {
  const scope = hasStudioAuthArg(pid, dataDir, platform);
  if (scope === undefined) {
    const config = existingConfig !== undefined ? existingConfig : readStudioConfig(dataDir);
    return config?.backend?.mode !== 'user';
  }
  // A temporarily unavailable command line must not strand a process we launched. Match
  // its start time as well as its PID and instance; a reused PID is never sufficient.
  return scope === null && recordedInstance(pid, dataDir, platform, resolvedBin) ? true : scope;
}

export function verifiedStudioPid(dataDir, platform = process.platform, existingConfig = undefined, resolvedBin = undefined) {
  const bin = resolvedBin ?? binaryPath(dataDir, platform);
  let pids;
  try { pids = studioProcessPids(bin, platform); } catch { return null; }
  const verified = pids.filter(pid => processAlive(pid) && verifyProcessIdentity(pid, bin, platform) === true && belongsToStudio(pid, dataDir, platform, existingConfig, bin) === true);
  return verified.length === 1 ? verified[0] : null;
}

export function assertStudioExited(dataDir, platform = process.platform, existingConfig = undefined, resolvedBin = undefined) {
  const tracked = recordedPid(dataDir);
  const bin = resolvedBin ?? binaryPath(dataDir, platform);
  let pids;
  const alive = processAlive(tracked);
  const identity = alive ? verifyProcessIdentity(tracked, bin, platform) : false;
  if (alive && identity !== false && belongsToStudio(tracked, dataDir, platform, existingConfig, bin) !== false) {
    // Unknown identity is not evidence of exit. Keep its record and refuse another launch.
    pids = [tracked];
  } else {
    // A live PID can belong to an unrelated process after a crash or reboot.
    fs.rmSync(path.join(dataDir, 'backend.pid'), { force: true });
    pids = studioProcessPids(bin, platform).filter(pid => belongsToStudio(pid, dataDir, platform, existingConfig, bin) !== false);
  }
  if (pids.length) {
    throw new Error(`AI Studio may still be running or restarting (PID ${pids.join(', ')}), even though its HTTP port is closed. Wait for it to finish restarting, or run: ${studioCommand('stop', { dataDir })}. No binary was replaced or new process started.`);
  }
}

export async function terminateVerifiedPids(pids, bin, platform, termWaitMs = 3000, owns = () => true) {
  await terminateVerifiedPidsShared(
    pids,
    pid => verifyProcessIdentity(pid, bin, platform) === true && owns(pid) === true,
    { termWaitMs }
  );
}

export async function withLock(dataDir, fn, timeoutMs = 600000) {
  const lockPath = path.join(dataDir, '.setup.lock');
  return withSetupLock(lockPath, fn, {
    timeoutMs,
    label: 'AI Studio setup'
  });
}
