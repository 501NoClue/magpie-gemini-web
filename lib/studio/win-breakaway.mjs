import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { processAlive } from '../proc.mjs';
import { sleep, writeFileAtomic } from './fs-util.mjs';
import { pluginProxy } from './config.mjs';
import { verifiedStudioPid } from './process.mjs';

const execFileAsync = promisify(execFile);

export const BREAKAWAY_SPEC = 'backend.breakaway.json';
export const BREAKAWAY_PID = 'backend.breakaway.pid';
export const BREAKAWAY_SCRIPT = '.studio-breakaway.ps1';

const CIM_TIMEOUT_MS = 20000;
const PID_WAIT_MS = 15000;

// Quote a single CommandLineToArgvW argument. Backslashes are doubled only when they
// precede a quote or the closing quote, matching the Windows C runtime rules.
export function quoteWindowsArg(value) {
  const text = String(value ?? '');
  if (text.length > 0 && !/[\s"]/u.test(text)) return text;
  let quoted = '"';
  let backslashes = 0;
  for (const ch of text) {
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    if (ch === '"') {
      quoted += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
      continue;
    }
    quoted += '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  quoted += '\\'.repeat(backslashes * 2) + '"';
  return quoted;
}

export function windowsStudioArguments(args) {
  return args.map(quoteWindowsArg).join(' ');
}

export function windowsStudioCommandLine(binPath, args) {
  return `${quoteWindowsArg(binPath)} ${windowsStudioArguments(args)}`.trim();
}

// cmd.exe /s /c strips the outer quotes, so the inner command can quote the exe,
// args, and log path independently. The service process command line stays the exe argv.
export function windowsLogRedirectArguments(binPath, args, logPath) {
  const inner = `${windowsStudioCommandLine(binPath, args)} >> ${quoteWindowsArg(logPath)} 2>&1`;
  return `/d /s /c "${inner}"`;
}

function cmdPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'cmd.exe');
}

export function shouldBreakawayStudioLaunch({
  platform = process.platform,
  spawnFn,
  proxy,
  dataDir,
  cimLaunchFn
} = {}) {
  if (platform !== 'win32') return false;
  // Injected spawnFn is the unit-test seam; keep those launches on spawn unless a
  // test also injects the CIM launcher.
  if (spawnFn && spawnFn !== spawn && !cimLaunchFn) return false;
  if (pluginProxy(proxy)) return false;
  try {
    return fs.existsSync(path.join(dataDir, '.env'));
  } catch {
    return false;
  }
}

function powershellPath() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function breakawayPaths(dataDir) {
  return {
    specPath: path.join(dataDir, BREAKAWAY_SPEC),
    pidPath: path.join(dataDir, BREAKAWAY_PID),
    scriptPath: path.join(dataDir, BREAKAWAY_SCRIPT)
  };
}

function clearBreakawayFiles(dataDir) {
  const { specPath, pidPath } = breakawayPaths(dataDir);
  for (const file of [specPath, pidPath]) {
    try { fs.rmSync(file, { force: true }); } catch {}
  }
}

// Helper started by WMI, outside the plugin host Job Object. It applies cleanEnv
// through ProcessStartInfo (Win32_Process.Create cannot take an environment block)
// and starts aistudio2api.exe with the same argv the spawn path uses.
export const BREAKAWAY_HELPER_SCRIPT = [
  'param([Parameter(Mandatory=$true)][string]$SpecPath)',
  '$ErrorActionPreference = "Stop"',
  '$spec = Get-Content -LiteralPath $SpecPath -Raw -Encoding UTF8 | ConvertFrom-Json',
  '$psi = New-Object System.Diagnostics.ProcessStartInfo',
  '$psi.FileName = [string]$spec.cmd',
  '$psi.Arguments = [string]$spec.cmdArguments',
  '$psi.WorkingDirectory = [string]$spec.cwd',
  '$psi.UseShellExecute = $false',
  '$psi.CreateNoWindow = $true',
  '$psi.EnvironmentVariables.Clear()',
  '$keys = @($spec.envKeys)',
  '$values = @($spec.envValues)',
  'for ($i = 0; $i -lt $keys.Count; $i++) {',
  '  if ($null -eq $keys[$i] -or [string]$keys[$i] -eq "") { continue }',
  '  $psi.EnvironmentVariables[[string]$keys[$i]] = [string]$values[$i]',
  '}',
  '$proc = [System.Diagnostics.Process]::Start($psi)',
  'if (-not $proc -or -not $proc.Id) { throw "Process start returned no PID" }',
  '$exePid = $null',
  'for ($n = 0; $n -lt 100; $n++) {',
  '  $kids = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($proc.Id)")',
  '  foreach ($kid in $kids) {',
  '    if (-not $kid) { continue }',
  '    $exe = [string]$kid.ExecutablePath',
  '    $cmdLine = [string]$kid.CommandLine',
  '    $bin = [string]$spec.bin',
  '    $quotedBin = [string]::Concat([char]34, $bin, [char]34)',
  '    if (($exe -and ($exe -ieq $bin)) -or ($cmdLine -and ($cmdLine.StartsWith($bin, [StringComparison]::OrdinalIgnoreCase) -or $cmdLine.StartsWith($quotedBin, [StringComparison]::OrdinalIgnoreCase)))) { $exePid = [int]$kid.ProcessId; break }',
  '  }',
  '  if ($exePid) { break }',
  '  if ($proc.HasExited) { break }',
  '  Start-Sleep -Milliseconds 50',
  '}',
  'if (-not $exePid) { throw "AIStudio2API PID was not found after breakaway start" }',
  'Set-Content -LiteralPath ([string]$spec.pidFile) -Value ([string]$exePid) -Encoding ASCII',
  ''
].join('\n');

export function breakawayHelperCommandLine(scriptPath, specPath) {
  return [
    quoteWindowsArg(powershellPath()),
    '-NoProfile',
    '-NonInteractive',
    '-WindowStyle Hidden',
    '-ExecutionPolicy Bypass',
    '-File',
    quoteWindowsArg(scriptPath),
    quoteWindowsArg(specPath)
  ].join(' ');
}

export function cimCreateCommand() {
  return [
    '$ErrorActionPreference = "Stop"',
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new()',
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    '$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{',
    '  CommandLine = $env:STUDIO_CIM_COMMAND',
    '  CurrentDirectory = $env:STUDIO_CIM_CWD',
    '  ProcessStartupInformation = $startup',
    '}',
    'if (-not $result -or [int]$result.ReturnValue -ne 0) {',
    '  $code = if ($result) { $result.ReturnValue } else { "missing" }',
    '  throw "Win32_Process.Create failed: $code"',
    '}',
    'Write-Output $result.ProcessId'
  ].join('\n');
}

function envEntries(env) {
  const keys = [];
  const values = [];
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    keys.push(key);
    values.push(String(value));
  }
  return { envKeys: keys, envValues: values };
}

