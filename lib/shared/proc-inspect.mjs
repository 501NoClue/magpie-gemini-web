import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { processAlive, zombie } from '../proc.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const WIN_ABS_RE = /^[A-Za-z]:[/\\]|^\\\\/;
let cachedBootId;

function isPosixPlatform(platform) {
  return platform === 'linux' || platform === 'darwin';
}

function pathModuleFor(target, platform) {
  // Honor the explicit platform argument even when this process is running on
  // Windows: path.resolve('/tmp/app') would otherwise become 'D:\\tmp\\app'.
  if (isPosixPlatform(platform)) return path.posix;
  if (platform === 'win32' && (process.platform === 'win32' || WIN_ABS_RE.test(target))) {
    return path.win32;
  }
  return path;
}

function isAbsoluteForPlatform(target, platform) {
  if (platform === 'win32') return path.win32.isAbsolute(target);
  if (isPosixPlatform(platform)) return path.posix.isAbsolute(target);
  return path.isAbsolute(target);
}

function normalizeExePath(target, platform) {
  if (platform === 'win32') {
    const resolved = process.platform === 'win32' || WIN_ABS_RE.test(target)
      ? path.win32.resolve(target)
      : path.win32.normalize(path.resolve(target));
    return resolved.toLowerCase();
  }
  if (isPosixPlatform(platform)) return path.posix.resolve(target);
  return path.resolve(target);
}

function oldBinaryPath(bin, platform) {
  const p = pathModuleFor(bin, platform);
  return p.join(p.dirname(bin), '.' + p.basename(bin) + '.old');
}

function windowsExecutablePath(bin) {
  const p = pathModuleFor(bin, 'win32');
  const resolved = p.resolve(bin);
  try { return fs.realpathSync(resolved); } catch {}
  try { return p.join(fs.realpathSync(p.dirname(resolved)), p.basename(resolved)); } catch {}
  return resolved;
}

function inferDataDir(bin, platform = process.platform) {
  const p = pathModuleFor(bin, platform);
  const dir = p.dirname(bin);
  const base = p.basename(dir).toLowerCase();
  return base === 'package' || base === 'bin' ? p.dirname(dir) : dir;
}

function linuxBootId() {
  if (cachedBootId === undefined) {
    const id = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (id) cachedBootId = id;
  }
  return cachedBootId || '';
}

export function sameExecutable(actual, expected, platform = process.platform) {
  if (!actual || !expected || typeof actual !== 'string' || typeof expected !== 'string') return false;
  const cleanActual = actual.trim().replace(/ \(deleted\)$/, '');
  const cleanExpected = expected.trim();
  if (!cleanActual || !cleanExpected) return false;
  if (!isAbsoluteForPlatform(cleanActual, platform) || !isAbsoluteForPlatform(cleanExpected, platform)) return false;
  if (normalizeExePath(cleanActual, platform) === normalizeExePath(cleanExpected, platform)) return true;
  try {
    return normalizeExePath(fs.realpathSync(cleanActual), platform) === normalizeExePath(fs.realpathSync(cleanExpected), platform);
  } catch {
    return false;
  }
}

export function replacedExecutable(actual, expected, platform = process.platform) {
  if (!actual || !expected || typeof actual !== 'string' || typeof expected !== 'string') return false;
  // The official CLI updater moves the old image to .<name>.old before unlinking it. Its launch argv
  // still identifies the original path on macOS; /proc/<pid>/exe retains the renamed image on Linux.
  return sameExecutable(actual, oldBinaryPath(expected, platform), platform);
}

export function launchedFrom(cmd, bin, platform = process.platform) {
  if (!cmd || !bin || typeof cmd !== 'string' || typeof bin !== 'string') return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;

  const candidates = new Set([bin]);
  const p = pathModuleFor(bin, platform);
  try { candidates.add(p.resolve(bin)); } catch {}
  try { candidates.add(fs.realpathSync(bin)); } catch {}
  if (platform === 'win32') {
    for (const entry of [...candidates]) {
      candidates.add(path.win32.normalize(entry));
    }
  }

  const haystack = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  for (const candidate of candidates) {
    const c = platform === 'win32' ? candidate.toLowerCase() : candidate;
    for (const prefix of [c, `"${c}"`]) {
      if (haystack === prefix || haystack.startsWith(`${prefix} `) || haystack.startsWith(`${prefix}\t`)) {
        return true;
      }
    }
  }

  // Fallback for symlinked argv0 pointing to bin (quoted or space-free unquoted token).
  if (trimmed.startsWith('"')) {
    const closeQuote = trimmed.indexOf('"', 1);
    if (closeQuote > 1) {
      const after = trimmed[closeQuote + 1];
      if (after === undefined || after === ' ' || after === '\t') {
        const quotedExe = trimmed.slice(1, closeQuote);
        if (sameExecutable(quotedExe, bin, platform)) return true;
      }
    }
  } else {
    const firstToken = trimmed.split(/[\s\t]+/, 1)[0];
    if (firstToken && sameExecutable(firstToken, bin, platform)) return true;
  }
  return false;
}

