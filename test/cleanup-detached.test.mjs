import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { processAlive } from '../lib/proc.mjs';
import { hasBackendAssets } from '../lib/native.mjs';
import {
  DEFAULT_MAX_WATCH_MS,
  resolveMaxWatchMs,
  isCleanupWatcherCommand,
  isCleanupWatcherCommandAsync,
  ensureDetachedWatcher,
  registerMagpieCleanup
} from '../lib/cleanup.mjs';

const WORKER = path.resolve('lib/cleanup-detached.cjs');
const BIN_NAME = process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 15000, intervalMs = 40) {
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

describe('cleanup-detached watch worker singleton and bounded lifecycle', () => {
  const children = new Set();
  const handles = [];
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
    else delete env.MAGPIE_CLEANUP_PID_FILE;
    return spawnTracked(process.execPath, [WORKER], {
      cwd: os.tmpdir(),
      env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    });
  }

  async function waitForExit(child, timeoutMs = 20000) {
    if (child.exitCode !== null || child.signalCode !== null) {
      return [child.exitCode, child.signalCode];
    }
    child.ref?.();
    return once(child, 'exit', { signal: AbortSignal.timeout(timeoutMs) });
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
    for (const handle of handles.splice(0)) {
      try { handle.close(); } catch {}
    }
    for (const child of [...children]) {
      await stopWorker(child);
    }
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('duplicate watch worker exits at startup when pidFile records a live watch worker', async () => {
    const fx = makeFixture('pidfile');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, first.pid);

    fs.writeFileSync(fx.pidFile, JSON.stringify({
      pid: first.pid,
      started: null,
      token: 'host-token',
      mode: 'watch'
    }) + '\n', { mode: 0o600 });

    const second = startWorker(fx.cfg);
    const [code, signal] = await waitForExit(second);
    assert.equal(signal, null);
    assert.equal(code, 0, 'duplicate worker must exit cleanly at startup');

    assert.equal(processAlive(first.pid), true, 'live predecessor must keep watching');
    assert.equal(readJsonFile(fx.pidFile)?.pid, first.pid, 'pidFile must still point at predecessor');
    assert.equal(readJsonFile(lockPath)?.pid, first.pid, 'worker lock must stay owned by predecessor');
  });

  it('duplicate watch worker exits when pidFile was deleted while predecessor holds .worker lock and restores pidFile', async () => {
    const fx = makeFixture('lock-restore');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, first.pid);
    assert.equal(fs.existsSync(fx.pidFile), false);

    const second = startWorker(fx.cfg);
    const [code, signal] = await waitForExit(second);
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(processAlive(first.pid), true, 'live predecessor must remain alive');

    const restored = readJsonFile(fx.pidFile);
    assert.equal(restored?.pid, first.pid, 'duplicate worker must restore pidFile to predecessor');
    assert.equal(restored?.mode, 'watch');
    assert.equal(readJsonFile(lockPath)?.pid, first.pid);
  });

  it('ensureDetachedWatcher reuses live predecessor via .worker lock when pidFile was deleted without spawning a duplicate', async () => {
    const fx = makeFixture('host-reuse-lock');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, first.pid);
    assert.equal(fs.existsSync(fx.pidFile), false);

    let spawns = 0;
    const res = ensureDetachedWatcher({
      magpieDir: fx.magpieDir,
      pluginRoot: fx.cfg.pluginRoot,
      studioDir: fx.studioDir,
      webDir: fx.webDir,
      pidFile: fx.pidFile,
      pollMs: 60,
      confirmDelayMs: 120,
      spawnFn: (...args) => {
        spawns++;
        return spawnTracked(...args);
      }
    });

    assert.equal(spawns, 0, 'host must reuse live worker via .worker lock without spawning a duplicate');
    assert.equal(res?.reused, true);
    assert.equal(res?.pid, first.pid);
    const restored = readJsonFile(fx.pidFile);
    assert.equal(restored?.pid, first.pid, 'host must restore pidFile when reusing via .worker lock');
    assert.ok(restored?.leaseUntil > Date.now(), 'reusing host must attach a fresh leaseUntil');
  });

  it('fresh host .claim held by another live process does NOT cause a booting watch worker to self-exit', async () => {
    const fx = makeFixture('claim-no-suicide');
    const claimPath = `${fx.pidFile}.claim`;
    const otherHost = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(otherHost, 'spawn');
    try {
      // Simulates Host B holding .claim during ensureDetachedWatcher's recheck while Worker A boots.
      fs.writeFileSync(claimPath, JSON.stringify({
        pid: otherHost.pid,
        started: null,
        token: 'other-host-recheck',
        ts: Date.now()
      }) + '\n', { mode: 0o600 });

      const worker = startWorker(fx.cfg);
      await waitForLockHolder(`${fx.pidFile}.worker`, worker.pid);
      assert.equal(processAlive(worker.pid), true, 'worker must acquire .worker lock instead of exiting on host .claim');
    } finally {
      await stopWorker(otherHost);
    }
  });

  it('temporary pidFile overwrite by a racing duplicate does NOT trigger mutual exit while predecessor holds .worker lock', async () => {
    const fx = makeFixture('no-mutual-exit');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker({ ...fx.cfg, pollMs: 50 });
    await waitForLockHolder(lockPath, first.pid);

    // Spawn a second worker and immediately point pidFile at the second worker (simulating
    // a racing host overwriting pidFile before Worker 2 reaches acquireWorkerLock).
    const second = startWorker({ ...fx.cfg, pollMs: 50 });
    await once(second, 'spawn');
    const leaseUntil = Date.now() + 60000;
    fs.writeFileSync(fx.pidFile, JSON.stringify({
      pid: second.pid,
      started: null,
      token: 'racing-host-token',
      mode: 'watch',
      leaseUntil
    }) + '\n', { mode: 0o600 });

    const [secondCode, secondSignal] = await waitForExit(second);
    assert.equal(secondSignal, null);
    assert.equal(secondCode, 0, 'second worker must lose .worker lock and exit cleanly');

    // Wait several poll intervals to prove Worker 1 did NOT self-retire on the transient pidFile write.
    await sleep(300);
    assert.equal(processAlive(first.pid), true, 'predecessor holding .worker lock must stay alive');
    const restored = readJsonFile(fx.pidFile);
    assert.equal(restored?.pid, first.pid, 'pidFile must be restored to predecessor');
    assert.equal(restored?.leaseUntil, leaseUntil, 'restored pidFile must preserve host leaseUntil');
    assert.equal(readJsonFile(lockPath)?.pid, first.pid);
  });

  it('older watch worker cleanly self-retires when .worker lock is legitimately taken over by a newer live watcher', async () => {
    const fx = makeFixture('lock-takeover');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker({ ...fx.cfg, pollMs: 50 });
    await waitForLockHolder(lockPath, first.pid);

    // Simulate OS temp cleanup deleting both pidFile and .worker lock, allowing a new watcher to take over.
    fs.rmSync(fx.pidFile, { force: true });
    fs.rmSync(lockPath, { force: true });

    const second = startWorker({ ...fx.cfg, pollMs: 50 });
    await waitForLockHolder(lockPath, second.pid);

    const [firstCode, firstSignal] = await waitForExit(first);
    assert.equal(firstSignal, null);
    assert.equal(firstCode, 0, 'displaced older worker must self-retire cleanly');

    await sleep(200);
    assert.equal(processAlive(second.pid), true, 'replacement worker holding .worker lock must stay alive');
    assert.equal(readJsonFile(lockPath)?.pid, second.pid, 'displaced worker must not delete replacement lock');
  });

  it('reclaims a stale .worker lock held by a dead PID or unrelated process (PID reuse)', async () => {
    const fx = makeFixture('stale-lock-reuse');
    const lockPath = `${fx.pidFile}.worker`;
    const unrelated = spawnTracked(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(unrelated, 'spawn');
    try {
      // Seed .worker with an alive unrelated process and mismatched started fingerprint.
      fs.writeFileSync(lockPath, JSON.stringify({
        pid: unrelated.pid,
        started: 'old-boot:999999',
        token: 'stale-token',
        mode: 'watch',
        ts: Date.now()
      }) + '\n', { mode: 0o600 });

      const worker = startWorker(fx.cfg);
      await waitForLockHolder(lockPath, worker.pid);
      assert.equal(processAlive(worker.pid), true, 'worker must reclaim PID-reused .worker lock');
    } finally {
      await stopWorker(unrelated);
    }
  });

  it('does not create a stray .worker lock in os.tmpdir() when pidFile is omitted', async () => {
    const fx = makeFixture('no-pidfile');
    const strayLock = path.join(os.tmpdir(), '.worker');
    const hadStrayBefore = fs.existsSync(strayLock);

    const worker = startWorker({ ...fx.cfg, pidFile: '', maxWatchMs: 300 });
    const [code, signal] = await waitForExit(worker);
    assert.equal(signal, null);
    assert.equal(code, 0);
    if (!hadStrayBefore) {
      assert.equal(fs.existsSync(strayLock), false, 'empty pidFile must not create .worker in os.tmpdir()');
    }
  });

  it('watch worker exits after maxWatchMs while plugin stays installed and releases lock without deleting assets', async () => {
    const fx = makeFixture('maxwatch');
    const worker = startWorker({ ...fx.cfg, maxWatchMs: 450 });
    const startedAt = Date.now();
    const [code, signal] = await waitForExit(worker);
    assert.equal(signal, null);
    assert.equal(code, 0, 'watch worker must exit cleanly when lifetime cap elapses');
    assert.ok(Date.now() - startedAt >= 380, 'worker must not exit prematurely before maxWatchMs');

    assert.equal(hasBackendAssets(fx.webDir), true, 'bounded exit must not delete downloaded assets');
    assert.deepEqual(readJsonFile(path.join(fx.magpieDir, 'plugins.json'))?.plugins, [{ spec: 'magpie-gemini-web' }]);
    assert.equal(fs.existsSync(`${fx.pidFile}.worker`), false, 'worker lock must be released on exit');
    assert.equal(fs.existsSync(fx.pidFile), false, 'worker must not leave a pidFile behind');
  });

  it('MAGPIE_CLEANUP_MAX_WATCH_MS caps watch lifetime when cfg.maxWatchMs is absent', async () => {
    const fx = makeFixture('maxwatch-env');
    const worker = startWorker(fx.cfg, { MAGPIE_CLEANUP_MAX_WATCH_MS: '350' });
    const [code, signal] = await waitForExit(worker);
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(hasBackendAssets(fx.webDir), true, 'bounded exit must not delete downloaded assets');
  });

  it('resolveMaxWatchMs defaults to 30 minutes and ignores invalid, fractional < 1, and non-positive overrides', async () => {
    assert.equal(DEFAULT_MAX_WATCH_MS, 30 * 60 * 1000);
    assert.equal(resolveMaxWatchMs(undefined), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs(''), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('not-a-number'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('0'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('0.5'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs(0.9), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('-5'), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs(Infinity), DEFAULT_MAX_WATCH_MS);
    assert.equal(resolveMaxWatchMs('450'), 450);
    assert.equal(resolveMaxWatchMs(1200), 1200);
    assert.equal(isCleanupWatcherCommand(0), null);
    assert.equal(isCleanupWatcherCommand(-1), null);
    assert.equal(isCleanupWatcherCommand('123'), null);
    assert.equal(await isCleanupWatcherCommandAsync(0), null);
    assert.equal(await isCleanupWatcherCommandAsync(NaN), null);
  });

  it('two concurrently booting lock-capable watch workers settle atomically with exactly one survivor', async () => {
    const fx = makeFixture('concurrent-boot');
    const lockPath = `${fx.pidFile}.worker`;
    const first = startWorker({ ...fx.cfg, pollMs: 50 });
    const second = startWorker({ ...fx.cfg, pollMs: 50 });
    await Promise.all([once(first, 'spawn'), once(second, 'spawn')]);
    // Write a lock-capable pidFile record (leaseUntil !== null) pointing at first while both boot.
    fs.writeFileSync(fx.pidFile, JSON.stringify({
      pid: first.pid,
      started: null,
      token: 'boot-race-token',
      mode: 'watch',
      leaseUntil: Date.now() + 60000
    }) + '\n', { mode: 0o600 });

    const lockAcquired = await waitFor(() => {
      const pid = readJsonFile(lockPath)?.pid;
      return pid === first.pid || pid === second.pid;
    }, 15000);
    assert.ok(lockAcquired, 'exactly one of the concurrently booting workers must acquire .worker lock');

    const winnerPid = readJsonFile(lockPath).pid;
    const loser = winnerPid === first.pid ? second : first;
    const [loserCode, loserSignal] = await waitForExit(loser);
    assert.equal(loserSignal, null);
    assert.equal(loserCode, 0, 'losing concurrent worker must exit cleanly');

    await sleep(250);
    assert.equal(processAlive(winnerPid), true, 'winning concurrent worker must remain alive');
    assert.equal(readJsonFile(lockPath)?.pid, winnerPid);
  });

  it('registerMagpieCleanup renews watcher lease while host stays open and lets watcher exit cleanly after close()', async () => {
    const fx = makeFixture('host-lease');
    const leaseMs = process.platform === 'win32' ? 6000 : 500;
    let spawns = 0;
    let firstChild = null;

    const handle = registerMagpieCleanup({ directory: fx.magpieDir }, {
      pluginRoot: fx.cfg.pluginRoot,
      studioDir: fx.studioDir,
      webDir: fx.webDir,
      pidFile: fx.pidFile,
      pollMs: 50,
      confirmDelayMs: 120,
      maxWatchMs: leaseMs,
      spawnFn: (...args) => {
        spawns++;
        const child = spawnTracked(...args);
        if (!firstChild) firstChild = child;
        return child;
      }
    });
    handles.push(handle);
    assert.ok(handle?.pid, 'registerMagpieCleanup must start a watch worker');
    const originalPid = handle.pid;
    await waitForLockHolder(`${fx.pidFile}.worker`, originalPid);

    // Stay open well past maxWatchMs: active host lease renewals must keep the
    // SAME single watcher alive with zero duplicate spawns.
    await sleep(Math.round(leaseMs * 1.8));
    assert.equal(spawns, 1, 'active host must renew lease on the existing watcher instead of respawning');
    assert.equal(processAlive(originalPid), true, 'watcher must stay alive while host registration is active');

    // Close the host registration: renewals stop, and the watcher exits cleanly once its
    // remaining bounded lease expires without touching assets.
    handle.close();

    const [code, signal] = await waitForExit(firstChild, leaseMs + 10000);
    assert.equal(signal, null);
    assert.equal(code, 0, 'watcher must exit cleanly after host closes and lease expires');
    assert.equal(hasBackendAssets(fx.webDir), true, 'idle exit after host close must not delete assets');
    assert.equal(fs.existsSync(`${fx.pidFile}.worker`), false, 'worker lock must be released');

    // Removing the plugin after handle.close() must not trigger a new immediate spawn via the closed handle.
    fs.writeFileSync(path.join(fx.magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    assert.equal(handle.triggerIfRemoved(), false, 'triggerIfRemoved must be a no-op after close()');
    assert.equal(spawns, 1, 'closed handle must not spawn an immediate cleanup worker');
  });

  it('ensureDetachedWatcher renews leaseUntil when reusing a live watcher so a new host keeps coverage', async () => {
    const fx = makeFixture('reuse-lease');
    const firstLeaseMs = process.platform === 'win32' ? 6000 : 500;
    const waitBeforeReuseMs = process.platform === 'win32' ? 1500 : 250;
    const secondLeaseMs = process.platform === 'win32' ? 6000 : 600;
    let child = null;
    const first = ensureDetachedWatcher({
      magpieDir: fx.magpieDir,
      pluginRoot: fx.cfg.pluginRoot,
      studioDir: fx.studioDir,
      webDir: fx.webDir,
      pidFile: fx.pidFile,
      pollMs: 50,
      confirmDelayMs: 120,
      maxWatchMs: firstLeaseMs,
      spawnFn: (...args) => {
        child = spawnTracked(...args);
        return child;
      }
    });
    assert.equal(first?.reused, false);
    assert.ok(first?.pid);
    await waitForLockHolder(`${fx.pidFile}.worker`, first.pid);
    const lockAcquiredAt = Date.now();

    // Wait partway through the initial lease, then have a second host reuse the watcher.
    await sleep(waitBeforeReuseMs);
    const second = ensureDetachedWatcher({
      magpieDir: fx.magpieDir,
      pluginRoot: fx.cfg.pluginRoot,
      studioDir: fx.studioDir,
      webDir: fx.webDir,
      pidFile: fx.pidFile,
      pollMs: 50,
      confirmDelayMs: 120,
      maxWatchMs: secondLeaseMs,
      spawnFn: () => {
        throw new Error('must not spawn a second watcher when reusing live predecessor');
      }
    });
    assert.equal(second?.reused, true);
    assert.equal(second?.pid, first.pid);

    // Past the initial deadline, the reused watcher must still be alive under the renewed lease.
    const pastInitialWaitMs = Math.max(0, lockAcquiredAt + firstLeaseMs + 150 - Date.now());
    if (pastInitialWaitMs > 0) await sleep(pastInitialWaitMs);
    assert.equal(processAlive(first.pid), true, 'renewed lease must keep watcher alive past initial deadline');

    // Once the renewed lease expires with no further hosts, the watcher exits cleanly.
    const [code, signal] = await waitForExit(child, secondLeaseMs + 10000);
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(hasBackendAssets(fx.webDir), true);
  });

  it('normal watch keeps running while installed and cleans up once plugin is removed', async () => {
    const fx = makeFixture('normal');
    const lockPath = `${fx.pidFile}.worker`;
    const worker = startWorker(fx.cfg);
    await waitForLockHolder(lockPath, worker.pid);

    await sleep(400);
    assert.equal(processAlive(worker.pid), true, 'watch worker must keep running while installed');
    assert.equal(hasBackendAssets(fx.webDir), true, 'assets must remain while installed');

    fs.writeFileSync(path.join(fx.magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    const [code, signal] = await waitForExit(worker);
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
    const [code, signal] = await waitForExit(immediate);
    assert.equal(signal, null);
    assert.equal(code, 0, 'immediate worker must run cleanup regardless of watch lock');
    assert.equal(hasBackendAssets(fx.webDir), false, 'immediate mode must clean downloaded assets');
  });
});
