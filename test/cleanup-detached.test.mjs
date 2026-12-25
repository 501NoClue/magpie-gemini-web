import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { processAlive } from '../lib/proc.mjs';
import { hasBackendAssets } from '../lib/native.mjs';
import { DEFAULT_MAX_WATCH_MS, resolveMaxWatchMs } from '../lib/cleanup.mjs';

const WORKER = path.resolve('lib/cleanup-detached.cjs');
const BIN_NAME = process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

function writePluginsJson(magpieDir, specs = ['magpie-gemini-web']) {
  fs.mkdirSync(magpieDir, { recursive: true });
  fs.writeFileSync(
    path.join(magpieDir, 'plugins.json'),
    JSON.stringify({ plugins: specs.map(spec => ({ spec })) })
  );
}

function seedWebAssets(webDir) {
  fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(webDir, 'bin', BIN_NAME), 'web-bin');
}

function readJsonFile(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function waitForLockHolder(lockPath, pid, timeoutMs = 15000) {
  const ok = await waitFor(() => readJsonFile(lockPath)?.pid === pid, timeoutMs);
  assert.ok(ok, `worker ${pid} must acquire its singleton lock at ${lockPath}`);
}

describe('cleanup-detached watch worker lifecycle guards', () => {
  const children = new Set();
  const tmpDirs = [];

  function spawnTracked(cmd, args, opts) {
    const child = spawn(cmd, args, opts);
    children.add(child);
    return child;
  }

  function makeFixture(label) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `magpie-cleanup-detached-${label}-`));
    tmpDirs.push(root);
    const magpieDir = path.join(root, 'magpie');
    const studioDir = path.join(root, 'studio');
    const webDir = path.join(root, 'web');
    const pidFile = path.join(root, 'watcher.pid');
    writePluginsJson(magpieDir);
    seedWebAssets(webDir);
    const cfg = {
      magpieDir,
      pluginRoot: path.resolve('.'),
      studioDir,
      webDir,
      pidFile,
      mode: 'watch',
      pollMs: 60,
      confirmDelayMs: 120
    };
    return { root, magpieDir, studioDir, webDir, pidFile, cfg };
  }

  function startWorker(cfg, extraEnv = {}) {
    const env = { ...process.env, ...extraEnv };
    delete env.MAGPIE_CLEANUP_MAX_WATCH_MS;
    if (extraEnv.MAGPIE_CLEANUP_MAX_WATCH_MS !== undefined) {
      env.MAGPIE_CLEANUP_MAX_WATCH_MS = extraEnv.MAGPIE_CLEANUP_MAX_WATCH_MS;
    }
    env.MAGPIE_CLEANUP_CFG = JSON.stringify(cfg);
    if (cfg.pidFile) env.MAGPIE_CLEANUP_PID_FILE = cfg.pidFile;
    return spawnTracked(process.execPath, [WORKER], {
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
  }

  async function stopWorker(child) {
    if (child.exitCode !== null || child.signalCode !== null) {
      children.delete(child);
      return;
    }
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(10000) }).catch(() => {});
    try { child.kill('SIGKILL'); } catch {}
    await exited;
    children.delete(child);
  }

  afterEach(async () => {
    for (const child of [...children]) {
      await stopWorker(child);
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('duplicate watch worker exits at startup when the pid file records a live watch worker', async () => {
    const fx = makeFixture('pidfile');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, first.pid);

    // Simulate the host's pid file record pointing at the live predecessor.
    fs.writeFileSync(fx.pidFile, JSON.stringify({
      pid: first.pid,
      started: null,
      token: 'host-token',
      mode: 'watch'
    }) + '\n', { mode: 0o600 });

    const second = startWorker(fx.cfg);
    const [code, signal] = await once(second, 'exit', { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, null);
    assert.equal(code, 0, 'duplicate worker must exit cleanly at startup');

    assert.equal(processAlive(first.pid), true, 'live predecessor must keep watching');
    const record = readJsonFile(fx.pidFile);
    assert.equal(record?.pid, first.pid, 'pid file must still point at the live predecessor');
    const lockHolder = readJsonFile(lockPath);
    assert.equal(lockHolder?.pid, first.pid, 'duplicate worker must not steal the predecessor lock');
  });

  it('duplicate watch worker exits at startup when the pid file was deleted but a live predecessor holds the worker lock', async () => {
    const fx = makeFixture('lock');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, first.pid);
    assert.equal(fs.existsSync(fx.pidFile), false, 'pid file must be absent for this scenario');

    const second = startWorker(fx.cfg);
    const [code, signal] = await once(second, 'exit', { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, null);
    assert.equal(code, 0, 'duplicate worker must exit cleanly at startup');
    assert.equal(processAlive(first.pid), true, 'live predecessor must keep watching');

    const restored = readJsonFile(fx.pidFile);
    assert.equal(restored?.pid, first.pid, 'duplicate worker must restore the pid file to the live predecessor');
    assert.equal(restored?.mode, 'watch');
    assert.equal(readJsonFile(lockPath)?.pid, first.pid, 'lock must remain owned by the live predecessor');
  });

  it('watch worker exits at startup when a fresh spawn claim is held by another live process', async () => {
    const fx = makeFixture('claim');
    const claimPath = `${fx.pidFile}.claim`;
    const holder = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(holder, 'spawn');
    try {
      fs.writeFileSync(claimPath, JSON.stringify({
        pid: holder.pid,
        started: null,
        token: 'other-host-claim',
        ts: Date.now()
      }) + '\n', { mode: 0o600 });

      const blocked = startWorker(fx.cfg);
      const [blockedCode] = await once(blocked, 'exit', { signal: AbortSignal.timeout(20000) });
      assert.equal(blockedCode, 0, 'worker must exit when another live process holds a fresh spawn claim');
      assert.equal(fs.existsSync(`${fx.pidFile}.worker`), false, 'blocked worker must not create a lock');

      // A stale claim must be ignored so a worker still starts after the spawn never completed.
      const past = new Date(Date.now() - 60000);
      fs.utimesSync(claimPath, past, past);
      const allowed = startWorker(fx.cfg);
      await waitForLockHolder(`${fx.pidFile}.worker`, allowed.pid);
      assert.equal(processAlive(allowed.pid), true, 'worker must proceed past a stale claim');
      await stopWorker(allowed);
    } finally {
      await stopWorker(holder);
    }
  });

  it('watch worker exits after maxWatchMs while the plugin stays installed and assets remain', async () => {
    const fx = makeFixture('maxwatch');
    const worker = startWorker({ ...fx.cfg, maxWatchMs: 450 });
    const startedAt = Date.now();
    const [code, signal] = await once(worker, 'exit', { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, null);
    assert.equal(code, 0, 'watch worker must exit cleanly when the lifetime cap elapses');
    assert.ok(Date.now() - startedAt >= 400, 'worker must not exit before maxWatchMs elapses');

    assert.equal(hasBackendAssets(fx.webDir), true, 'bounded exit must not delete downloaded assets');
    assert.deepEqual(readJsonFile(path.join(fx.magpieDir, 'plugins.json'))?.plugins, [{ spec: 'magpie-gemini-web' }]);
    assert.equal(fs.existsSync(`${fx.pidFile}.worker`), false, 'worker lock must be released on exit');
    assert.equal(fs.existsSync(fx.pidFile), false, 'worker must not leave a pid file behind');
  });

  it('MAGPIE_CLEANUP_MAX_WATCH_MS environment variable caps the watch lifetime when cfg.maxWatchMs is absent', async () => {
    const fx = makeFixture('maxwatch-env');
    const worker = startWorker(fx.cfg, { MAGPIE_CLEANUP_MAX_WATCH_MS: '350' });
    const [code, signal] = await once(worker, 'exit', { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(hasBackendAssets(fx.webDir), true, 'bounded exit must not delete downloaded assets');
  });

  it('resolveMaxWatchMs defaults to 30 minutes and ignores invalid overrides', () => {
    assert.equal(DEFAULT_MAX_WATCH_MS, 30 * 60 * 1000);
    assert.equal(resolveMaxWatchMs(undefined), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs(''), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('not-a-number'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('0'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('-5'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('450'), 450);
    assert.equal(resolveMaxWatchMs(1200), 1200);
  });

  it('normal watch keeps running while the plugin stays installed and cleans up once the plugin is removed', async () => {
    const fx = makeFixture('normal');
    const lockPath = `${fx.pidFile}.worker`;
    const worker = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, worker.pid);

    // Plugin installed + assets present: the watch worker must stay alive and touch nothing.
    await sleep(700);
    assert.equal(processAlive(worker.pid), true, 'watch worker must keep running while plugin is installed');
    assert.equal(hasBackendAssets(fx.webDir), true, 'assets must remain while plugin is installed');

    // Confirmed removal: double-read after confirmDelayMs cleans assets and exits.
    fs.writeFileSync(path.join(fx.magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    const [code, signal] = await once(worker, 'exit', { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, null);
    assert.equal(code, 0, 'watch worker must exit after confirmed cleanup');
    assert.equal(hasBackendAssets(fx.webDir), false, 'removed plugin must still trigger asset cleanup');
    assert.equal(fs.existsSync(lockPath), false, 'worker lock must be released after cleanup');
  });

  it('immediate mode still cleans even while another watch worker holds the lock', async () => {
    const fx = makeFixture('immediate');
    const lockPath = `${fx.pidFile}.worker`;
    const watcher = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, watcher.pid);

    fs.writeFileSync(path.join(fx.magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    const immediate = startWorker({ ...fx.cfg, mode: 'immediate', confirmDelayMs: 0 });
    const [code, signal] = await once(immediate, 'exit', { signal: AbortSignal.timeout(20000) });
    assert.equal(signal, null);
    assert.equal(code, 0, 'immediate worker must run cleanup regardless of the watch lock');
    assert.equal(hasBackendAssets(fx.webDir), false, 'immediate mode must clean downloaded assets');
  });
});