const WIN_PROCESS_STARTED_CMD =
  '$ErrorActionPreference = "Stop"; $p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:TARGET_PID"; if (-not $p -or -not $p.CreationDate) { return }; $p.CreationDate.ToUniversalTime().ToString("O")';

function windowsProcessStartedOpts(pid) {
  return {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TARGET_PID: String(pid) }
  };
}

export function processStarted(pid, platform = process.platform, run = execFileSync) {
  if (!processAlive(pid)) return null;
  try {
    if (platform === 'linux' && run === execFileSync) {
      const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen < 0) return null;
      const starttime = stat.slice(closeParen + 1).trimStart().split(/\s+/)[19];
      if (!starttime || !/^\d+$/.test(starttime)) return null;
      const bootId = linuxBootId();
      if (!bootId) return null;
      return `${bootId}:${starttime}`;
    }
    const opts = { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
    return (platform === 'win32'
      ? run('powershell', ['-NoProfile', '-NonInteractive', '-Command', WIN_PROCESS_STARTED_CMD], windowsProcessStartedOpts(pid))
      : run('ps', ['-p', String(pid), '-o', 'lstart='], { ...opts, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } })).trim() || null;
  } catch {
    return null;
  }
}

// Asynchronous Windows start-time lookup so callers can fingerprint a PID without
// blocking the parent event loop on PowerShell. The child is unref'd by default
// so a fire-and-forget lookup cannot keep the Node process alive.
export function processStartedAsync(pid, platform = process.platform, run = execFile, options = {}) {
  if (!processAlive(pid)) return Promise.resolve(null);
  if (platform !== 'win32') {
    try {
      return Promise.resolve(processStarted(pid, platform));
    } catch {
      return Promise.resolve(null);
    }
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
        ['-NoProfile', '-NonInteractive', '-Command', WIN_PROCESS_STARTED_CMD],
        windowsProcessStartedOpts(pid),
        (err, stdout) => {
          if (err) {
            finish(null);
            return;
          }
          finish(String(stdout ?? '').trim() || null);
        }
      );
      if (options.unref !== false) child?.unref?.();
      child?.on?.('error', () => finish(null));
    } catch {
      finish(null);
    }
  });
}

// true = verified executable, false = another/dead process, null = inspection unavailable.
// File replacement is a pathname change, not evidence that a running PID has exited.
export function verifyProcessIdentity(pid, expected, optionsOrPlatform = process.platform, runArg = execFileSync) {
  if (!Number.isInteger(pid) || pid <= 0 || !expected || typeof expected !== 'string') return false;
  let platform = process.platform;
  let run = execFileSync;
  if (optionsOrPlatform && typeof optionsOrPlatform === 'object') {
    platform = optionsOrPlatform.platform ?? process.platform;
    run = optionsOrPlatform.run ?? execFileSync;
  } else {
    platform = optionsOrPlatform ?? process.platform;
    run = runArg ?? execFileSync;
  }
  const opts = {
    encoding: 'utf8',
    timeout: 5000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      LC_ALL: process.env.LC_ALL || process.env.LANG || 'en_US.UTF-8',
      LANG: process.env.LANG || 'en_US.UTF-8'
    }
  };
  try {
    if (platform === 'win32') {
      const out = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [Text.UTF8Encoding]::new(); Get-CimInstance Win32_Process -Filter "ProcessId = $env:TARGET_PID" | Select-Object -ExpandProperty ExecutablePath'],
        { ...opts, timeout: 20000, env: { ...process.env, TARGET_PID: String(pid) } }).trim();
      if (!out) return processAlive(pid) ? null : false;
      if (sameExecutable(out, expected, platform)) return true;
      if (!replacedExecutable(out, expected, platform)) return false;
      const command = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference = "Stop"; [Console]::OutputEncoding = [Text.UTF8Encoding]::new(); $p = Get-CimInstance Win32_Process -Filter "ProcessId = $env:TARGET_PID"; if (-not $p) { return }; $p.CommandLine'],
        { ...opts, timeout: 20000, env: { ...process.env, TARGET_PID: String(pid) } }).trim();
      return command ? launchedFrom(command, expected, platform) : processAlive(pid) ? null : false;
    }
    if (platform === 'linux' && run === execFileSync) {
      const exe = fs.readlinkSync('/proc/' + pid + '/exe');
      if (sameExecutable(exe, expected, platform)) return true;
      if (!replacedExecutable(exe, expected, platform)) return false;
      return sameExecutable(fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')[0], expected, platform);
    }
    const comm = run('ps', ['-p', String(pid), '-o', 'comm='], opts).trim();
    if (!comm) return processAlive(pid) ? null : false;
    if (sameExecutable(comm, expected, platform)) return true;
    const p = pathModuleFor(expected, platform);
    if (!replacedExecutable(comm, expected, platform) &&
        (isAbsoluteForPlatform(comm, platform) || p.basename(comm.replace(/ \(deleted\)$/, '')) !== p.basename(expected))) {
      return false;
    }
    const command = run('ps', ['-ww', '-p', String(pid), '-o', 'command='], opts).trim();
    return command ? launchedFrom(command, expected, platform) : processAlive(pid) ? null : false;
  } catch {
    return processAlive(pid) ? null : false;
  }
}

