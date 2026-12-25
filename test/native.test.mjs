import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import {
  BACKEND_VERSION,
  PINNED_BINARIES,
  pinnedBinary,
  binaryPath,
  installBackend,
  startBackend,
  ensureBackend,
  statusBackend,
  cleanBackend,
  computeFileHash
} from '../lib/native.mjs';
import { processAlive } from '../lib/proc.mjs';

function makeTempDir() {
  const dir = path.join(os.tmpdir(), `magpie-test-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function waitForChildExit(child, exited, timeoutMs = 8000) {
  let timer;
  try {
    await Promise.race([
      exited,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`child ${child?.pid ?? 'unknown'} did not exit within ${timeoutMs}ms`));
        }, timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function stopAndReap(child, exited) {
  if (!child) return;
  try {
    if (child.pid && processAlive(child.pid)) child.kill('SIGKILL');
  } catch {}
  try {
    await waitForChildExit(child, exited, 8000);
  } catch {}
  const deadline = Date.now() + 3000;
  while (child.pid && processAlive(child.pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

async function removeDirWithRetry(dir) {
  let lastErr;
  for (let attempt = 1; attempt <= 25; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      lastErr = err;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  throw lastErr;
}

describe('22. Setup helper hash mismatch/download failure no executable installed', () => {
  it('aborts on download failure and leaves no executable', async () => {
    const dataDir = makeTempDir();
    const fakeFetch = async () => new Response('Not Found', { status: 404 });

    await assert.rejects(
      async () => installBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        fetchFn: fakeFetch
      }),
      /Failed to download binary: HTTP 404/
    );

    const binPath = path.join(dataDir, 'bin', 'gemini-web2api-go');
    assert.equal(fs.existsSync(binPath), false);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('aborts on SHA256 mismatch, deletes temp file and leaves no executable', async () => {
    const dataDir = makeTempDir();
    const dummyContent = Buffer.from('malicious or corrupted binary bytes');
    const fakeFetch = async () => new Response(dummyContent, { status: 200 });

    const expectedHash = '0000000000000000000000000000000000000000000000000000000000000000';

    await assert.rejects(
      async () => installBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        expectedHash,
        fetchFn: fakeFetch
      }),
      /SHA256 checksum mismatch/
    );

    const binPath = path.join(dataDir, 'bin', 'gemini-web2api-go');
    assert.equal(fs.existsSync(binPath), false);

    // Ensure no leftover tmp files in bin
    const binDir = path.join(dataDir, 'bin');
    const files = fs.readdirSync(binDir);
    assert.deepEqual(files, []);

    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});

describe('23. Native helper config/secrets creation reuse modes 600 without values in stdout, loopback restriction', () => {
  it('creates config.json and secrets.json with mode 0600 without logging secret values', async () => {
    const dataDir = makeTempDir();
    const validContent = Buffer.from('valid dummy binary content');
    const validHash = crypto.createHash('sha256').update(validContent).digest('hex');
    const fakeFetch = async () => new Response(validContent, { status: 200 });

    // Capture stdout
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));

    try {
      const res = await installBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        expectedHash: validHash,
        fetchFn: fakeFetch
      });

      const configStat = fs.statSync(res.configPath);
      const secretsStat = fs.statSync(res.secretsPath);
      assert.ok(configStat.isFile());
      assert.ok(secretsStat.isFile());
      if (process.platform !== 'win32') {
        // Check mode ends in 600 (permission rw-------)
        assert.equal(configStat.mode & 0o777, 0o600);
        assert.equal(secretsStat.mode & 0o777, 0o600);
      }

      const config = JSON.parse(fs.readFileSync(res.configPath, 'utf8'));
      assert.equal(config.host, '127.0.0.1');
      assert.equal(config.port, 8083);
      assert.equal(config.temporary_chat, true);
      assert.equal(config.strict_model, true);
      assert.equal(Object.hasOwn(config, 'fallback_direct'), false);

      const secrets = JSON.parse(fs.readFileSync(res.secretsPath, 'utf8'));
      assert.ok(secrets.apiKey.startsWith('gw_'));
      assert.equal(secrets.apiKey.length, 67); // 'gw_' + 64 hex chars
      assert.equal(secrets.adminToken.length, 64);

      // Verify no secrets leaked to stdout
      const allLogs = logs.join('\n');
      assert.equal(allLogs.includes(secrets.apiKey), false);
      assert.equal(allLogs.includes(secrets.adminToken), false);

      // Reuse test: running install again does NOT overwrite config or secrets
      const firstApiKey = secrets.apiKey;
      await installBackend({
        dataDir,
        platform: 'darwin',
        arch: 'arm64',
        expectedHash: validHash,
        fetchFn: fakeFetch
      });

      const secretsAfter = JSON.parse(fs.readFileSync(res.secretsPath, 'utf8'));
      assert.equal(secretsAfter.apiKey, firstApiKey);
    } finally {
      console.log = origLog;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('enforces loopback host restriction (strictly 127.0.0.1)', () => {
    const dataDir = makeTempDir();
    const validContent = Buffer.from('binary');
    const validHash = crypto.createHash('sha256').update(validContent).digest('hex');

    fs.mkdirSync(path.join(dataDir, 'bin'), { recursive: true });
    const binPath = binaryPath(dataDir);
    fs.writeFileSync(binPath, validContent, { mode: 0o700 });

    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({
      apiKey: 'gw_key',
      adminToken: 'token'
    }), { mode: 0o600 });

    // Host set to 0.0.0.0 should be rejected by startBackend
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      host: '0.0.0.0',
      port: 8083
    }), { mode: 0o600 });

    assert.throws(
      () => startBackend({ dataDir, expectedHash: validHash }),
      /Security validation failed: host must be strictly 127.0.0.1/
    );

    // Host set to 127.0.0.1 should pass validation
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      host: '127.0.0.1',
      port: 8083
    }), { mode: 0o600 });

    let spawnedArgs = null;
    let spawnedEnv = null;
    const fakeSpawn = (bin, args, opts) => {
      spawnedArgs = args;
      spawnedEnv = opts.env;
      return {
        on: () => {},
        kill: () => {}
      };
    };

    startBackend({ dataDir, expectedHash: validHash, spawnFn: fakeSpawn, exitFn: () => {} });
    assert.deepEqual(spawnedArgs, ['--config', path.join(dataDir, 'config.json'), '--db', path.join(dataDir, 'gemini.db')]);
    assert.equal(spawnedEnv.API_KEY, 'gw_key');
    assert.equal(spawnedEnv.ADMIN_TOKEN, 'token');

    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('handles spawn failure on startBackend cleanly without unhandled error', () => {
    const dataDir = makeTempDir();
    const validContent = Buffer.from('binary');
    const validHash = crypto.createHash('sha256').update(validContent).digest('hex');

    fs.mkdirSync(path.join(dataDir, 'bin'), { recursive: true });
    fs.writeFileSync(binaryPath(dataDir), validContent, { mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({
      apiKey: 'gw_key',
      adminToken: 'token'
    }), { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      host: '127.0.0.1',
      port: 8083
    }), { mode: 0o600 });

    const errorsLogged = [];
    const origErr = console.error;
    console.error = (...args) => errorsLogged.push(args.join(' '));

    const origExitCode = process.exitCode;
    const initialSigIntCount = process.listenerCount('SIGINT');

    const fakeChild = new EventEmitter();
    fakeChild.kill = () => {};

    try {
      startBackend({
        dataDir,
        expectedHash: validHash,
        spawnFn: () => fakeChild,
        exitFn: () => {}
      });

      assert.equal(process.listenerCount('SIGINT'), initialSigIntCount + 1);

      fakeChild.emit('error', new Error('spawn ENOENT'));

      assert.equal(process.exitCode, 1);
      assert.equal(process.listenerCount('SIGINT'), initialSigIntCount);
      assert.ok(errorsLogged.some(msg => msg.includes('Failed to start backend process')));
    } finally {
      process.exitCode = origExitCode;
      console.error = origErr;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('statusBackend reads loopback status and prints version/models without leaking secrets', async () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
      host: '127.0.0.1',
      port: 8083
    }));

    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(' '));

    const fakeFetch = async (url) => {
      assert.equal(url, 'http://127.0.0.1:8083/');
      return new Response(JSON.stringify({
        status: 'ok',
        version: '4.21.0',
        models: ['gemini-2.5-flash', 'gemini-3.1-pro']
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };

    try {
      const res = await statusBackend({ dataDir, fetchFn: fakeFetch });
      assert.equal(res.version, '4.21.0');
      assert.deepEqual(res.models, ['gemini-2.5-flash', 'gemini-3.1-pro']);
      const allLogs = logs.join('\n');
      assert.match(allLogs, /Backend status: ok/);
      assert.match(allLogs, /Version: 4.21.0/);
    } finally {
      console.log = origLog;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('strict_model on existing installer configs', () => {
  async function install(dataDir, bytes) {
    const expectedHash = crypto.createHash('sha256').update(bytes).digest('hex');
    fs.mkdirSync(path.join(dataDir, 'bin'), { recursive: true });
    fs.writeFileSync(binaryPath(dataDir), bytes);
    await installBackend({
      dataDir,
      platform: process.platform,
      arch: process.arch,
      expectedHash,
      fetchFn: async () => { throw new Error('no download'); }
    });
  }

  it('adds strict_model to a config that never set it and keeps an explicit value', async () => {
    const dataDir = makeTempDir();
    const configPath = path.join(dataDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      host: '127.0.0.1', port: 8083, temporary_chat: false, custom: 'keep'
    }));
    try {
      await install(dataDir, Buffer.from('binary'));
      const adopted = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(adopted.strict_model, true);
      assert.equal(adopted.temporary_chat, false);
      assert.equal(adopted.custom, 'keep');
      assert.equal(adopted.port, 8083);
      assert.equal(Object.hasOwn(adopted, 'fallback_direct'), false);
      if (process.platform !== 'win32') assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);

      adopted.strict_model = false;
      fs.writeFileSync(configPath, JSON.stringify(adopted));
      const keptBytes = fs.readFileSync(configPath);
      await install(dataDir, Buffer.from('binary'));
      assert.deepEqual(fs.readFileSync(configPath), keptBytes);
      const kept = JSON.parse(keptBytes);
      assert.equal(kept.strict_model, false);
      assert.equal(kept.temporary_chat, false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('Wave 2B native lifecycle regressions', () => {
  it('recovers immediately from a dead-PID .setup.lock instead of hanging 10 minutes (#83/#136)', async () => {
    const dataDir = makeTempDir();
    const content = Buffer.from('locked binary fixture');
    const expectedHash = crypto.createHash('sha256').update(content).digest('hex');
    const lockPath = path.join(dataDir, '.setup.lock');
    // Dead PID (far above OS pid limit) written with a fresh timestamp
    fs.writeFileSync(lockPath, `2147483000\n${Date.now()}\ndead-token\n`, { mode: 0o600 });
    try {
      const started = Date.now();
      await installBackend({
        dataDir,
        platform: process.platform,
        arch: process.arch,
        expectedHash,
        url: 'http://fixture.invalid/bin',
        fetchFn: async () => new Response(content, { status: 200 })
      });
      assert.ok(Date.now() - started < 3000, 'dead-PID lock must be reclaimed immediately');
      assert.equal(fs.existsSync(lockPath), false);
      assert.equal(computeFileHash(binaryPath(dataDir)), expectedHash);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('fast-fails when spawned child exits early or emits spawn error, and attaches backend.log tail', async () => {
    const dataDir = makeTempDir();
    const bin = binaryPath(dataDir);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const bytes = Buffer.from('early-exit-bin');
    fs.writeFileSync(bin, bytes, { mode: 0o700 });
    const hash = computeFileHash(bin);
    fs.writeFileSync(path.join(dataDir, 'argon-build.json'), JSON.stringify({ sha256: hash }));
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18089 }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_e', adminToken: 'adm_e' }));
    fs.writeFileSync(path.join(dataDir, 'backend.log'), 'fatal: bind address already in use\n');

    try {
      const t0 = Date.now();
      await assert.rejects(
        ensureBackend({
          dataDir,
          startTimeoutMs: 10000,
          fetchFn: async () => { throw new Error('ECONNREFUSED'); },
          spawnFn: () => {
            const child = new EventEmitter();
            child.pid = 999998;
            child.unref = () => {};
            setTimeout(() => child.emit('exit', 2, null), 20);
            return child;
          }
        }),
        err => /exited early \(exit code 2\)/.test(err.message) && /bind address already in use/.test(err.message)
      );
      assert.ok(Date.now() - t0 < 2000, 'early exit must not wait out startTimeoutMs');
      assert.equal(fs.existsSync(path.join(dataDir, 'backend.pid')), false);

      const t1 = Date.now();
      await assert.rejects(
        ensureBackend({
          dataDir,
          startTimeoutMs: 10000,
          fetchFn: async () => { throw new Error('ECONNREFUSED'); },
          spawnFn: () => {
            const child = new EventEmitter();
            child.unref = () => {};
            setTimeout(() => child.emit('error', new Error('spawn ENOENT')), 15);
            return child;
          }
        }),
        /failed to start \(spawn ENOENT\)/
      );
      assert.ok(Date.now() - t1 < 2000, 'spawn error must not wait out startTimeoutMs');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('deduplicates concurrent ensureBackend starts for the same dataDir via singleFlight', async () => {
    const dataDir = makeTempDir();
    const bin = binaryPath(dataDir);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    const bytes = Buffer.from('sf-bin');
    fs.writeFileSync(bin, bytes, { mode: 0o700 });
    fs.writeFileSync(path.join(dataDir, 'argon-build.json'), JSON.stringify({ sha256: computeFileHash(bin) }));
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18090, strict_model: true }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_sf', adminToken: 'adm_sf' }));

    let spawns = 0;
    let ready = false;
    try {
      const opts = {
        dataDir,
        fetchFn: async () => {
          if (!ready) throw new Error('ECONNREFUSED');
          return Response.json({ data: [] });
        },
        spawnFn: () => {
          spawns++;
          setTimeout(() => { ready = true; }, 40);
          const child = new EventEmitter();
          child.pid = 43210;
          child.unref = () => {};
          return child;
        }
      };
      const [a, b] = await Promise.all([ensureBackend(opts), ensureBackend(opts)]);
      assert.equal(spawns, 1, 'concurrent ensureBackend calls must spawn only once');
      assert.equal(a.apiKey, 'gw_sf');
      assert.equal(b.apiKey, 'gw_sf');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects empty response body in installBackend and null config.json in startBackend cleanly', async () => {
    const dataDir = makeTempDir();
    try {
      await assert.rejects(
        installBackend({
          dataDir,
          platform: 'linux',
          arch: 'x64',
          url: 'http://fixture.invalid/bin',
          expectedHash: '0'.repeat(64),
          fetchFn: async () => new Response(null, { status: 200 })
        }),
        /empty response body/
      );

      const bin = binaryPath(dataDir);
      fs.mkdirSync(path.dirname(bin), { recursive: true });
      fs.writeFileSync(bin, 'bin');
      const h = computeFileHash(bin);
      fs.writeFileSync(path.join(dataDir, 'config.json'), 'null');
      fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'k', adminToken: 'a' }));
      assert.throws(() => startBackend({ dataDir, expectedHash: h }), /Invalid configuration format/);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('auto-upgrades a verified running stale managed daemon when pinned binary hash changed (#98/#83/#136)', async t => {
    const dataDir = makeTempDir();
    const bin = binaryPath(dataDir);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    // Copy node binary as the stale running daemon so verifyProcessIdentity succeeds.
    fs.copyFileSync(process.execPath, bin, fs.constants.COPYFILE_FICLONE);
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18091, strict_model: true }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_upg', adminToken: 'adm_upg' }));

    const nextBinary = Buffer.from('upgraded-pinned-binary-fixture');
    const nextHash = crypto.createHash('sha256').update(nextBinary).digest('hex');
    const key = `${process.platform}-${process.arch}`;
    const prevPin = PINNED_BINARIES[key];
    PINNED_BINARIES[key] = { ...prevPin, sha256: nextHash };

    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const staleChild = spawn(bin, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, DYLD_LIBRARY_PATH: nodeLib, LD_LIBRARY_PATH: nodeLib },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const staleExited = new Promise(resolve => staleChild.on('exit', resolve));
    t.after(async () => {
      await stopAndReap(staleChild, staleExited);
      PINNED_BINARIES[key] = prevPin;
      await removeDirWithRetry(dataDir);
    });
    await new Promise((resolve, reject) => {
      staleChild.once('message', resolve);
      staleChild.once('error', reject);
    });
    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${staleChild.pid}\n`, { mode: 0o600 });

    let upgradedSpawned = false;
    let aliveDuringDownload = false;
    const pinUrl = pinnedBinary(process.platform, process.arch).url;
    const setup = await ensureBackend({
      dataDir,
      fetchFn: async url => {
        if (url === pinUrl) {
          aliveDuringDownload = processAlive(staleChild.pid);
          return new Response(nextBinary, { status: 200 });
        }
        if (processAlive(staleChild.pid)) return Response.json({ data: [] });
        if (upgradedSpawned) return Response.json({ data: [] });
        throw new Error('ECONNREFUSED');
      },
      spawnFn: () => {
        upgradedSpawned = true;
        const child = new EventEmitter();
        child.pid = 54321;
        child.unref = () => {};
        return child;
      }
    });

    await waitForChildExit(staleChild, staleExited);
    assert.equal(aliveDuringDownload, true, 'live daemon must remain running while replacement is downloading');
    assert.equal(processAlive(staleChild.pid), false, 'stale managed daemon must be stopped');
    assert.equal(upgradedSpawned, true, 'upgraded backend must be launched');
    assert.deepEqual(fs.readFileSync(bin), nextBinary, 'pinned binary must replace stale binary');
    assert.equal(setup.apiKey, 'gw_upg');
  });

  it('keeps the live stale managed daemon running when upgrade download fails (offline / GitHub blocked)', async t => {
    const dataDir = makeTempDir();
    const bin = binaryPath(dataDir);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(process.execPath, bin, fs.constants.COPYFILE_FICLONE);
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18093, strict_model: true }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_offline', adminToken: 'adm_offline' }));

    const nextHash = crypto.createHash('sha256').update('unreachable-next-binary').digest('hex');
    const key = `${process.platform}-${process.arch}`;
    const prevPin = PINNED_BINARIES[key];
    PINNED_BINARIES[key] = { ...prevPin, sha256: nextHash };

    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const staleChild = spawn(bin, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, DYLD_LIBRARY_PATH: nodeLib, LD_LIBRARY_PATH: nodeLib },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const staleExited = new Promise(resolve => staleChild.on('exit', resolve));
    t.after(async () => {
      await stopAndReap(staleChild, staleExited);
      PINNED_BINARIES[key] = prevPin;
      await removeDirWithRetry(dataDir);
    });
    await new Promise((resolve, reject) => {
      staleChild.once('message', resolve);
      staleChild.once('error', reject);
    });
    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${staleChild.pid}\n`, { mode: 0o600 });

    const errors = [];
    const origErr = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let spawned = false;
    const pinUrl = pinnedBinary(process.platform, process.arch).url;
    try {
      const setup = await ensureBackend({
        dataDir,
        fetchFn: async url => {
          if (url === pinUrl) return new Response('Service Unavailable', { status: 503 });
          if (processAlive(staleChild.pid)) return Response.json({ data: [] });
          throw new Error('ECONNREFUSED');
        },
        spawnFn: () => {
          spawned = true;
          throw new Error('must not spawn when upgrade download failed');
        }
      });
      assert.equal(setup.apiKey, 'gw_offline');
      assert.equal(processAlive(staleChild.pid), true, 'live working daemon must stay running when download fails');
      assert.equal(spawned, false);
      assert.ok(errors.some(line => line.includes('keeping running backend')));
    } finally {
      console.error = origErr;
    }
  });

  it('restores or retries a verified staged binary when post-stop swap fails', async t => {
    const dataDir = makeTempDir();
    const bin = binaryPath(dataDir);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(process.execPath, bin, fs.constants.COPYFILE_FICLONE);
    const previousBinary = fs.readFileSync(bin);
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18095, strict_model: true }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_swap', adminToken: 'adm_swap' }));

    const nextBinary = Buffer.from('staged-retry-pinned-binary-fixture');
    const nextHash = crypto.createHash('sha256').update(nextBinary).digest('hex');
    const key = `${process.platform}-${process.arch}`;
    const prevPin = PINNED_BINARIES[key];
    PINNED_BINARIES[key] = { ...prevPin, sha256: nextHash };

    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const staleChild = spawn(bin, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, DYLD_LIBRARY_PATH: nodeLib, LD_LIBRARY_PATH: nodeLib },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const staleExited = new Promise(resolve => staleChild.on('exit', resolve));
    const origRename = fs.renameSync.bind(fs);
    let renameMock = null;
    t.after(async () => {
      renameMock?.mock.restore();
      await stopAndReap(staleChild, staleExited);
      PINNED_BINARIES[key] = prevPin;
      await removeDirWithRetry(dataDir);
    });
    await new Promise((resolve, reject) => {
      staleChild.once('message', resolve);
      staleChild.once('error', reject);
    });
    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${staleChild.pid}\n`, { mode: 0o600 });

    const backupPrefix = `${path.basename(bin)}.old.`;
    const failBudget = process.platform === 'win32' ? 25 : 3;
    let swapFailures = 0;
    let restoreFailures = 0;
    renameMock = t.mock.method(fs, 'renameSync', (src, dest) => {
      const from = String(src);
      const to = String(dest);
      const stagedInstall = to === bin && path.basename(from).includes('gemini-web2api-go.tmp.');
      const restoreBackup = to === bin && path.basename(from).startsWith(backupPrefix);
      if (stagedInstall && swapFailures < failBudget) {
        swapFailures += 1;
        const err = new Error('EPERM: simulated post-stop swap failure');
        err.code = 'EPERM';
        throw err;
      }
      if (restoreBackup && restoreFailures < 1) {
        restoreFailures += 1;
        const err = new Error('EPERM: simulated backup restore failure');
        err.code = 'EPERM';
        throw err;
      }
      return origRename(src, dest);
    });

    let downloads = 0;
    let upgradedSpawned = false;
    const pinUrl = pinnedBinary(process.platform, process.arch).url;
    const origLog = console.log;
    const origErr = console.error;
    console.log = () => {};
    console.error = () => {};
    let setup;
    try {
      setup = await ensureBackend({
        dataDir,
        fetchFn: async url => {
          if (url === pinUrl) {
            downloads += 1;
            if (downloads > 1) return new Response('Service Unavailable', { status: 503 });
            return new Response(nextBinary, { status: 200 });
          }
          if (processAlive(staleChild.pid)) return Response.json({ data: [] });
          if (upgradedSpawned) return Response.json({ data: [] });
          throw new Error('ECONNREFUSED');
        },
        spawnFn: () => {
          upgradedSpawned = true;
          const child = new EventEmitter();
          child.pid = 54323;
          child.unref = () => {};
          return child;
        }
      });
    } finally {
      console.log = origLog;
      console.error = origErr;
      renameMock.mock.restore();
      renameMock = null;
    }

    await waitForChildExit(staleChild, staleExited);
    const binDir = path.dirname(bin);
    const leftovers = fs.readdirSync(binDir);
    assert.equal(fs.existsSync(bin), true, 'binPath must never be left missing after a post-stop swap failure');
    assert.equal(leftovers.some(name => name.startsWith(backupPrefix)), false, 'no orphan *.old.* backup may remain');
    assert.equal(leftovers.some(name => name.includes('gemini-web2api-go.tmp.')), false, 'staged temp binary must be cleaned up after retry or restore');
    assert.equal(downloads, 1, 'verified staged binary must be reused instead of downloading again');
    assert.equal(processAlive(staleChild.pid), false, 'stale managed daemon must be stopped before swap');
    assert.equal(upgradedSpawned, true, 'backend must be relaunched after swap recovery');
    const installed = fs.readFileSync(bin);
    assert.equal(
      installed.equals(nextBinary) || installed.equals(previousBinary),
      true,
      'either the verified staged binary is installed or the previous binary is restored'
    );
    assert.equal(setup.apiKey, 'gw_swap');
    assert.ok(swapFailures >= 1, 'the test must exercise a post-stop swap failure');
    if (process.platform === 'win32') {
      assert.ok(restoreFailures >= 1, 'Windows rollback must survive a failed backup restore');
    }
  });

  it('Windows swap rollback keeps binPath present when backup restore fails once', async t => {
    const dataDir = makeTempDir();
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const oldBinary = Buffer.from('windows-old-backend-binary');
    const newBinary = Buffer.from('windows-new-backend-binary');
    const oldHash = crypto.createHash('sha256').update(oldBinary).digest('hex');
    const newHash = crypto.createHash('sha256').update(newBinary).digest('hex');
    const origLog = console.log;
    console.log = () => {};
    try {
      await installBackend({
        dataDir,
        platform: 'win32',
        arch: process.arch,
        expectedHash: oldHash,
        url: 'http://fixture.invalid/old-win',
        fetchFn: async () => new Response(oldBinary, { status: 200 })
      });
    } finally {
      console.log = origLog;
    }

    const bin = binaryPath(dataDir, 'win32');
    const backupPrefix = `${path.basename(bin)}.old.`;
    const origRename = fs.renameSync.bind(fs);
    let restoreFailures = 0;
    const renameMock = t.mock.method(fs, 'renameSync', (src, dest) => {
      const from = String(src);
      const to = String(dest);
      if (to === bin && path.basename(from).includes('gemini-web2api-go.tmp.')) {
        const err = new Error('EPERM: simulated Windows swap failure');
        err.code = 'EPERM';
        throw err;
      }
      if (to === bin && path.basename(from).startsWith(backupPrefix) && restoreFailures < 1) {
        restoreFailures += 1;
        const err = new Error('EPERM: simulated backup restore failure');
        err.code = 'EPERM';
        throw err;
      }
      return origRename(src, dest);
    });

    console.log = () => {};
    try {
      await assert.rejects(
        () => installBackend({
          dataDir,
          platform: 'win32',
          arch: process.arch,
          expectedHash: newHash,
          url: 'http://fixture.invalid/new-win',
          fetchFn: async () => new Response(newBinary, { status: 200 })
        }),
        /EPERM: simulated Windows swap failure/
      );
    } finally {
      console.log = origLog;
      renameMock.mock.restore();
    }

    const leftovers = fs.readdirSync(path.dirname(bin));
    assert.equal(restoreFailures, 1, 'rollback must retry restore after the first backup rename fails');
    assert.equal(fs.existsSync(bin), true, 'binPath must be restored when Windows swap fails');
    assert.deepEqual(fs.readFileSync(bin), oldBinary);
    assert.equal(leftovers.some(name => name.startsWith(backupPrefix)), false, 'failed restore must not strand *.old.* backups');
    assert.equal(leftovers.some(name => name.includes('gemini-web2api-go.tmp.')), false);
  });

  it('Windows swap installs the staged binary into a missing binPath without leaving *.old.* backups', async t => {
    const dataDir = makeTempDir();
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const oldBinary = Buffer.from('windows-old-backend-binary-missing-dest');
    const newBinary = Buffer.from('windows-new-backend-binary-missing-dest');
    const oldHash = crypto.createHash('sha256').update(oldBinary).digest('hex');
    const newHash = crypto.createHash('sha256').update(newBinary).digest('hex');
    const origLog = console.log;
    console.log = () => {};
    try {
      await installBackend({
        dataDir,
        platform: 'win32',
        arch: process.arch,
        expectedHash: oldHash,
        url: 'http://fixture.invalid/old-win-missing',
        fetchFn: async () => new Response(oldBinary, { status: 200 })
      });
    } finally {
      console.log = origLog;
    }

    const bin = binaryPath(dataDir, 'win32');
    const backupPrefix = `${path.basename(bin)}.old.`;
    const origRename = fs.renameSync.bind(fs);
    let swapFailures = 0;
    const renameMock = t.mock.method(fs, 'renameSync', (src, dest) => {
      const from = String(src);
      const to = String(dest);
      if (to === bin && path.basename(from).startsWith(backupPrefix)) {
        const err = new Error('EPERM: simulated permanent backup restore failure');
        err.code = 'EPERM';
        throw err;
      }
      if (to === bin && path.basename(from).includes('gemini-web2api-go.tmp.') && swapFailures < 1) {
        swapFailures += 1;
        const err = new Error('EPERM: simulated Windows swap failure');
        err.code = 'EPERM';
        throw err;
      }
      return origRename(src, dest);
    });

    console.log = () => {};
    try {
      await installBackend({
        dataDir,
        platform: 'win32',
        arch: process.arch,
        expectedHash: newHash,
        url: 'http://fixture.invalid/new-win-missing',
        fetchFn: async () => new Response(newBinary, { status: 200 })
      });
    } finally {
      console.log = origLog;
      renameMock.mock.restore();
    }

    const leftovers = fs.readdirSync(path.dirname(bin));
    assert.equal(fs.existsSync(bin), true, 'staged binary must be installed when restore cannot recreate binPath');
    assert.deepEqual(fs.readFileSync(bin), newBinary);
    assert.equal(leftovers.some(name => name.startsWith(backupPrefix)), false, 'fallback install must not leave *.old.* backups');
    assert.equal(leftovers.some(name => name.includes('gemini-web2api-go.tmp.')), false);
  });

  it('repairs and upgrades cleanly without EADDRINUSE when binPath was unlinked while a verified managed daemon is still serving', { skip: process.platform === 'win32' && 'Windows locks running executables against unlink' }, async t => {
    const dataDir = makeTempDir();
    const bin = binaryPath(dataDir);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync(process.execPath, bin, fs.constants.COPYFILE_FICLONE);
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18094, strict_model: true }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_unlinked', adminToken: 'adm_unlinked' }));

    const nextBinary = Buffer.from('repaired-pinned-binary-fixture');
    const nextHash = crypto.createHash('sha256').update(nextBinary).digest('hex');
    const key = `${process.platform}-${process.arch}`;
    const prevPin = PINNED_BINARIES[key];
    PINNED_BINARIES[key] = { ...prevPin, sha256: nextHash };

    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const staleChild = spawn(bin, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, DYLD_LIBRARY_PATH: nodeLib, LD_LIBRARY_PATH: nodeLib },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const staleExited = new Promise(resolve => staleChild.on('exit', resolve));
    t.after(async () => {
      await stopAndReap(staleChild, staleExited);
      PINNED_BINARIES[key] = prevPin;
      await removeDirWithRetry(dataDir);
    });
    await new Promise((resolve, reject) => {
      staleChild.once('message', resolve);
      staleChild.once('error', reject);
    });
    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${staleChild.pid}\n`, { mode: 0o600 });
    // Unlink binary while verified daemon is still running & serving
    fs.unlinkSync(bin);
    assert.equal(fs.existsSync(bin), false);

    let aliveDuringDownload = false;
    let aliveAtSpawn = true;
    let upgradedSpawned = false;
    const pinUrl = pinnedBinary(process.platform, process.arch).url;
    const setup = await ensureBackend({
      dataDir,
      fetchFn: async url => {
        if (url === pinUrl) {
          aliveDuringDownload = processAlive(staleChild.pid);
          return new Response(nextBinary, { status: 200 });
        }
        if (processAlive(staleChild.pid)) return Response.json({ data: [] });
        if (upgradedSpawned) return Response.json({ data: [] });
        throw new Error('ECONNREFUSED');
      },
      spawnFn: () => {
        aliveAtSpawn = processAlive(staleChild.pid);
        upgradedSpawned = true;
        const child = new EventEmitter();
        child.pid = 54322;
        child.unref = () => {};
        return child;
      }
    });

    await waitForChildExit(staleChild, staleExited);
    assert.equal(aliveDuringDownload, true, 'serving daemon must stay alive until download succeeds');
    assert.equal(aliveAtSpawn, false, 'stale daemon must be stopped before launching replacement (no EADDRINUSE)');
    assert.equal(upgradedSpawned, true);
    assert.deepEqual(fs.readFileSync(bin), nextBinary);
    assert.equal(setup.apiKey, 'gw_unlinked');
  });

  it('reports outdated flag in statusBackend and accurate stopped:false in cleanBackend on foreign listener', async () => {
    const dataDir = makeTempDir();
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18092 }));
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_st', adminToken: 'adm_st' }));
    const origLog = console.log;
    console.log = () => {};
    try {
      const oldStatus = await statusBackend({
        dataDir,
        fetchFn: async () => Response.json({ status: 'ok', version: '4.31.0-magpie.2', models: [] })
      });
      assert.equal(oldStatus.outdated, true);
      assert.equal(oldStatus.expectedVersion, BACKEND_VERSION);

      const currentStatus = await statusBackend({
        dataDir,
        fetchFn: async () => Response.json({ status: 'ok', version: BACKEND_VERSION.slice(1), models: [] })
      });
      assert.equal(currentStatus.outdated, false);

      const cleanRes = await cleanBackend({
        dataDir,
        fetchFn: async () => new Response('foreign', { status: 401 })
      });
      assert.equal(cleanRes.stopped, false);
      assert.match(cleanRes.reported, /foreign/);
    } finally {
      console.log = origLog;
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

