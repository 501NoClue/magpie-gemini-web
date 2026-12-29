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
export const BREAKAWAY_LEFTOVERS = [BREAKAWAY_SPEC, BREAKAWAY_PID, BREAKAWAY_SCRIPT];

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

export function clearBreakawayFiles(dataDir) {
  for (const name of BREAKAWAY_LEFTOVERS) {
    try { fs.rmSync(path.join(dataDir, name), { force: true }); } catch {}
  }
}

// Helper started by WMI, outside the plugin host Job Object. It applies cleanEnv
// and CreateProcess()s aistudio2api.exe directly with inherited backend.log handles.
// cmd.exe is never used, so &, |, <, >, ^, and %PATH% in paths stay literal.
export const BREAKAWAY_HELPER_SCRIPT = [
  'param([Parameter(Mandatory=$true)][string]$SpecPath)',
  '$ErrorActionPreference = "Stop"',
  '$spec = [IO.File]::ReadAllText($SpecPath, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json',
  '$native = @\'',
  'using System;',
  'using System.ComponentModel;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class MagpieStudioBreakaway {',
  '  const uint GENERIC_READ = 0x80000000;',
  '  const uint GENERIC_WRITE = 0x40000000;',
  '  const uint FILE_SHARE_READ = 1;',
  '  const uint FILE_SHARE_WRITE = 2;',
  '  const uint OPEN_EXISTING = 3;',
  '  const uint OPEN_ALWAYS = 4;',
  '  const uint FILE_ATTRIBUTE_NORMAL = 0x80;',
  '  const uint FILE_END = 2;',
  '  const int STARTF_USESTDHANDLES = 0x100;',
  '  const int STARTF_USESHOWWINDOW = 1;',
  '  const uint CREATE_UNICODE_ENVIRONMENT = 0x400;',
  '  const uint CREATE_NO_WINDOW = 0x08000000;',
  '  const short SW_HIDE = 0;',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  struct SECURITY_ATTRIBUTES {',
  '    public int nLength;',
  '    public IntPtr lpSecurityDescriptor;',
  '    public int bInheritHandle;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]',
  '  struct STARTUPINFO {',
  '    public int cb;',
  '    public string lpReserved;',
  '    public string lpDesktop;',
  '    public string lpTitle;',
  '    public int dwX;',
  '    public int dwY;',
  '    public int dwXSize;',
  '    public int dwYSize;',
  '    public int dwXCountChars;',
  '    public int dwYCountChars;',
  '    public int dwFillAttribute;',
  '    public int dwFlags;',
  '    public short wShowWindow;',
  '    public short cbReserved2;',
  '    public IntPtr lpReserved2;',
  '    public IntPtr hStdInput;',
  '    public IntPtr hStdOutput;',
  '    public IntPtr hStdError;',
  '  }',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  struct PROCESS_INFORMATION {',
  '    public IntPtr hProcess;',
  '    public IntPtr hThread;',
  '    public int dwProcessId;',
  '    public int dwThreadId;',
  '  }',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  static extern IntPtr CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, ref SECURITY_ATTRIBUTES lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern uint SetFilePointer(IntPtr hFile, int lDistanceToMove, IntPtr lpDistanceToMoveHigh, uint dwMoveMethod);',
  '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
  '  static extern bool CreateProcess(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);',
  '  [DllImport("kernel32.dll", SetLastError = true)]',
  '  static extern bool CloseHandle(IntPtr hObject);',
  '  static IntPtr InvalidHandle() { return new IntPtr(-1); }',
  '  static string EnvironmentBlock(string[] keys, string[] values) {',
  '    var pairs = new System.Collections.Generic.List<string>();',
  '    if (keys != null) {',
  '      for (int i = 0; i < keys.Length; i++) {',
  '        if (string.IsNullOrEmpty(keys[i])) continue;',
  '        string value = (values != null && i < values.Length && values[i] != null) ? values[i] : "";',
  '        pairs.Add(keys[i] + "=" + value);',
  '      }',
  '    }',
  '    pairs.Sort(StringComparer.OrdinalIgnoreCase);',
  '    var block = new StringBuilder();',
  '    foreach (var pair in pairs) {',
  '      block.Append(pair);',
  '      block.Append("\\0");',
  '    }',
  '    block.Append("\\0");',
  '    return block.ToString();',
  '  }',
  '  public static int Start(string application, string commandLine, string cwd, string[] keys, string[] values, string logPath) {',
  '    var sa = new SECURITY_ATTRIBUTES();',
  '    sa.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES));',
  '    sa.bInheritHandle = 1;',
  '    IntPtr log = CreateFile(logPath, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);',
  '    if (log == InvalidHandle()) throw new Win32Exception(Marshal.GetLastWin32Error());',
  '    SetFilePointer(log, 0, IntPtr.Zero, FILE_END);',
  '    IntPtr nul = CreateFile("NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, ref sa, OPEN_EXISTING, 0, IntPtr.Zero);',
  '    if (nul == InvalidHandle()) {',
  '      CloseHandle(log);',
  '      throw new Win32Exception(Marshal.GetLastWin32Error());',
  '    }',
  '    IntPtr env = Marshal.StringToHGlobalUni(EnvironmentBlock(keys, values));',
  '    try {',
  '      var si = new STARTUPINFO();',
  '      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));',
  '      si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;',
  '      si.wShowWindow = SW_HIDE;',
  '      si.hStdInput = nul;',
  '      si.hStdOutput = log;',
  '      si.hStdError = log;',
  '      PROCESS_INFORMATION pi;',
  '      var cmd = new StringBuilder(commandLine);',
  '      bool ok = CreateProcess(application, cmd, IntPtr.Zero, IntPtr.Zero, true, CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, env, cwd, ref si, out pi);',
  '      if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());',
  '      CloseHandle(pi.hThread);',
  '      CloseHandle(pi.hProcess);',
  '      return pi.dwProcessId;',
  '    } finally {',
  '      Marshal.FreeHGlobal(env);',
  '      CloseHandle(nul);',
  '      CloseHandle(log);',
  '    }',
  '  }',
  '}',
  '\'@',
  'try {',
  '  Add-Type -TypeDefinition $native -Language CSharp',
  '  $keys = @($spec.envKeys)',
  '  $values = @($spec.envValues)',
  '  $exePid = [MagpieStudioBreakaway]::Start([string]$spec.bin, [string]$spec.commandLine, [string]$spec.cwd, [string[]]$keys, [string[]]$values, [string]$spec.log)',
  '  if (-not $exePid) { throw "Process start returned no PID" }',
  '  Set-Content -LiteralPath ([string]$spec.pidFile) -Value ([string]$exePid) -Encoding ASCII',
  '} catch {',
  '  try { Add-Content -LiteralPath ([string]$spec.log) -Value ("Windows breakaway helper failed: " + $_.Exception.Message) } catch {}',
  '  throw',
  '}',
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
  const { stdout } = await execFileAsync(powershellPath(), [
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

async function waitForHelperExit(helperPid, timeoutMs = 2000) {
  if (!helperPid) return;
  const deadline = Date.now() + timeoutMs;
  while (processAlive(helperPid) && Date.now() < deadline) await sleep(50);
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
    args,
    commandLine: windowsStudioCommandLine(binPath, args),
    cwd: dataDir,
    log: logPath,
    pidFile: pidPath,
    envKeys,
    envValues
  }) + '\n', { mode: 0o600 });

  const commandLine = breakawayHelperCommandLine(scriptPath, specPath);
  const launch = cimLaunchFn || defaultCimLaunch;
  let helperPid;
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
    helperPid = launched?.helperPid;
    const pid = await waitForPidFile(pidPath, pidWaitMs, helperPid);
    if (!pid) throw new Error('Windows breakaway launch did not report a live PID');
    return fakeChild(pid);
  } finally {
    // PowerShell can keep the helper script locked until it exits.
    await waitForHelperExit(helperPid);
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

function spawnLogFd(logFd, logPath) {
  if (logFd !== undefined && logFd !== null) return { fd: logFd, owned: false };
  return { fd: fs.openSync(logPath, 'a', 0o600), owned: true };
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
  const opened = spawnLogFd(logFd, logPath);
  try {
    return spawnStudioChild(spawnFn, binPath, args, { dataDir, env, logFd: opened.fd });
  } finally {
    if (opened.owned) {
      try { fs.closeSync(opened.fd); } catch {}
    }
  }
}