// A self-update can close HTTP before exec (Unix), or spawn a replacement PID (Windows).
// Inspect processes as well as the port before replacing or launching.
export function findProcessPids(bin, platform = process.platform, run = execFileSync, options = {}) {
  const opts = { encoding: 'utf8', timeout: platform === 'win32' ? 20000 : 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  let output;
  if (platform === 'win32') {
    try {
      const targetBinary = windowsExecutablePath(bin);
      const targetOldBinary = oldBinaryPath(targetBinary, 'win32');
      output = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        '$ErrorActionPreference = "Stop"; function Resolve-StudioPath([string]$p) { if (-not $p) { return $p }; try { if (Test-Path -LiteralPath $p) { return (Get-Item -LiteralPath $p).FullName } } catch {}; return $p }; $target = Resolve-StudioPath $env:TARGET_BINARY; $old = Resolve-StudioPath $env:TARGET_OLD_BINARY; Get-CimInstance Win32_Process | Where-Object { $exe = $_.ExecutablePath; if (-not $exe) { return $false }; if ($exe -eq $env:TARGET_BINARY -or $exe -eq $env:TARGET_OLD_BINARY -or $exe -eq $target -or $exe -eq $old) { return $true }; $full = Resolve-StudioPath $exe; return $full -eq $target -or $full -eq $old } | Select-Object -ExpandProperty ProcessId'],
        { ...opts, env: { ...process.env, TARGET_BINARY: targetBinary, TARGET_OLD_BINARY: targetOldBinary } });
    } catch (err) {
      const dataDir = inferDataDir(bin, 'win32');
      if (typeof options.onWinError === 'function') {
        throw options.onWinError(err, dataDir);
      }
      const wrapped = new Error(
        `Cannot check for remaining processes for ${bin} (data directory: ${dataDir}). Check that PowerShell/CIM is available and permitted.`,
        { cause: err }
      );
      wrapped.dataDir = dataDir;
      throw wrapped;
    }
    return [...new Set(String(output).trim().split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 0))];
  }

  if (platform === 'linux' && run === execFileSync) {
    const procDir = options.procRoot || '/proc';
    const isZombie = options.procRoot
      ? pid => {
          let stat;
          try { stat = fs.readFileSync(`${procDir}/${pid}/stat`, 'utf8'); } catch { return false; }
          const closeParen = stat.lastIndexOf(')');
          if (closeParen < 0) return false;
          const state = stat.slice(closeParen + 1).trim()[0];
          return state === 'Z' || state === 'X';
        }
      : zombie;
    const resolvedBin = path.posix.resolve(bin);
    const binBase = path.posix.basename(resolvedBin);
    const oldBin = oldBinaryPath(resolvedBin, 'linux');
    const oldBase = path.posix.basename(oldBin);

    const exactPaths = new Set([resolvedBin]);
    const exePaths = new Set([resolvedBin, oldBin]);
    try {
      const realBin = path.posix.resolve(fs.realpathSync(resolvedBin));
      exactPaths.add(realBin);
      exePaths.add(realBin);
      exePaths.add(oldBinaryPath(realBin, 'linux'));
    } catch {}
    try {
      const realParent = fs.realpathSync(path.posix.dirname(resolvedBin));
      const viaRealParent = path.posix.resolve(realParent, binBase);
      exactPaths.add(viaRealParent);
      exePaths.add(viaRealParent);
      exePaths.add(oldBinaryPath(viaRealParent, 'linux'));
    } catch {}
    try {
      exePaths.add(path.posix.resolve(fs.realpathSync(oldBin)));
    } catch {}

    const matchesSet = (candidate, set) => {
      if (!candidate || typeof candidate !== 'string') return false;
      const clean = candidate.trim().replace(/ \(deleted\)$/, '');
      if (!clean || !path.posix.isAbsolute(clean)) return false;
      const resolved = path.posix.resolve(clean);
      if (set.has(resolved)) return true;
      const base = path.posix.basename(resolved);
      if (base === binBase || base === oldBase) {
        try {
          return set.has(path.posix.resolve(fs.realpathSync(resolved)));
        } catch {}
      }
      return false;
    };

    const pids = [];
    for (const n of fs.readdirSync(procDir)) {
      if (!/^\d+$/.test(n)) continue;
      let matched = false;
      try {
        const exe = fs.readlinkSync(`${procDir}/${n}/exe`);
        if (matchesSet(exe, exePaths)) matched = true;
      } catch {}
      if (!matched) {
        try {
          const command = fs.readFileSync(`${procDir}/${n}/cmdline`, 'utf8').split('\0')[0];
          if (matchesSet(command, exactPaths)) matched = true;
        } catch {}
      }
      if (matched && !isZombie(n)) pids.push(Number(n));
    }
    return pids;
  }

  const psOpts = run === execFileSync
    ? {
        ...opts,
        env: {
          ...process.env,
          LC_ALL: process.env.LC_ALL || process.env.LANG || 'en_US.UTF-8',
          LANG: process.env.LANG || 'en_US.UTF-8'
        }
      }
    : opts;
  const pids = new Set();
  output = run('ps', ['-axo', 'pid=,comm='], psOpts);
  for (const line of String(output).split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match && (sameExecutable(match[2], bin, platform) || replacedExecutable(match[2], bin, platform))) {
      pids.add(Number(match[1]));
    }
  }
  const commands = run('ps', ['-ww', '-axo', 'pid=,command='], psOpts);
  for (const line of String(commands).split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.+)$/);
    if (match && launchedFrom(match[2], bin, platform)) pids.add(Number(match[1]));
  }
  return [...pids].filter(pid => !zombie(pid));
}