async function defaultCimLaunch({ commandLine, cwd }) {
  const { stdout } = await execFileAsync('powershell', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    cimCreateCommand()
  ], {
    encoding: 'utf8',
    timeout: CIM_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
    env: {
      ...process.env,
      STUDIO_CIM_COMMAND: commandLine,
      STUDIO_CIM_CWD: cwd
    }
  });
  const helperPid = Number(String(stdout ?? '').trim().split(/\s+/).at(-1));
  if (!Number.isInteger(helperPid) || helperPid <= 0) {
    throw new Error('Win32_Process.Create returned no helper PID');
  }
  return { helperPid };
}

async function waitForPidFile(pidPath, timeoutMs, helperPid) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pid = Number(fs.readFileSync(pidPath, 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) return pid;
    } catch {}
    if (helperPid && !processAlive(helperPid) && !fs.existsSync(pidPath)) return null;
    await sleep(50);
  }
  return null;
}

function fakeChild(pid) {
  return {
    pid,
    breakaway: true,
    on() { return this; },
    unref() {}
  };
}

export async function launchStudioBreakaway({
  binPath,
  args,
  dataDir,
  env,
  logPath = path.join(dataDir, 'backend.log'),
  cimLaunchFn,
  pidWaitMs = PID_WAIT_MS
} = {}) {
  const { specPath, pidPath, scriptPath } = breakawayPaths(dataDir);
  clearBreakawayFiles(dataDir);
  const { envKeys, envValues } = envEntries(env);
  writeFileAtomic(scriptPath, BREAKAWAY_HELPER_SCRIPT, { mode: 0o600 });
  writeFileAtomic(specPath, JSON.stringify({
    bin: binPath,
    arguments: windowsStudioArguments(args),
    cmd: cmdPath(),
    cmdArguments: windowsLogRedirectArguments(binPath, args, logPath),
    cwd: dataDir,
    log: logPath,
    pidFile: pidPath,
    envKeys,
    envValues
  }) + '\n', { mode: 0o600 });

  const commandLine = breakawayHelperCommandLine(scriptPath, specPath);
  const launch = cimLaunchFn || defaultCimLaunch;
  try {
    const launched = await launch({
      commandLine,
      cwd: dataDir,
      env,
      binPath,
      args,
      specPath,
      pidPath
    });
    const pid = await waitForPidFile(pidPath, pidWaitMs, launched?.helperPid);
    if (!pid) throw new Error('Windows breakaway launch did not report a live PID');
    return fakeChild(pid);
  } finally {
    clearBreakawayFiles(dataDir);
  }
}

function spawnStudioChild(spawnFn, binPath, args, { dataDir, env, logFd }) {
  return spawnFn(binPath, args, {
    cwd: dataDir,
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true
  });
}

// startManagedStudioProcess keeps the historical spawn path unless this is a real
// Windows launch with .env present and no plugin proxy override. CIM/WMI creates
// the helper outside Magpie's Job Object; any failure falls back to spawn.
export async function startManagedStudioProcess({
  binPath,
  args,
  dataDir,
  env,
  logFd,
  logPath = path.join(dataDir, 'backend.log'),
  platform = process.platform,
  spawnFn = spawn,
  proxy,
  cimLaunchFn,
  pidWaitMs
} = {}) {
  const breakaway = shouldBreakawayStudioLaunch({ platform, spawnFn, proxy, dataDir, cimLaunchFn })
    && (cimLaunchFn || process.platform === 'win32');
  if (breakaway) {
    try {
      return await launchStudioBreakaway({ binPath, args, dataDir, env, logPath, cimLaunchFn, pidWaitMs });
    } catch (err) {
      try {
        fs.appendFileSync(logPath, `Windows job breakaway launch failed (${err.message}); checking for an already started service before spawn fallback\n`);
      } catch {}
      // A WMI helper can start the backend even when the PID handshake fails.
      // Adopt that process instead of spawning a second instance inside the job.
      if (process.platform === 'win32') {
        const existing = verifiedStudioPid(dataDir, platform, undefined, binPath);
        if (existing) return fakeChild(existing);
      }
    }
  }
  return spawnStudioChild(spawnFn, binPath, args, { dataDir, env, logFd });
}
