import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cleanStudio,
  hasStudioAssets,
  hasStudioPersistedState,
  ensureStudioConfig,
  computeFileHash,
  saveStudioProxy,
  registerStudioHost,
  purgeStudioPersistedState,
  studioConfigKind
} from '../lib/studio-native.mjs';
import { STUDIO_VERSION, PINNED_ARCHIVES } from './helpers/studio-legacy.mjs';
import {
  cleanBackend,
  stopBackend,
  hasBackendAssets,
  localBackend,
  localSetup,
  pinnedBinary
} from '../lib/native.mjs';
import {
  isPluginInMagpie,
  cleanDownloadedAssets,
  registerMagpieCleanup,
  ensureDetachedWatcher,
  hasDownloadedAssets
} from '../lib/cleanup.mjs';
import { GeminiWebPlugin } from '../index.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  return port;
}

async function configureStudio(dataDir) {
  return ensureStudioConfig(dataDir, undefined, { port: await freePort() });
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

describe('Automatic & Manual Cleanup of Downloaded Assets', () => {
  let tmpRoot;
  const watchers = new Set();
  const spawnWatcher = (...args) => {
    const child = spawn(...args);
    watchers.add(child);
    return child;
  };

  afterEach(async () => {
    for (const child of watchers) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit', { signal: AbortSignal.timeout(10000) });
        child.ref();
        child.kill('SIGKILL');
        await exited;
      }
      watchers.delete(child);
    }
  });

  let savedXdgConfigHome;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-cleanup-test-'));
    savedXdgConfigHome = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(tmpRoot, 'xdg');
  });

  after(() => {
    if (savedXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = savedXdgConfigHome;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('1. cleanStudio stops running service and Camoufox, removes downloaded assets, and preserves auth & config', async () => {
    const dataDir = path.join(tmpRoot, 'studio-clean');
    await configureStudio(dataDir);
    fs.writeFileSync(path.join(dataDir, 'backend.log'), 'log line\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'backend.log.1'), 'old log\n', { mode: 0o600 });

    // Create a saved Google account in auth/
    const accDir = path.join(dataDir, 'auth', 'user@gmail.com');
    fs.mkdirSync(accDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(accDir, 'storage-state.json'), '{"cookies":[{"name":"SAPISID","value":"v","domain":".google.com"}],"origins":[]}\n', { mode: 0o600 });

    // Create package/, archive, manifest, launch record, and staging leftovers
    const pkgDir = path.join(dataDir, 'package');
    fs.mkdirSync(path.join(pkgDir, 'sub'), { recursive: true, mode: 0o700 });
    const binName = process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api';
    const binPath = path.join(pkgDir, binName);
    fs.copyFileSync(process.execPath, binPath, fs.constants.COPYFILE_FICLONE);
    fs.writeFileSync(path.join(pkgDir, 'sub', 'asset.txt'), 'asset', { mode: 0o400 });

    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const child = spawn(binPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, DYLD_LIBRARY_PATH: nodeLib, LD_LIBRARY_PATH: nodeLib },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const childExited = new Promise(resolve => child.on('exit', resolve));
    await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
    });

    // Harden package directory like protectPackage() does on Unix
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(pkgDir, 'sub'), 0o500);
      fs.chmodSync(pkgDir, 0o555);
    }

    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${child.pid}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'backend.launch.json'), '{"pid":1,"proxy":null,"proxyEnv":"none"}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'install-manifest.json'), `{"version":"${STUDIO_VERSION.slice(1)}"}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'aistudio2api-v0.2.19-magpie.1-darwin-arm64.tar.gz'), 'archive-bytes', { mode: 0o600 });
    fs.mkdirSync(path.join(dataDir, '.install.tmp.abcd'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, '.package.stage.abcd'), { recursive: true });
    fs.mkdirSync(path.join(dataDir, '.package.backup.abcd'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.studio-breakaway.ps1'), '# leftover helper\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'backend.breakaway.json'), '{}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'backend.breakaway.pid'), '1\n', { mode: 0o600 });

    // Create Camoufox runtime files (~300 MB archive + unpacked browser)
    const camoufoxDir = path.join(dataDir, 'runtime', 'camoufox', 'Camoufox.app', 'Contents', 'MacOS');
    fs.mkdirSync(camoufoxDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(camoufoxDir, 'camoufox'), 'browser-bin', { mode: 0o755 });
    fs.writeFileSync(path.join(dataDir, 'runtime', 'camoufox-152.0.4-beta.29-mac.arm64.zip.part'), 'part-bytes', { mode: 0o600 });
    fs.mkdirSync(path.join(dataDir, 'runtime', '.camoufox-stage-1234'), { recursive: true });

    assert.equal(hasStudioAssets(dataDir), true);

    try {
      const res = await cleanStudio({
        dataDir,
        fetchFn: async () => {
          throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
        }
      });
      assert.equal(res.cleaned, true);
      await childExited;
      assert.equal(processAlive(child.pid), false, 'running aistudio2api process must be stopped');
    } finally {
      try { process.kill(child.pid, 'SIGKILL'); } catch {}
    }

    assert.equal(hasStudioAssets(dataDir), false);
    assert.equal(fs.existsSync(pkgDir), false, 'package/ must be removed');
    assert.equal(fs.existsSync(path.join(dataDir, 'install-manifest.json')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'backend.pid')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'backend.launch.json')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'aistudio2api-v0.2.19-magpie.1-darwin-arm64.tar.gz')), false);
    assert.equal(fs.existsSync(path.join(dataDir, '.studio-breakaway.ps1')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'backend.breakaway.json')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'backend.breakaway.pid')), false);
    assert.equal(fs.existsSync(path.join(dataDir, 'runtime')), false, 'empty runtime/ directory must be removed');

    // Preserved files
    assert.equal(fs.existsSync(path.join(dataDir, 'config.json')), true, 'config.json must be preserved');
    assert.equal(fs.existsSync(path.join(dataDir, '.env')), true, '.env must be preserved');
    assert.equal(fs.existsSync(path.join(accDir, 'storage-state.json')), true, 'auth account must be preserved');
    assert.equal(fs.existsSync(path.join(dataDir, 'backend.log')), true, 'backend.log must be preserved');
  });

  it('2. cleanBackend stops running gemini-web2api-go, removes bin/, and preserves config, secrets & gemini.db', async () => {
    const dataDir = path.join(tmpRoot, 'web-clean');
    const binDir = path.join(dataDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const binName = process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go';
    const binPath = path.join(binDir, binName);
    fs.copyFileSync(process.execPath, binPath, fs.constants.COPYFILE_FICLONE);

    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 18083 }), { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_keep', adminToken: 'adm_keep' }), { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'gemini.db'), 'sqlite-data', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'backend-channel.json'), '{"channel":"optimized"}\n', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'argon-build.json'), `{"sha256":"${'a'.repeat(64)}"}\n`, { mode: 0o600 });

    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const child = spawn(binPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      env: { ...process.env, DYLD_LIBRARY_PATH: nodeLib, LD_LIBRARY_PATH: nodeLib },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const childExited = new Promise(resolve => child.on('exit', resolve));
    await new Promise((resolve, reject) => {
      child.once('message', resolve);
      child.once('error', reject);
    });
    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${child.pid}\n`, { mode: 0o600 });

    assert.equal(hasBackendAssets(dataDir), true);
    assert.ok(localBackend({ dataDir }));

    try {
      const res = await cleanBackend({ dataDir });
      assert.equal(res.cleaned, true);
      await childExited;
      assert.equal(processAlive(child.pid), false, 'running gemini-web2api-go process must be stopped');
    } finally {
      try { process.kill(child.pid, 'SIGKILL'); } catch {}
    }

    assert.equal(hasBackendAssets(dataDir), false);
    assert.equal(localBackend({ dataDir }), null, 'localBackend is null once binary is removed');
    assert.deepEqual(localSetup({ dataDir }), {
      origin: 'http://127.0.0.1:18083',
      baseURL: 'http://127.0.0.1:18083/v1',
      apiKey: 'gw_keep',
      adminToken: 'adm_keep'
    });
    assert.equal(fs.existsSync(path.join(dataDir, 'gemini.db')), true, 'gemini.db must be preserved');
  });

  it('3. isPluginInMagpie distinguishes installed, disabled ("off": true), stale paths, and removed states', () => {
    const magpieDir = path.join(tmpRoot, 'magpie-config');
    fs.mkdirSync(magpieDir, { recursive: true });

    // Missing plugins.json -> null
    assert.equal(isPluginInMagpie(magpieDir), null);

    // Invalid JSON -> null
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), '{not-valid');
    assert.equal(isPluginInMagpie(magpieDir), null);

    // Installed via npm spec
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'magpie-gemini-web@0.9.0' }]
    }));
    assert.equal(isPluginInMagpie(magpieDir), true);

    // Disabled via UI toggle ("off": true) -> still true!
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'magpie-gemini-web', off: true }]
    }));
    assert.equal(isPluginInMagpie(magpieDir), true);

    // Stale path entry pointing to a non-existent folder -> false!
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: path.join(tmpRoot, 'deleted-checkout-magpie-gemini-web'), off: true }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: path.join(tmpRoot, 'other-root') }), false);

    // Valid local path entry with package.json name === "magpie-gemini-web" -> true!
    const validLocalDir = path.join(tmpRoot, 'local-checkout');
    fs.mkdirSync(validLocalDir, { recursive: true });
    fs.writeFileSync(path.join(validLocalDir, 'package.json'), JSON.stringify({ name: 'magpie-gemini-web' }));
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: validLocalDir }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: path.join(tmpRoot, 'other-root') }), true);

    // Removed (empty plugins list) -> false!
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: []
    }));
    assert.equal(isPluginInMagpie(magpieDir), false);
  });

  it('4. detached watcher automatically cleans both Studio and Web assets when plugin is disabled then removed in Magpie', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-e2e');
    const studioDir = path.join(tmpRoot, 'studio-e2e');
    const webDir = path.join(tmpRoot, 'web-e2e');
    const pidFile = path.join(tmpRoot, 'watcher.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'magpie-gemini-web' }]
    }));

    await configureStudio(studioDir);
    fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');
    if (process.platform !== 'win32') fs.chmodSync(path.join(studioDir, 'package'), 0o555);
    fs.writeFileSync(path.join(studioDir, 'aistudio2api-v0.2.19-magpie.1-darwin-arm64.tar.gz'), 'archive');
    fs.mkdirSync(path.join(studioDir, 'runtime', 'camoufox'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'runtime', 'camoufox', 'camoufox-bin'), 'browser');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'storage-state.json'), '{}');
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890', locale: '', timezone: ''
    }));
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');

    // Populate Web downloaded assets + db
    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');
    fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
    fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_1', adminToken: 'adm_1' }));
    fs.writeFileSync(path.join(webDir, 'gemini.db'), 'db-keep');

    // Start the detached watcher with a fast poll interval (100ms)
    const watcher = ensureDetachedWatcher({
      magpieDir,
      studioDir,
      webDir,
      pidFile,
      pollMs: 100,
      spawnFn: spawnWatcher
    });
    assert.ok(watcher?.pid, 'detached watcher should be spawned');

    try {
      // Step 1: User toggles plugin OFF in Magpie ("off": true) -> assets must NOT be deleted
      fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
        plugins: [{ spec: 'magpie-gemini-web', off: true }]
      }));
      await sleep(300);
      assert.equal(hasStudioAssets(studioDir), true, 'disabling plugin must not delete Studio assets');
      assert.equal(hasBackendAssets(webDir), true, 'disabling plugin must not delete Web assets');
      assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'storage-state.json')), true, 'disabling plugin must keep Studio auth');
      assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true, 'disabling plugin must keep Studio config.json');
      assert.equal(fs.existsSync(path.join(studioDir, '.env')), true, 'disabling plugin must keep Studio .env');

      // Step 2: User deletes plugin in Magpie -> entry removed from plugins.json
      fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
        plugins: []
      }));

      const deadline = Date.now() + 30000;
      while (Date.now() < deadline && hasDownloadedAssets({ studioDir, webDir })) {
        await sleep(100);
      }

      assert.equal(hasStudioAssets(studioDir), false, 'Studio downloaded assets must be removed upon uninstall');
      assert.equal(hasStudioPersistedState(studioDir), false, 'Studio persisted account and proxy state must be removed upon uninstall');
      assert.equal(hasBackendAssets(webDir), false, 'Web downloaded assets must be removed upon uninstall');
      assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'storage-state.json')), false, 'Studio auth must be removed on plugin uninstall');
      assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), false, 'Studio config.json must be removed on plugin uninstall');
      assert.equal(fs.existsSync(path.join(studioDir, '.env')), false, 'Studio .env proxy must be removed on plugin uninstall');
      assert.equal(fs.existsSync(path.join(webDir, 'gemini.db')), true, 'Web gemini.db must be preserved');
      assert.equal(fs.existsSync(path.join(webDir, 'secrets.json')), true, 'Web secrets.json must be preserved');
    } finally {
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('5. CLI clean subcommands in scripts/studio.mjs and scripts/backend.mjs clean downloaded assets while keeping accounts', async () => {
    const studioDir = path.join(tmpRoot, 'cli-studio');
    const webDir = path.join(tmpRoot, 'cli-web');

    await configureStudio(studioDir);
    fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');
    fs.mkdirSync(path.join(studioDir, 'runtime', 'camoufox'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'runtime', 'camoufox', 'camoufox-bin'), 'cam');

    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web');
    fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
    fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_cli', adminToken: 'adm_cli' }));

    const runCli = (script, args) => new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [path.resolve(script), ...args], { stdio: 'pipe' });
      let out = '';
      proc.stdout.on('data', d => { out += d; });
      proc.stderr.on('data', d => { out += d; });
      proc.on('error', reject);
      proc.on('close', code => resolve({ code, out }));
    });

    const studioRes = await runCli('scripts/studio.mjs', ['clean', '--data-dir', studioDir]);
    assert.equal(studioRes.code, 0, studioRes.out);
    assert.equal(hasStudioAssets(studioDir), false);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);

    const webRes = await runCli('scripts/backend.mjs', ['clean', `--data-dir=${webDir}`]);
    assert.equal(webRes.code, 0, webRes.out);
    assert.equal(hasBackendAssets(webDir), false);
    assert.equal(fs.existsSync(path.join(webDir, 'config.json')), true);
  });

  it('6. registerMagpieCleanup exposes handle.pid, resets after reinstall, and cleans again on 2nd removal', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-reinstall');
    const studioDir = path.join(tmpRoot, 'studio-reinstall');
    const webDir = path.join(tmpRoot, 'web-reinstall');
    const pidFile = path.join(tmpRoot, 'watcher-reinstall.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'magpie-gemini-web' }]
    }));

    const seedAssets = async () => {
      await configureStudio(studioDir);
      fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
      fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');
      fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');
      fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
      fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_re', adminToken: 'adm_re' }));
    };

    await seedAssets();
    const handle = registerMagpieCleanup({ directory: magpieDir }, {
      studioDir,
      webDir,
      pidFile,
      pollMs: 80,
      spawnFn: spawnWatcher
    });
    assert.ok(handle, 'registerMagpieCleanup must return a handle');
    assert.ok(Number.isInteger(handle.pid) && handle.pid > 0, 'handle.pid must expose active watcher PID');

    try {
      // 1st removal
      fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
      handle.triggerIfRemoved();

      const deadline1 = Date.now() + 30000;
      while (Date.now() < deadline1 && hasDownloadedAssets({ studioDir, webDir })) {
        await sleep(80);
      }
      assert.equal(hasStudioAssets(studioDir), false, '1st removal must clean Studio assets');
      assert.equal(hasStudioPersistedState(studioDir), false, '1st removal must clear Studio persisted state');
      assert.equal(hasBackendAssets(webDir), false, '1st removal must clean Web assets');

      // Wait for 1st watcher to exit and clear pidFile
      const exitDeadline1 = Date.now() + 10000;
      while (Date.now() < exitDeadline1 && handle.pid !== undefined) {
        await sleep(50);
      }

      // Reinstall plugin in plugins.json and re-create assets
      fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
        plugins: [{ spec: 'magpie-gemini-web' }]
      }));
      await seedAssets();
      const rewatched = handle.ensureWatcher();
      assert.ok(rewatched?.pid, 'ensureWatcher must re-arm after reinstall');
      assert.ok(Number.isInteger(handle.pid) && handle.pid > 0, 'handle.pid must be populated after reinstall');

      // 2nd removal
      fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
      handle.triggerIfRemoved();

      const deadline2 = Date.now() + 30000;
      while (Date.now() < deadline2 && hasDownloadedAssets({ studioDir, webDir })) {
        await sleep(80);
      }
      assert.equal(hasStudioAssets(studioDir), false, '2nd removal must also clean Studio assets');
      assert.equal(hasStudioPersistedState(studioDir), false, '2nd removal must also clear Studio persisted state');
      assert.equal(hasBackendAssets(webDir), false, '2nd removal must also clean Web assets');
    } finally {
      handle.close();
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('7. stale or reused PIDs are never signaled and do not keep the watcher alive as an orphan', async () => {
    const studioDir = path.join(tmpRoot, 'stale-pid-studio');
    const webDir = path.join(tmpRoot, 'stale-pid-web');
    fs.mkdirSync(studioDir, { recursive: true });
    fs.mkdirSync(webDir, { recursive: true });

    const unrelated = spawn(process.execPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const exited = new Promise(resolve => unrelated.on('exit', resolve));
    await new Promise((resolve, reject) => {
      unrelated.once('message', resolve);
      unrelated.once('error', reject);
    });

    try {
      // Write unrelated process PID into backend.pid without matching binaries
      fs.writeFileSync(path.join(studioDir, 'backend.pid'), `${unrelated.pid}\n`);
      fs.writeFileSync(path.join(studioDir, 'backend.launch.json'), JSON.stringify({ pid: unrelated.pid, proxy: null, proxyEnv: 'none' }));
      fs.writeFileSync(path.join(webDir, 'backend.pid'), `${unrelated.pid}\n`);

      // hasStudioAssets and hasBackendAssets must ignore and clean up stale/unverified backend.pid
      assert.equal(hasStudioAssets(studioDir), false, 'unverified Studio backend.pid must not count as active asset');
      assert.equal(hasBackendAssets(webDir), false, 'unverified Web backend.pid must not count as active asset');
      assert.equal(fs.existsSync(path.join(studioDir, 'backend.pid')), false);
      assert.equal(fs.existsSync(path.join(webDir, 'backend.pid')), false);

      // Even when binaries exist on disk at different paths, cleanStudio / cleanBackend must not kill unrelated PID
      fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
      fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(studioDir, 'backend.pid'), `${unrelated.pid}\n`);

      fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
      fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(webDir, 'backend.pid'), `${unrelated.pid}\n`);

      await cleanStudio({ dataDir: studioDir });
      await cleanBackend({ dataDir: webDir });

      assert.equal(processAlive(unrelated.pid), true, 'unrelated process must survive cleanStudio and cleanBackend');
    } finally {
      try { unrelated.kill('SIGKILL'); } catch {}
      await exited;
    }
  });

  it('8. cleanStudio and cleanBackend serialize with .setup.lock and stopBackend rejects foreign listeners', async () => {
    const studioDir = path.join(tmpRoot, 'lock-studio');
    const webDir = path.join(tmpRoot, 'lock-web');
    await configureStudio(studioDir);
    fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');

    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'bin');
    fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
    fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_lock', adminToken: 'adm_lock' }));

    // Hold .setup.lock briefly and verify cleanStudio / cleanBackend wait for release
    const studioLock = path.join(studioDir, '.setup.lock');
    const webLock = path.join(webDir, '.setup.lock');
    fs.writeFileSync(studioLock, `${process.pid}\n${Date.now()}\ntoken\n`, { mode: 0o600 });
    fs.writeFileSync(webLock, `${process.pid}\n${Date.now()}\n`, { mode: 0o600 });

    let studioCleaned = false;
    let webCleaned = false;
    const pStudio = cleanStudio({ dataDir: studioDir }).then(() => { studioCleaned = true; });
    const pWeb = cleanBackend({ dataDir: webDir }).then(() => { webCleaned = true; });

    await sleep(150);
    assert.equal(studioCleaned, false, 'cleanStudio must wait while .setup.lock is held');
    assert.equal(webCleaned, false, 'cleanBackend must wait while .setup.lock is held');

    fs.rmSync(studioLock, { force: true });
    fs.rmSync(webLock, { force: true });
    await Promise.all([pStudio, pWeb]);
    assert.equal(studioCleaned, true);
    assert.equal(webCleaned, true);

    // stopBackend rejects foreign listener (HTTP 401 on /v1/models)
    await assert.rejects(
      stopBackend({
        dataDir: webDir,
        fetchFn: async () => new Response('unauthorized', { status: 401 })
      }),
      /Cannot stop unknown or foreign process/
    );
  });

  it('9. isPluginInMagpie matches local .tgz tarballs, remote .tgz URLs, and plugin entry files (Issue #125)', () => {
    const magpieDir = path.join(tmpRoot, 'magpie-tgz');
    fs.mkdirSync(magpieDir, { recursive: true });
    const otherRoot = path.join(tmpRoot, 'other-root-tgz');

    // Local versioned and unversioned .tgz tarballs
    const versionedTgz = path.join(tmpRoot, 'magpie-gemini-web-0.21.8.tgz');
    const plainTgz = path.join(tmpRoot, 'magpie-gemini-web.tgz');
    const otherTgz = path.join(tmpRoot, 'other-plugin-1.0.0.tgz');
    fs.writeFileSync(versionedTgz, 'fake-tgz');
    fs.writeFileSync(plainTgz, 'fake-tgz');
    fs.writeFileSync(otherTgz, 'fake-tgz');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: versionedTgz }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'versioned local .tgz must match');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: plainTgz }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'unversioned local .tgz must match');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: `file://${versionedTgz}` }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'file:// .tgz URL must match');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'https://github.com/501NoClue/magpie-gemini-web/releases/download/v0.21.8/magpie-gemini-web-0.21.8.tgz' }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'remote release .tgz URL must match');

    // Deleted post-install local .tgz matching magpie-gemini-web must still return true
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: path.join(tmpRoot, 'deleted-downloads', 'magpie-gemini-web-0.21.8.tgz') }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'deleted post-install matching .tgz must still match');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: path.join(tmpRoot, 'deleted-downloads', 'magpie-gemini-web.tgz') }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'deleted post-install unversioned .tgz must still match');

    // Non-matching missing .tgz and unrelated .tgz must not match
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: path.join(tmpRoot, 'missing-magpie-gemini-web-0.21.8.tgz') }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), false, 'non-matching missing local .tgz must not match');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: path.join(tmpRoot, 'deleted-downloads', 'other-pkg.tgz') }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), false, 'missing unrelated .tgz must not match');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: otherTgz }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), false, 'unrelated .tgz must not match');

    // Local file path pointing to .../magpie-gemini-web/index.mjs
    const localCheckout = path.join(tmpRoot, 'local-file-checkout');
    fs.mkdirSync(localCheckout, { recursive: true });
    fs.writeFileSync(path.join(localCheckout, 'package.json'), JSON.stringify({ name: 'magpie-gemini-web' }));
    const entryFile = path.join(localCheckout, 'index.mjs');
    fs.writeFileSync(entryFile, 'export default {};\n');

    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: entryFile }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), true, 'plugin entry index.mjs must match');

    // Unrelated .tgz sitting inside plugin checkout must not match
    const foreignTgzInside = path.join(localCheckout, 'unrelated-1.0.0.tgz');
    fs.writeFileSync(foreignTgzInside, 'fake');
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: foreignTgzInside }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), false, 'unrelated .tgz inside plugin dir must not match');

    // Unrelated local index.mjs must not match
    const otherCheckout = path.join(tmpRoot, 'other-plugin-checkout');
    fs.mkdirSync(otherCheckout, { recursive: true });
    fs.writeFileSync(path.join(otherCheckout, 'package.json'), JSON.stringify({ name: 'other-plugin' }));
    const otherEntry = path.join(otherCheckout, 'index.mjs');
    fs.writeFileSync(otherEntry, 'export default {};\n');
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: otherEntry }]
    }));
    assert.equal(isPluginInMagpie(magpieDir, { pluginRoot: otherRoot }), false, 'unrelated index.mjs must not match');
  });

  it('10. transient plugins.json removal restored within debounce window does NOT delete assets (Issue #125)', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-debounce');
    const studioDir = path.join(tmpRoot, 'studio-debounce');
    const webDir = path.join(tmpRoot, 'web-debounce');
    const pidFile = path.join(tmpRoot, 'watcher-debounce.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    const pluginsPath = path.join(magpieDir, 'plugins.json');
    fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));

    await configureStudio(studioDir);
    fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');
    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');
    fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
    fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_deb', adminToken: 'adm_deb' }));

    const watcher = ensureDetachedWatcher({
      magpieDir,
      studioDir,
      webDir,
      pidFile,
      pollMs: 60,
      confirmDelayMs: 450,
      spawnFn: spawnWatcher
    });
    assert.ok(watcher?.pid, 'detached watcher must spawn');

    try {
      // Wait for watcher to enter poll loop
      await sleep(120);

      // Simulate transient removal during plugin update, then restore well before 450ms confirmDelayMs
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [] }));
      await sleep(120);
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web@0.21.8' }] }));

      // Wait past the confirmation delay and verify assets survive untouched
      await sleep(650);
      assert.equal(hasStudioAssets(studioDir), true, 'transient rewrite must not delete Studio assets');
      assert.equal(hasBackendAssets(webDir), true, 'transient rewrite must not delete Web assets');

      // Now remove permanently and confirm cleanup still succeeds after debounce
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [] }));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && hasDownloadedAssets({ studioDir, webDir })) {
        await sleep(80);
      }
      assert.equal(hasStudioAssets(studioDir), false, 'confirmed removal must clean Studio assets');
      assert.equal(hasStudioPersistedState(studioDir), false, 'confirmed removal must clear Studio persisted state');
      assert.equal(hasBackendAssets(webDir), false, 'confirmed removal must clean Web assets');
    } finally {
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('11. stale watcher PID file with mismatched start time (PID reuse) or unrelated legacy PID is not treated as live', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-pid-reuse');
    const studioDir = path.join(tmpRoot, 'studio-pid-reuse');
    const webDir = path.join(tmpRoot, 'web-pid-reuse');
    const pidFile = path.join(tmpRoot, 'watcher-pid-reuse.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');

    const unrelated = spawn(process.execPath, ['-e', 'process.send("ready"); setInterval(() => {}, 1000)'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    const exited = new Promise(resolve => unrelated.on('exit', resolve));
    await new Promise((resolve, reject) => {
      unrelated.once('message', resolve);
      unrelated.once('error', reject);
    });

    try {
      // Case A: JSON PID record with mismatched started timestamp (simulates OS PID reuse)
      fs.writeFileSync(pidFile, JSON.stringify({
        pid: unrelated.pid,
        started: 'stale-boot-id:1',
        token: 'old-token'
      }) + '\n', { mode: 0o600 });

      let spawns = 0;
      const resA = ensureDetachedWatcher({
        magpieDir,
        studioDir,
        webDir,
        pidFile,
        pollMs: 100,
        spawnFn: (...args) => {
          spawns++;
          return spawnWatcher(...args);
        }
      });
      assert.equal(spawns, 1, 'mismatched started record must NOT be reused as a live watcher');
      assert.equal(resA.reused, false);
      assert.notEqual(resA.pid, unrelated.pid);

      // Verify new PID file records JSON { pid, started, token } and subsequent call reuses it
      const saved = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
      assert.equal(saved.pid, resA.pid);
      assert.ok(typeof saved.token === 'string' && saved.token.length > 0);
      const resReuse = ensureDetachedWatcher({
        magpieDir,
        studioDir,
        webDir,
        pidFile,
        pollMs: 100,
        spawnFn: () => {
          throw new Error('should reuse verified live watcher');
        }
      });
      assert.equal(resReuse.reused, true);
      assert.equal(resReuse.pid, resA.pid);

      // Case B: Legacy plain-integer PID file pointing at an unrelated live process
      // Use a dedicated pidFile so Case A's live worker lock does not legitimately satisfy Case B.
      const pidFileB = path.join(tmpRoot, 'watcher-pid-reuse-legacy.pid');
      try {
        fs.writeFileSync(pidFileB, `${unrelated.pid}\n`, { mode: 0o600 });
        let spawnsB = 0;
        const resB = ensureDetachedWatcher({
          magpieDir,
          studioDir,
          webDir,
          pidFile: pidFileB,
          pollMs: 100,
          spawnFn: (...args) => {
            spawnsB++;
            return spawnWatcher(...args);
          }
        });
        assert.equal(spawnsB, 1, 'legacy plain-integer PID of unrelated process must NOT be treated as live watcher');
        assert.equal(resB.reused, false);
        assert.notEqual(resB.pid, unrelated.pid);
      } finally {
        fs.rmSync(pidFileB, { force: true });
        fs.rmSync(`${pidFileB}.worker`, { force: true });
      }
    } finally {
      fs.rmSync(pidFile, { force: true });
      fs.rmSync(`${pidFile}.worker`, { force: true });
      try { unrelated.kill('SIGKILL'); } catch {}
      await exited;
    }
  });

  it('12. ensureDetachedWatcher respects live cross-host claim lock and recovers stale dead-PID claim', () => {
    const magpieDir = path.join(tmpRoot, 'magpie-claim');
    const studioDir = path.join(tmpRoot, 'studio-claim');
    const webDir = path.join(tmpRoot, 'web-claim');
    const pidFile = path.join(tmpRoot, 'watcher-claim.pid');
    const claimPath = `${pidFile}.claim`;

    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');

    try {
      // Fresh claim held by current live process prevents duplicate spawn
      fs.writeFileSync(claimPath, JSON.stringify({ pid: process.pid, started: null, token: 'live-claim' }) + '\n', { mode: 0o600 });
      let spawnCount = 0;
      const blocked = ensureDetachedWatcher({
        magpieDir,
        studioDir,
        webDir,
        pidFile,
        spawnFn: () => {
          spawnCount++;
          return { pid: 55555, on() {}, unref() {} };
        }
      });
      assert.equal(spawnCount, 0, 'live claim must prevent concurrent duplicate watcher spawn');
      assert.equal(blocked.reused, true);

      // Dead-PID claim is reclaimed immediately and watcher spawns cleanly
      fs.writeFileSync(claimPath, JSON.stringify({ pid: 999999, started: 'dead:1', token: 'dead-claim' }) + '\n', { mode: 0o600 });
      const recovered = ensureDetachedWatcher({
        magpieDir,
        studioDir,
        webDir,
        pidFile,
        processAliveFn: pid => pid === process.pid,
        spawnFn: () => {
          spawnCount++;
          return { pid: 44444, on() {}, unref() {} };
        }
      });
      assert.equal(spawnCount, 1, 'dead claim must be reclaimed');
      assert.equal(recovered.reused, false);
      assert.equal(recovered.pid, 44444);
      assert.equal(fs.existsSync(claimPath), false, 'claim file must be released after spawn');
    } finally {
      fs.rmSync(claimPath, { force: true });
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('13. detached watcher clamps pollMs <= 0 safely and exits cleanly on malformed MAGPIE_CLEANUP_CFG', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-clamp');
    const studioDir = path.join(tmpRoot, 'studio-clamp');
    const webDir = path.join(tmpRoot, 'web-clamp');
    const pidFile = path.join(tmpRoot, 'watcher-clamp.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    const pluginsPath = path.join(magpieDir, 'plugins.json');
    fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');
    fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
    fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_cl', adminToken: 'adm_cl' }));

    // A) Malformed MAGPIE_CLEANUP_CFG must exit 0 cleanly without unhandled throw and clear pidFile if owned
    const badPidFile = path.join(tmpRoot, 'bad-cfg.pid');
    const badChild = spawn(process.execPath, [path.resolve('lib/cleanup-detached.cjs')], {
      env: { ...process.env, MAGPIE_CLEANUP_CFG: '{not-json', MAGPIE_CLEANUP_PID_FILE: badPidFile },
      stdio: 'pipe'
    });
    let stderr = '';
    badChild.stderr.on('data', d => { stderr += d; });
    const [badCode] = await once(badChild, 'exit');
    assert.equal(badCode, 0, `malformed cfg should exit cleanly, stderr=${stderr}`);
    assert.equal(stderr.trim(), '', 'malformed cfg should not print uncaught exception');

    // B) pollMs <= 0 passed directly to detached worker is clamped >= 50ms and still cleans on uninstall
    let passedCfg = null;
    const watcher = ensureDetachedWatcher({
      magpieDir,
      studioDir,
      webDir,
      pidFile,
      pollMs: -25,
      confirmDelayMs: 120,
      spawnFn: (cmd, args, opts) => {
        passedCfg = JSON.parse(opts.env.MAGPIE_CLEANUP_CFG);
        // Also pass raw 0 directly to worker to verify worker-side clamp as well
        const rawEnv = {
          ...opts.env,
          MAGPIE_CLEANUP_CFG: JSON.stringify({ ...passedCfg, pollMs: 0 })
        };
        return spawnWatcher(cmd, args, { ...opts, env: rawEnv });
      }
    });
    assert.ok(watcher?.pid);
    assert.equal(passedCfg.pollMs, 50, 'ensureDetachedWatcher must clamp pollMs <= 0 to 50ms');

    try {
      await sleep(150);
      assert.equal(hasBackendAssets(webDir), true, 'assets must remain while plugin is installed');

      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [] }));
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && hasBackendAssets(webDir)) {
        await sleep(60);
      }
      assert.equal(hasBackendAssets(webDir), false, 'clamped watcher must clean assets after uninstall');
    } finally {
      fs.rmSync(pidFile, { force: true });
      fs.rmSync(badPidFile, { force: true });
    }
  });

  it('14. registerMagpieCleanup triggerIfRemoved debounces immediate mode and re-arms after transient restore', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-imm-debounce');
    const studioDir = path.join(tmpRoot, 'studio-imm-debounce');
    const webDir = path.join(tmpRoot, 'web-imm-debounce');
    const pidFile = path.join(tmpRoot, 'watcher-imm-debounce.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    const pluginsPath = path.join(magpieDir, 'plugins.json');
    fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));

    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');
    fs.writeFileSync(path.join(webDir, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: await freePort() }));
    fs.writeFileSync(path.join(webDir, 'secrets.json'), JSON.stringify({ apiKey: 'gw_imm', adminToken: 'adm_imm' }));

    const spawned = [];
    const handle = registerMagpieCleanup({ directory: magpieDir }, {
      studioDir,
      webDir,
      pidFile,
      pollMs: 80,
      confirmDelayMs: 350,
      spawnFn: (...args) => {
        const child = spawnWatcher(...args);
        spawned.push(child);
        return child;
      }
    });
    assert.ok(handle?.pid);

    try {
      // Kill initial watch worker so triggerIfRemoved takes the mode:'immediate' path
      const first = spawned[0];
      first.ref();
      const firstExited = once(first, 'exit', { signal: AbortSignal.timeout(10000) });
      first.kill('SIGKILL');
      await firstExited;
      fs.rmSync(pidFile, { force: true });

      // Transient removal triggers mode:'immediate', then plugin restores before 350ms confirmDelayMs
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [] }));
      assert.equal(handle.triggerIfRemoved(), true);
      assert.equal(spawned.length, 2, 'triggerIfRemoved should spawn immediate worker when watcher is gone');
      spawned[1].ref();
      const immExited = once(spawned[1], 'exit', { signal: AbortSignal.timeout(10000) });

      // Restore during the grace window measured from worker spawn, not from a
      // later identity lookup that can take longer than confirmDelayMs on Windows.
      const spawnedAt = Date.now();
      await sleep(100);
      assert.ok(
        Date.now() - spawnedAt < 350,
        'watcher start lookup must not block the parent event loop past confirmDelayMs'
      );
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));

      // Wait for immediate worker to finish grace window + exit without deleting assets
      await immExited;
      assert.equal(hasBackendAssets(webDir), true, 'immediate mode must abort wipe when plugin reappears during grace window');

      // Recheck is confirmDelayMs + 50ms after triggerIfRemoved. Wait until that
      // timer can fire instead of assuming a fixed 150ms is enough on slow hosts.
      const rearmDeadline = Date.now() + 5000;
      while (Date.now() < rearmDeadline) {
        if (Number.isInteger(handle.pid) && handle.pid > 0) break;
        await sleep(50);
      }
      assert.ok(Number.isInteger(handle.pid) && handle.pid > 0, 'watcher should re-arm after transient removal');
    } finally {
      handle.close();
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('15. leftover Studio config without binaries still starts the watcher and is wiped on uninstall', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-leftover');
    const studioDir = path.join(tmpRoot, 'studio-leftover');
    const webDir = path.join(tmpRoot, 'web-leftover');
    const pidFile = path.join(tmpRoot, 'watcher-leftover.pid');

    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'magpie-gemini-web' }]
    }));
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'stale@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'stale@gmail.com', 'account.json'), JSON.stringify({
      label: 'stale@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.mkdirSync(webDir, { recursive: true });

    assert.equal(hasStudioAssets(studioDir), false, 'leftover config is not a downloaded asset');
    assert.equal(hasStudioPersistedState(studioDir), true, 'leftover config and accounts count as persisted state');

    const watcher = ensureDetachedWatcher({
      magpieDir,
      studioDir,
      webDir,
      pidFile,
      pollMs: 80,
      spawnFn: spawnWatcher
    });
    assert.ok(watcher?.pid, 'watcher must start for leftover persisted Studio state');

    try {
      fs.writeFileSync(path.join(magpieDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline && hasStudioPersistedState(studioDir)) {
        await sleep(80);
      }
      assert.equal(hasStudioPersistedState(studioDir), false, 'uninstall must wipe leftover Studio proxy and accounts');
      assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), false);
      assert.equal(fs.existsSync(path.join(studioDir, '.env')), false);
      assert.equal(fs.existsSync(path.join(studioDir, 'auth')), false);
    } finally {
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('16. invalid or unreadable Studio config never deletes auth, config.json, or .env', async () => {
    const studioDir = path.join(tmpRoot, 'studio-invalid-config');
    const webDir = path.join(tmpRoot, 'web-invalid-config');
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.writeFileSync(path.join(studioDir, 'config.json'), JSON.stringify({
      version: 1,
      backend: { mode: 'typo' }
    }, null, 2) + '\n');
    fs.mkdirSync(webDir, { recursive: true });

    assert.equal(studioConfigKind(studioDir), 'invalid');
    assert.equal(hasStudioPersistedState(studioDir), false, 'corrupt config must not keep arming persisted-state cleanup');

    const invalid = await cleanDownloadedAssets({ studioDir, webDir });
    assert.equal(invalid.studio.persisted?.purged, false);
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);
    assert.equal((await purgeStudioPersistedState({ dataDir: studioDir })).skipped, 'invalid_config');

    fs.rmSync(path.join(studioDir, 'config.json'), { force: true });
    fs.mkdirSync(path.join(studioDir, 'config.json'));
    assert.equal(studioConfigKind(studioDir), 'invalid');
    const unreadable = await cleanDownloadedAssets({ studioDir, webDir });
    assert.equal(unreadable.studio.persisted?.purged, false);
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);
  });

  it('17. uninstalling one Magpie host keeps shared Studio state while another host still has the plugin', async () => {
    const studioDir = path.join(tmpRoot, 'studio-shared-hosts');
    const webDir = path.join(tmpRoot, 'web-shared-hosts');
    const hostA = path.join(tmpRoot, 'magpie-host-a');
    const hostB = path.join(tmpRoot, 'magpie-host-b');
    fs.mkdirSync(hostA, { recursive: true });
    fs.mkdirSync(hostB, { recursive: true });
    fs.writeFileSync(path.join(hostA, 'plugins.json'), JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    fs.writeFileSync(path.join(hostB, 'plugins.json'), JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.mkdirSync(path.join(studioDir, 'package'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');
    fs.mkdirSync(webDir, { recursive: true });
    registerStudioHost(studioDir, hostA);
    registerStudioHost(studioDir, hostB);

    fs.writeFileSync(path.join(hostA, 'plugins.json'), JSON.stringify({ plugins: [] }));
    const first = await cleanDownloadedAssets({ studioDir, webDir, magpieDir: hostA });
    assert.equal(first.studio.skipped, 'other_host');
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);
    assert.equal(hasStudioAssets(studioDir), true, 'shared binaries must stay while another host still has the plugin');

    fs.writeFileSync(path.join(hostB, 'plugins.json'), JSON.stringify({ plugins: [] }));
    const second = await cleanDownloadedAssets({ studioDir, webDir, magpieDir: hostB });
    assert.equal(second.studio.persisted?.purged, true);
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), false);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), false);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), false);
  });

  it('18. disable, transient uninstall, and upgrade keep Studio auth, config.json, and .env', async () => {
    const magpieDir = path.join(tmpRoot, 'magpie-preserve-state');
    const studioDir = path.join(tmpRoot, 'studio-preserve-state');
    const webDir = path.join(tmpRoot, 'web-preserve-state');
    const pidFile = path.join(tmpRoot, 'watcher-preserve-state.pid');
    const pluginsPath = path.join(magpieDir, 'plugins.json');

    fs.mkdirSync(magpieDir, { recursive: true });
    fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.mkdirSync(path.join(webDir, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(webDir, 'bin', process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'), 'web-bin');

    const handle = registerMagpieCleanup({ directory: magpieDir }, {
      studioDir,
      webDir,
      pidFile,
      pollMs: 80,
      confirmDelayMs: 250,
      spawnFn: spawnWatcher
    });
    assert.ok(handle?.pid);

    const assertPreserved = label => {
      assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true, `${label} must keep Studio auth`);
      assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true, `${label} must keep Studio config.json`);
      assert.equal(fs.existsSync(path.join(studioDir, '.env')), true, `${label} must keep Studio .env`);
    };

    try {
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web', off: true }] }));
      await sleep(300);
      assertPreserved('disable');

      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
      await sleep(150);
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [] }));
      handle.triggerIfRemoved();
      await sleep(80);
      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
      await sleep(400);
      assertPreserved('transient uninstall');

      fs.writeFileSync(pluginsPath, JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web@0.21.10' }] }));
      await sleep(300);
      assertPreserved('upgrade');
    } finally {
      handle.close();
      fs.rmSync(pidFile, { force: true });
    }
  });

  it('19. unreadable managed host metadata never deletes shared Studio auth, config.json, or .env', async () => {
    const studioDir = path.join(tmpRoot, 'studio-hosts-unreadable');
    const webDir = path.join(tmpRoot, 'web-hosts-unreadable');
    const hostA = path.join(tmpRoot, 'magpie-host-unreadable-a');
    const hostB = path.join(tmpRoot, 'magpie-host-unreadable-b');
    fs.mkdirSync(hostA, { recursive: true });
    fs.mkdirSync(hostB, { recursive: true });
    fs.writeFileSync(path.join(hostA, 'plugins.json'), JSON.stringify({ plugins: [] }));
    fs.writeFileSync(path.join(hostB, 'plugins.json'), JSON.stringify({ plugins: [{ spec: 'magpie-gemini-web' }] }));
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.mkdirSync(webDir, { recursive: true });
    registerStudioHost(studioDir, hostA);
    registerStudioHost(studioDir, hostB);
    fs.writeFileSync(path.join(studioDir, 'managed-hosts.json'), '{not-json', { mode: 0o600 });

    const cleaned = await cleanDownloadedAssets({ studioDir, webDir, magpieDir: hostA });
    assert.equal(cleaned.studio.skipped, 'hosts_unreadable');
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);
  });

  it('20. custom-dir uninstall keeps shared Studio state while the default Magpie config dir still has the plugin', async () => {
    const studioDir = path.join(tmpRoot, 'studio-default-peer');
    const webDir = path.join(tmpRoot, 'web-default-peer');
    const customDir = path.join(tmpRoot, 'magpie-custom-peer');
    const defaultDir = path.join(process.env.XDG_CONFIG_HOME, 'magpie');
    fs.mkdirSync(customDir, { recursive: true });
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    fs.writeFileSync(path.join(defaultDir, 'plugins.json'), JSON.stringify({
      plugins: [{ spec: 'magpie-gemini-web' }]
    }));
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.mkdirSync(webDir, { recursive: true });
    registerStudioHost(studioDir, customDir);

    const first = await cleanDownloadedAssets({ studioDir, webDir, magpieDir: customDir });
    assert.equal(first.studio.skipped, 'other_host');
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);

    fs.writeFileSync(path.join(defaultDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    const second = await cleanDownloadedAssets({ studioDir, webDir, magpieDir: customDir });
    assert.equal(second.studio.persisted?.purged, true);
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), false);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), false);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), false);
  });

  it('21. corrupt default Magpie plugins.json blocks custom-dir uninstall from purging shared Studio state', async () => {
    const studioDir = path.join(tmpRoot, 'studio-default-corrupt');
    const webDir = path.join(tmpRoot, 'web-default-corrupt');
    const customDir = path.join(tmpRoot, 'magpie-custom-corrupt');
    const defaultDir = path.join(tmpRoot, 'magpie-default-corrupt');
    fs.mkdirSync(customDir, { recursive: true });
    fs.mkdirSync(defaultDir, { recursive: true });
    fs.writeFileSync(path.join(customDir, 'plugins.json'), JSON.stringify({ plugins: [] }));
    fs.writeFileSync(path.join(defaultDir, 'plugins.json'), '{not-json');
    await configureStudio(studioDir);
    saveStudioProxy(studioDir, 'http://127.0.0.1:7890');
    fs.mkdirSync(path.join(studioDir, 'auth', 'keep@gmail.com'), { recursive: true });
    fs.writeFileSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json'), JSON.stringify({
      label: 'keep@gmail.com', enabled: true, proxy: 'http://127.0.0.1:7890'
    }));
    fs.mkdirSync(webDir, { recursive: true });
    registerStudioHost(studioDir, customDir);

    const cleaned = await cleanDownloadedAssets({
      studioDir,
      webDir,
      magpieDir: customDir,
      defaultMagpieDir: defaultDir
    });
    assert.equal(cleaned.studio.skipped, 'other_host');
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);

    fs.rmSync(path.join(defaultDir, 'plugins.json'), { force: true });
    fs.mkdirSync(path.join(defaultDir, 'plugins.json'));
    const unreadable = await cleanDownloadedAssets({
      studioDir,
      webDir,
      magpieDir: customDir,
      defaultMagpieDir: defaultDir
    });
    assert.equal(unreadable.studio.skipped, 'other_host');
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), true);

    fs.rmSync(path.join(defaultDir, 'plugins.json'), { recursive: true, force: true });
    const missing = await cleanDownloadedAssets({
      studioDir,
      webDir,
      magpieDir: customDir,
      defaultMagpieDir: defaultDir
    });
    assert.equal(missing.studio.persisted?.purged, true);
    assert.equal(fs.existsSync(path.join(studioDir, 'auth', 'keep@gmail.com', 'account.json')), false);
    assert.equal(fs.existsSync(path.join(studioDir, 'config.json')), false);
    assert.equal(fs.existsSync(path.join(studioDir, '.env')), false);
  });
});