export function findListenerPids(port, platform = process.platform, run = execFileSync) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid listener port');
  const opts = { encoding: 'utf8', timeout: platform === 'win32' ? 20000 : 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] };
  let output;
  if (platform === 'win32') {
    output = run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      '$ErrorActionPreference = "Stop"; Get-NetTCPConnection -State Listen -LocalPort $env:TARGET_PORT | Select-Object -ExpandProperty OwningProcess -Unique'],
      { ...opts, env: { ...process.env, TARGET_PORT: String(port) } });
  } else {
    try {
      output = run('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], opts);
    } catch (err) {
      if (platform !== 'linux') throw err;
      const rows = run('ss', ['-H', '-ltnp', `sport = :${port}`], opts);
      output = [...String(rows).matchAll(/pid=(\d+)/g)].map(m => m[1]).join('\n');
    }
  }
  return [...new Set(String(output).trim().split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 0))];
}

export async function terminateVerifiedPids(pids, verifyFn, options = {}) {
  const termWaitMs = options.termWaitMs ?? 3000;
  const killWaitMs = options.killWaitMs ?? 1000;
  const pollMs = options.pollMs ?? 100;
  const killPollMs = options.killPollMs ?? 50;
  const isAlive = options.isAlive ?? processAlive;
  const sendSignal = options.killFn ?? ((pid, signal) => process.kill(pid, signal));

  const verified = [...new Set(pids || [])].filter(
    p => Number.isInteger(p) && p > 0 && isAlive(p) && verifyFn(p) === true
  );
  if (!verified.length) return { attempted: [], remaining: [] };

  for (const pid of verified) {
    if (!isAlive(pid) || verifyFn(pid) !== true) continue;
    try { sendSignal(pid, 'SIGTERM'); } catch {}
  }

  const deadline = Date.now() + termWaitMs;
  while (Date.now() < deadline) {
    if (verified.every(p => !isAlive(p))) return { attempted: verified, remaining: [] };
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }

  for (const pid of verified) {
    if (isAlive(pid) && verifyFn(pid) === true) {
      try { sendSignal(pid, 'SIGKILL'); } catch {}
    }
  }

  const killDeadline = Date.now() + killWaitMs;
  while (Date.now() < killDeadline) {
    if (verified.every(p => !isAlive(p))) return { attempted: verified, remaining: [] };
    await sleep(Math.min(killPollMs, Math.max(1, killDeadline - Date.now())));
  }

  return { attempted: verified, remaining: verified.filter(p => isAlive(p)) };
}
