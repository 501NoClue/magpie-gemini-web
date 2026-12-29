import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureStudio, ensureStudioConfig, readStudioEnv } from '../lib/studio-native.mjs';
import { hasStudioAuthArg } from '../lib/studio/process.mjs';
import { processAlive } from '../lib/proc.mjs';
import {
  BREAKAWAY_HELPER_SCRIPT,
  BREAKAWAY_LEFTOVERS,
  BREAKAWAY_PID,
  BREAKAWAY_SCRIPT,
  BREAKAWAY_SPEC,
  breakawayHelperCommandLine,
  cimCreateCommand,
  quoteWindowsArg,
  shouldBreakawayStudioLaunch,
  startManagedStudioProcess,
  windowsStudioArguments,
  windowsStudioCommandLine
} from '../lib/studio/win-breakaway.mjs';

function tempDir(t, name = 'studio-breakaway-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 }); } catch {}
  });
  return dir;
}

async function stopPid(pid) {
  if (!pid) return;
  try { process.kill(pid); } catch {}
  const deadline = Date.now() + 5000;
  while (processAlive(pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function waitForChildExit(child, timeoutMs = 5000) {
  if (!child) return Promise.resolve();
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, timeoutMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once('exit', done);
    child.once('close', done);
    if (child.exitCode !== null || child.signalCode !== null) done();
  });
}

function writeLivePid(pidPath, pid = process.pid) {
  fs.writeFileSync(pidPath, `${pid}\n`);
}

function powershellExe() {
  const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

describe('Windows Studio Job Object breakaway', () => {
  it('quotes CommandLineToArgvW arguments, including spaces and trailing slashes', () => {
    assert.equal(quoteWindowsArg('-open-ui=false'), '-open-ui=false');
    assert.equal(quoteWindowsArg('-auth=C:\\data\\auth'), '-auth=C:\\data\\auth');
    assert.equal(quoteWindowsArg('-auth=C:\\data dir\\auth'), '"-auth=C:\\data dir\\auth"');
    assert.equal(quoteWindowsArg('C:\\Program Files\\aistudio2api.exe'), '"C:\\Program Files\\aistudio2api.exe"');
    assert.equal(quoteWindowsArg('say "hello"'), '"say \\"hello\\""');
    assert.equal(quoteWindowsArg('C:\\data dir\\'), '"C:\\data dir\\\\"');
    assert.equal(quoteWindowsArg(''), '""');
  });

  it('builds a command line that keeps -open-ui=false -auth= last and matches hasStudioAuthArg', t => {
    const dataDir = 'C:\\Users\\me\\App Data\\magpie-ai-studio';
    const authDir = `${dataDir}\\auth`;
    const args = ['-open-ui=false', `-auth=${authDir}`];
    const command = windowsStudioCommandLine(`${dataDir}\\aistudio2api.exe`, args);
    assert.equal(
      command,
      `"C:\\Users\\me\\App Data\\magpie-ai-studio\\aistudio2api.exe" -open-ui=false "-auth=${authDir}"`
    );
    assert.equal(windowsStudioArguments(args), `-open-ui=false "-auth=${authDir}"`);
    if (process.platform === 'win32') {
      const liveDir = path.join(tempDir(t, 'studio-breakaway-auth-'), 'App Data', 'magpie-ai-studio');
      fs.mkdirSync(path.join(liveDir, 'auth'), { recursive: true });
      const liveAuth = path.resolve(liveDir, 'auth');
      const liveCommand = windowsStudioCommandLine(path.join(liveDir, 'aistudio2api.exe'), [
        '-open-ui=false',
        `-auth=${liveAuth}`
      ]);
      assert.equal(hasStudioAuthArg(process.pid, liveDir, 'win32', () => liveCommand), true);
    }
  });

  it('keeps cmd metacharacters and %PATH% literal in the service command line and helper argv', () => {
    const dataDir = 'C:\\Users\\a&b|c<d>e^f\\100%PATH%\\say "hi"\\App Data';
    const binPath = `${dataDir}\\aistudio2api.exe`;
    const authDir = `${dataDir}\\auth`;
    const logPath = `${dataDir}\\backend.log`;
    const args = ['-open-ui=false', `-auth=${authDir}`];
    const command = windowsStudioCommandLine(binPath, args);
    assert.match(command, /a&b\|c<d>e\^f/);
    assert.match(command, /100%PATH%/);
    assert.match(command, /say \\"hi\\"/);
    assert.match(command, /-open-ui=false/);
    assert.match(command, /-auth=/);
    assert.doesNotMatch(command, /cmd\.exe/i);
    assert.doesNotMatch(command, />>/);

    const helper = breakawayHelperCommandLine(
      `${dataDir}\\${BREAKAWAY_SCRIPT}`,
      `${dataDir}\\${BREAKAWAY_SPEC}`
    );
    assert.match(helper, /powershell\.exe/);
    assert.match(helper, /a&b\|c<d>e\^f/);
    assert.match(helper, /100%PATH%/);
    assert.doesNotMatch(helper, /cmd\.exe/i);
    assert.doesNotMatch(helper, /\/c /);
    assert.equal(logPath.includes('%PATH%'), true);
  });

  it('writes a breakaway spec that preserves metacharacter bin, auth, and log paths', async t => {
    const dataDir = tempDir(t, 'studio-breakaway-spec-meta-');
    fs.writeFileSync(path.join(dataDir, '.env'), 'PROXY=\n');
    const binPath = path.join(dataDir, 'a&b 100%PATH% aistudio2api.exe');
    const authDir = path.join(dataDir, 'auth & more');
    const logPath = path.join(dataDir, 'backend & log.log');
    const args = ['-open-ui=false', `-auth=${authDir}`];
    let spec;
    await startManagedStudioProcess({
      binPath,
      args,
      dataDir,
      env: { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' },
      logPath,
      platform: 'win32',
      pidWaitMs: 1000,
      cimLaunchFn: async info => {
        spec = JSON.parse(fs.readFileSync(info.specPath, 'utf8'));
        assert.equal(info.binPath, binPath);
        assert.deepEqual(info.args, args);
        assert.match(info.commandLine, /powershell\.exe/);
        assert.doesNotMatch(info.commandLine, /cmd\.exe/i);
        writeLivePid(info.pidPath);
        return { helperPid: 9999999 };
      }
    });
    assert.equal(spec.bin, binPath);
    assert.deepEqual(spec.args, args);
    assert.equal(spec.log, logPath);
    assert.equal(spec.commandLine, windowsStudioCommandLine(binPath, args));
    assert.match(spec.commandLine, /100%PATH%/);
    assert.match(spec.commandLine, /auth & more/);
    assert.doesNotMatch(JSON.stringify(spec), /cmd\.exe/i);
  });

  it('uses CIM only for a real Windows spawn with .env and no plugin proxy override', t => {
    const dataDir = tempDir(t);
    fs.writeFileSync(path.join(dataDir, '.env'), 'PROXY=\n');
    assert.equal(shouldBreakawayStudioLaunch({ platform: 'linux', dataDir }), false);
    assert.equal(shouldBreakawayStudioLaunch({ platform: 'win32', dataDir }), true);
    assert.equal(shouldBreakawayStudioLaunch({ platform: 'win32', dataDir, spawnFn: () => {} }), false);
    assert.equal(shouldBreakawayStudioLaunch({
      platform: 'win32', dataDir, spawnFn: () => {}, cimLaunchFn: async () => {}
    }), true);
    assert.equal(shouldBreakawayStudioLaunch({
      platform: 'win32', dataDir, proxy: 'http://127.0.0.1:7890'
    }), false);
    const saved = process.env.AI_STUDIO_PROXY;
    process.env.AI_STUDIO_PROXY = 'http://127.0.0.1:7891';
    t.after(() => {
      if (saved === undefined) delete process.env.AI_STUDIO_PROXY;
      else process.env.AI_STUDIO_PROXY = saved;
    });
    assert.equal(shouldBreakawayStudioLaunch({ platform: 'win32', dataDir }), false);
    delete process.env.AI_STUDIO_PROXY;
    fs.rmSync(path.join(dataDir, '.env'));
    assert.equal(shouldBreakawayStudioLaunch({ platform: 'win32', dataDir }), false);
  });

  it('CIM create hides the window and the helper starts the service without cmd.exe', () => {
    const command = cimCreateCommand();
    assert.match(command, /Invoke-CimMethod -ClassName Win32_Process -MethodName Create/);
    assert.match(command, /Win32_ProcessStartup/);
    assert.match(command, /ShowWindow = \[uint16\]0/);
    assert.match(command, /\$env:STUDIO_CIM_COMMAND/);
    assert.match(command, /\$env:STUDIO_CIM_CWD/);
    assert.doesNotMatch(command, /ADMIN_PASSWORD|PROXY_API_KEY|HTTP_PROXY/);
    assert.doesNotMatch(command, /cmd\.exe/i);

    assert.match(BREAKAWAY_HELPER_SCRIPT, /CreateProcess\(/);
    assert.match(BREAKAWAY_HELPER_SCRIPT, /spec\.bin/);
    assert.match(BREAKAWAY_HELPER_SCRIPT, /spec\.commandLine/);
    assert.match(BREAKAWAY_HELPER_SCRIPT, /spec\.log/);
    assert.match(BREAKAWAY_HELPER_SCRIPT, /spec\.pidFile/);
    assert.match(BREAKAWAY_HELPER_SCRIPT, /OPEN_ALWAYS/);
    assert.match(BREAKAWAY_HELPER_SCRIPT, /FILE_END/);
    assert.doesNotMatch(BREAKAWAY_HELPER_SCRIPT, /cmd\.exe/i);
    assert.doesNotMatch(BREAKAWAY_HELPER_SCRIPT, /spec\.cmdArguments/);
    assert.doesNotMatch(BREAKAWAY_HELPER_SCRIPT, /ProcessStartInfo/);

    const helper = breakawayHelperCommandLine(
      'C:\\data dir\\.studio-breakaway.ps1',
      'C:\\data dir\\backend.breakaway.json'
    );
    assert.match(helper, /powershell\.exe/);
    assert.match(helper, /-WindowStyle Hidden/);
    assert.match(helper, /"-File"|-File/);
    assert.match(helper, /"C:\\data dir\\\.studio-breakaway\.ps1"/);
    assert.doesNotMatch(helper, /ADMIN_PASSWORD|secret/);
    assert.doesNotMatch(helper, /cmd\.exe/i);
  });

  it('records the helper PID, passes cleanEnv, and deletes the secret spec afterwards', async t => {
    const dataDir = tempDir(t, 'studio-breakaway-launch-');
    fs.writeFileSync(path.join(dataDir, '.env'), 'PROXY=\n');
    const env = {
      PATH: process.env.PATH,
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      LISTEN_ADDR: '127.0.0.1:2048',
      ADMIN_PASSWORD: 'secret-admin'
    };
    let seen;
    const child = await startManagedStudioProcess({
      binPath: path.join(dataDir, 'aistudio2api.exe'),
      args: ['-open-ui=false', `-auth=${path.join(dataDir, 'auth')}`],
      dataDir,
      env,
      platform: 'win32',
      pidWaitMs: 1000,
      cimLaunchFn: async info => {
        seen = info;
        const spec = JSON.parse(fs.readFileSync(info.specPath, 'utf8'));
        assert.equal(spec.bin, info.binPath);
        assert.deepEqual(spec.args, info.args);
        assert.equal(spec.commandLine, windowsStudioCommandLine(info.binPath, info.args));
        assert.equal(spec.cwd, dataDir);
        assert.equal(spec.log, path.join(dataDir, 'backend.log'));
        assert.equal('cmd' in spec, false);
        assert.equal('cmdArguments' in spec, false);
        assert.deepEqual(spec.envKeys.includes('HTTPS_PROXY'), true);
        assert.equal(spec.envValues[spec.envKeys.indexOf('HTTPS_PROXY')], '');
        assert.equal(spec.envValues[spec.envKeys.indexOf('ADMIN_PASSWORD')], 'secret-admin');
        assert.doesNotMatch(info.commandLine, /secret-admin/);
        assert.doesNotMatch(info.commandLine, /cmd\.exe/i);
        assert.match(info.commandLine, /powershell\.exe/);
        assert.match(info.commandLine, /\.studio-breakaway\.ps1/);
        writeLivePid(info.pidPath);
        return { helperPid: 9999999 };
      }
    });
    assert.equal(child.pid, process.pid);
    assert.equal(child.breakaway, true);
    assert.equal(seen.env.ADMIN_PASSWORD, 'secret-admin');
    for (const name of BREAKAWAY_LEFTOVERS) {
      assert.equal(fs.existsSync(path.join(dataDir, name)), false);
    }
  });

  it('keeps the live service PID when the WMI helper has already exited', async t => {
    const dataDir = tempDir(t, 'studio-breakaway-helper-exit-');
    fs.writeFileSync(path.join(dataDir, '.env'), 'PROXY=\n');
    const child = await startManagedStudioProcess({
      binPath: path.join(dataDir, 'aistudio2api.exe'),
      args: ['-open-ui=false', `-auth=${path.join(dataDir, 'auth')}`],
      dataDir,
      env: { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' },
      platform: 'win32',
      pidWaitMs: 1000,
      cimLaunchFn: async info => {
        writeLivePid(info.pidPath);
        return { helperPid: 9999999 };
      }
    });
    assert.equal(child.pid, process.pid);
    assert.equal(child.breakaway, true);
  });

  it('falls back to spawn when CIM fails, a proxy override is set, or spawnFn is injected', async t => {
    const dataDir = tempDir(t, 'studio-breakaway-fallback-');
    fs.writeFileSync(path.join(dataDir, '.env'), 'PROXY=\n');
    const logPath = path.join(dataDir, 'backend.log');
    fs.writeFileSync(logPath, '');
    const args = ['-open-ui=false', `-auth=${path.join(dataDir, 'auth')}`];
    const env = { HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' };

    const launches = [];
    const spawnFn = (file, spawnArgs, options) => {
      launches.push({ file, spawnArgs, options });
      return { pid: 4242, on() {}, unref() {} };
    };

    const failed = await startManagedStudioProcess({
      binPath: path.join(dataDir, 'aistudio2api.exe'),
      args,
      dataDir,
      env,
      platform: 'win32',
      spawnFn,
      pidWaitMs: 200,
      cimLaunchFn: async () => { throw new Error('CIM unavailable'); }
    });
    assert.equal(failed.pid, 4242);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].spawnArgs, args);
    assert.equal(launches[0].options.detached, true);
    assert.equal(launches[0].options.windowsHide, true);
    assert.equal(launches[0].options.env, env);

    launches.length = 0;
    let cimCalled = 0;
    const proxied = await startManagedStudioProcess({
      binPath: path.join(dataDir, 'aistudio2api.exe'),
      args,
      dataDir,
      env,
      platform: 'win32',
      spawnFn,
      proxy: 'http://127.0.0.1:7890',
      cimLaunchFn: async () => { cimCalled++; }
    });
    assert.equal(proxied.pid, 4242);
    assert.equal(cimCalled, 0);
    assert.equal(launches.length, 1);

    launches.length = 0;
    const injected = await startManagedStudioProcess({
      binPath: path.join(dataDir, 'aistudio2api.exe'),
      args,
      dataDir,
      env,
      platform: 'win32',
      spawnFn
    });
    assert.equal(injected.pid, 4242);
    assert.equal(launches.length, 1);
  });

  it('ensureStudio records the breakaway PID and launch metadata', {
    skip: process.platform !== 'win32'
  }, async t => {
    const dataDir = path.join(tempDir(t, 'studio-breakaway-ensure-'), 'data dir');
    ensureStudioConfig(dataDir);
    const bin = path.join(dataDir, 'aistudio2api.exe');
    fs.writeFileSync(bin, 'stand-in');
    const savedProxy = process.env.AI_STUDIO_PROXY;
    const savedHttps = process.env.HTTPS_PROXY;
    delete process.env.AI_STUDIO_PROXY;
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9393';
    t.after(() => {
      if (savedProxy === undefined) delete process.env.AI_STUDIO_PROXY;
      else process.env.AI_STUDIO_PROXY = savedProxy;
      if (savedHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = savedHttps;
    });

    let started = false;
    let seen;
    const fetchFn = async url => {
      if (!started) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      if (url.includes('/api/auth/login')) {
        return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=t; Path=/', 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/status')) {
        return Response.json({ version: 'v0.3.7', running: true, ready: true, state: 'RUNNING', accounts: { total: 0 } });
      }
      return Response.json({ object: 'list', data: [] });
    };

    const local = await ensureStudio({
      dataDir,
      platform: 'win32',
      fetchFn,
      managementOnly: true,
      pidWaitMs: 1000,
      cimLaunchFn: async info => {
        seen = info;
        started = true;
        writeLivePid(info.pidPath);
        return { helperPid: 9999999 };
      }
    });
    assert.equal(local.dataDir, dataDir);
    assert.equal(Number(fs.readFileSync(path.join(dataDir, 'backend.pid'), 'utf8').trim()), process.pid);
    const record = JSON.parse(fs.readFileSync(path.join(dataDir, 'backend.launch.json'), 'utf8'));
    assert.equal(record.pid, process.pid);
    assert.equal(record.proxy, null);
    assert.equal(record.proxyEnv, 'none');
    assert.equal(path.resolve(record.authDir), path.resolve(dataDir, 'auth'));
    assert.equal(seen.env.HTTPS_PROXY, '');
    assert.equal(seen.env.HTTP_PROXY, '');
    assert.equal(seen.env.ALL_PROXY, '');
    assert.equal('PROXY' in seen.env, false);
    assert.equal(seen.env.LISTEN_ADDR, `127.0.0.1:${local.port}`);
    assert.match(seen.commandLine, /powershell\.exe/);
    assert.match(seen.commandLine, /\.studio-breakaway\.ps1/);
    assert.match(seen.commandLine, /backend\.breakaway\.json/);
    assert.doesNotMatch(seen.commandLine, /cmd\.exe/i);
    assert.equal(seen.args[0], '-open-ui=false');
    assert.ok(seen.args[1].startsWith('-auth='));
    assert.match(windowsStudioCommandLine(seen.binPath, seen.args), /-open-ui=false/);
    assert.equal(readStudioEnv(dataDir).LISTEN_ADDR, seen.env.LISTEN_ADDR);
    assert.equal(fs.existsSync(path.join(dataDir, BREAKAWAY_SPEC)), false);
  });

  it('ensureStudio keeps spawn when studio.proxy must be passed in the environment', {
    skip: process.platform !== 'win32'
  }, async t => {
    const dataDir = path.join(tempDir(t, 'studio-breakaway-proxy-'), 'proxy dir');
    ensureStudioConfig(dataDir);
    fs.writeFileSync(path.join(dataDir, 'aistudio2api.exe'), 'stand-in');
    let spawned = 0;
    let cimCalled = 0;
    const fetchFn = async url => {
      if (!spawned) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      if (url.includes('/api/auth/login')) {
        return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=t; Path=/', 'Content-Type': 'application/json' } });
      }
      if (url.includes('/api/status')) {
        return Response.json({ version: 'v0.3.7', running: true, ready: true, state: 'RUNNING', accounts: { total: 0 } });
      }
      return Response.json({ object: 'list', data: [] });
    };
    await ensureStudio({
      dataDir,
      platform: 'win32',
      fetchFn,
      managementOnly: true,
      proxy: 'http://127.0.0.1:7890',
      spawnFn: (_file, _args, options) => {
        spawned++;
        assert.equal(options.env.PROXY, 'http://127.0.0.1:7890');
        return { pid: process.pid, on() {}, unref() {} };
      },
      cimLaunchFn: async () => { cimCalled++; }
    });
    assert.equal(spawned, 1);
    assert.equal(cimCalled, 0);
  });

  it('helper CreateProcess keeps metacharacter paths and appends backend.log', {
    skip: process.platform !== 'win32',
    timeout: 30000
  }, async t => {
    const root = tempDir(t, 'studio-breakaway-meta-');
    const dataDir = path.join(root, 'a&b 100%PATH% ^caret');
    fs.mkdirSync(path.join(dataDir, 'auth'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.env'), 'PROXY=\n');
    fs.writeFileSync(path.join(dataDir, 'backend.log'), 'prior-log\n');
    const marker = path.join(dataDir, 'probe.json');
    const probe = path.join(dataDir, 'probe.cjs');
    fs.writeFileSync(probe, [
      "'use strict';",
      "const fs = require('node:fs');",
      "fs.writeSync(1, 'probe-out\\n');",
      "fs.writeSync(2, 'probe-err\\n');",
      'fs.writeFileSync(process.env.BREAKAWAY_MARKER, JSON.stringify({',
      '  argv: process.argv,',
      '  cwd: process.cwd(),',
      '  https: process.env.HTTPS_PROXY,',
      '  marker: process.env.BREAKAWAY_MARKER',
      '}));',
      'setTimeout(() => {}, 30000);',
      ''
    ].join('\n'));

    const authDir = path.join(dataDir, 'auth');
    const args = [probe, '-open-ui=false', `-auth=${authDir}`];
    let launchedPid;
    let helper;
    try {
      const child = await startManagedStudioProcess({
        binPath: process.execPath,
        args,
        dataDir,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HTTPS_PROXY: '',
          HTTP_PROXY: '',
          ALL_PROXY: '',
          BREAKAWAY_MARKER: marker
        },
        platform: 'win32',
        pidWaitMs: 20000,
        cimLaunchFn: async info => {
          helper = spawn(powershellExe(), [
            '-NoProfile',
            '-NonInteractive',
            '-WindowStyle', 'Hidden',
            '-ExecutionPolicy', 'Bypass',
            '-File',
            path.join(dataDir, BREAKAWAY_SCRIPT),
            info.specPath
          ], {
            cwd: os.tmpdir(),
            stdio: 'ignore',
            windowsHide: true
          });
          return { helperPid: helper.pid };
        }
      });
      launchedPid = child.pid;
      assert.equal(child.breakaway, true);
      assert.equal(processAlive(child.pid), true);

      const deadline = Date.now() + 10000;
      while (!fs.existsSync(marker) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      const seen = JSON.parse(fs.readFileSync(marker, 'utf8'));
      assert.equal(seen.argv[1], probe);
      assert.equal(seen.argv[2], '-open-ui=false');
      assert.equal(seen.argv[3], `-auth=${authDir}`);
      assert.equal(path.resolve(seen.cwd), path.resolve(dataDir));
      assert.equal(seen.https, '');

      const logPath = path.join(dataDir, 'backend.log');
      const logDeadline = Date.now() + 5000;
      let log = fs.readFileSync(logPath, 'utf8');
      while ((!/probe-out/.test(log) || !/probe-err/.test(log)) && Date.now() < logDeadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        log = fs.readFileSync(logPath, 'utf8');
      }
      assert.match(log, /prior-log/);
      assert.match(log, /probe-out/);
      assert.match(log, /probe-err/);
    } finally {
      await stopPid(launchedPid);
      if (helper?.pid && processAlive(helper.pid)) {
        try { helper.kill(); } catch {}
      }
      await waitForChildExit(helper);
    }
  });
});
