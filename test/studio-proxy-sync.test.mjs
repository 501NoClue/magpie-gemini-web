import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import {
  ensureStudioConfig,
  saveStudioProxy,
  readStudioEnv,
  applyMagpieStudioProxy,
  resolveMagpieStudioProxy,
  studioCookieImportProxy,
  studioProxy,
  localStudio,
  ensureStudio,
  computeFileHash,
  listStudioAccountConfigs
} from '../lib/studio-native.mjs';
import { proxyLine } from '../lib/studio.mjs';
import { STUDIO_VERSION, PINNED_ARCHIVES } from './helpers/studio-legacy.mjs';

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

function writeMagpie(dir, { settings = {}, providers = [] } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'providers.json'), JSON.stringify({ providers }, null, 2) + '\n');
}

function writeAccount(dataDir, email, proxy) {
  const dir = path.join(dataDir, 'auth', email);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'account.json'), JSON.stringify({
    label: email, enabled: true, proxy, locale: '', timezone: ''
  }, null, 2) + '\n', { mode: 0o600 });
}

function writeValidManifest(dataDir, bin) {
  const pin = PINNED_ARCHIVES[`${process.platform}-${process.arch}`];
  fs.writeFileSync(path.join(dataDir, 'install-manifest.json'), JSON.stringify({
    version: STUDIO_VERSION.slice(1),
    platform: process.platform,
    arch: process.arch,
    archiveSha256: pin.sha256,
    binarySha256: computeFileHash(bin)
  }, null, 2) + '\n', { mode: 0o600 });
}

describe('AI Studio Magpie proxy synchronization', () => {
  let tmpRoot;
  let savedStudioProxyEnv;

  before(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-studio-proxy-sync-'));
    savedStudioProxyEnv = process.env.AI_STUDIO_PROXY;
    delete process.env.AI_STUDIO_PROXY;
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    if (savedStudioProxyEnv === undefined) delete process.env.AI_STUDIO_PROXY;
    else process.env.AI_STUDIO_PROXY = savedStudioProxyEnv;
  });

  it('resolves Magpie account, provider, and global choices, including Direct and named proxies', () => {
    const magpieDir = path.join(tmpRoot, 'resolve');
    writeMagpie(magpieDir, {
      settings: {
        proxy: 'http://127.0.0.1:7000',
        proxies: [{ id: 'pxoffice', name: 'office', url: '127.0.0.1:7890', user: 'u', pass: 'p' }]
      },
      providers: [{
        id: 'ai-studio',
        proxy: '@pxoffice',
        accountProxies: { 'user@gmail.com': 'direct' }
      }]
    });

    assert.deepEqual(
      resolveMagpieStudioProxy(magpieDir, { account: 'User@Gmail.com' }),
      { owned: true, proxy: '', source: 'account', direct: true }
    );
    assert.equal(resolveMagpieStudioProxy(magpieDir).source, 'provider');
    assert.equal(resolveMagpieStudioProxy(magpieDir).proxy, 'http://u:p@127.0.0.1:7890');

    writeMagpie(magpieDir, {
      settings: { proxy: 'direct' },
      providers: [{ id: 'ai-studio', proxy: '' }]
    });
    assert.deepEqual(
      resolveMagpieStudioProxy(magpieDir),
      { owned: true, proxy: '', source: 'global', direct: true }
    );

    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{ id: 'ai-studio', proxy: '' }]
    });
    assert.deepEqual(resolveMagpieStudioProxy(magpieDir), { owned: false });
  });

  it('Direct clears service PROXY and account proxies; inherit leaves the admin-page proxy', async () => {
    const dataDir = path.join(tmpRoot, 'direct-clear');
    const magpieDir = path.join(tmpRoot, 'direct-clear-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'keep@gmail.com', 'http://127.0.0.1:7890');

    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{ id: 'ai-studio', proxy: '' }]
    });
    const inherited = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(inherited.owned, false);
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:7890');
    assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, 'http://127.0.0.1:7890');

    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{ id: 'ai-studio', proxy: 'direct' }]
    });
    const cleared = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(cleared.owned, true);
    assert.equal(cleared.direct, true);
    assert.equal(cleared.source, 'provider');
    assert.equal(readStudioEnv(dataDir).PROXY, '');
    assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, '');
  });

  it('a Magpie provider or account URL is written to .env and account records', async () => {
    const dataDir = path.join(tmpRoot, 'url-sync');
    const magpieDir = path.join(tmpRoot, 'url-sync-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, '');
    writeAccount(dataDir, 'keep@gmail.com', 'http://127.0.0.1:1');

    writeMagpie(magpieDir, {
      settings: { proxy: 'http://127.0.0.1:7000' },
      providers: [{
        id: 'ai-studio',
        proxy: 'http://127.0.0.1:8000',
        accountProxies: { 'keep@gmail.com': 'socks5://127.0.0.1:1080' }
      }]
    });

    const hinted = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(hinted.source, 'provider');
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:8000');
    assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, 'socks5://127.0.0.1:1080');

    writeMagpie(magpieDir, {
      settings: { proxy: 'http://127.0.0.1:7000' },
      providers: [{
        id: 'ai-studio',
        proxy: 'http://127.0.0.1:8000',
        accountProxies: {
          'keep@gmail.com': 'socks5://127.0.0.1:1080',
          'other@gmail.com': 'http://127.0.0.1:9000'
        }
      }]
    });
    const providerOnly = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(providerOnly.source, 'provider');
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:8000');
    assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, 'socks5://127.0.0.1:1080');

    const account = await applyMagpieStudioProxy({
      dataDir, magpieDir, magpieAccount: 'keep@gmail.com'
    });
    assert.equal(account.source, 'provider');
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:8000');
    assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, 'socks5://127.0.0.1:1080');
  });

  it('mixed Magpie Direct and URL accounts keep per-account proxies without rewriting service PROXY when provider inherits', async () => {
    const dataDir = path.join(tmpRoot, 'mixed-accounts');
    const magpieDir = path.join(tmpRoot, 'mixed-accounts-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'direct@gmail.com', 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'proxy@gmail.com', 'http://127.0.0.1:7890');
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{
        id: 'ai-studio',
        proxy: '',
        accountProxies: {
          'direct@gmail.com': 'direct',
          'proxy@gmail.com': 'http://127.0.0.1:8000'
        }
      }]
    });

    const applied = await applyMagpieStudioProxy({
      dataDir, magpieDir, magpieAccount: 'proxy@gmail.com'
    });
    assert.equal(applied.owned, true);
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:7890');
    const byId = Object.fromEntries(listStudioAccountConfigs(dataDir).map(entry => [entry.id, entry.config.proxy]));
    assert.equal(byId['direct@gmail.com'], '');
    assert.equal(byId['proxy@gmail.com'], 'http://127.0.0.1:8000');
  });

  it('account-layer Magpie Direct clears a cookie-import proxy even when provider and global inherit', async () => {
    const dataDir = path.join(tmpRoot, 'account-direct');
    const magpieDir = path.join(tmpRoot, 'account-direct-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'keep@gmail.com', 'http://127.0.0.1:7890');
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{
        id: 'ai-studio',
        proxy: '',
        accountProxies: { 'keep@gmail.com': 'direct' }
      }]
    });

    assert.equal(resolveMagpieStudioProxy(magpieDir).owned, false);
    assert.equal(
      studioCookieImportProxy({ magpieDir, magpieAccount: 'keep@gmail.com' }, 'http://127.0.0.1:7890'),
      ''
    );
    assert.equal(
      studioCookieImportProxy({ magpieDir }, 'http://127.0.0.1:7890'),
      '',
      'a single Magpie account Direct choice must win over the cookie prompt before the email is known'
    );

    const applied = await applyMagpieStudioProxy({
      dataDir, magpieDir, magpieAccount: 'keep@gmail.com'
    });
    assert.equal(applied.source, 'account');
    assert.equal(applied.direct, true);
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:7890');
    assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, '');
  });

  it('Magpie Direct on one account leaves the other account proxy and service PROXY intact when provider inherits', async () => {
    const dataDir = path.join(tmpRoot, 'one-account-direct');
    const magpieDir = path.join(tmpRoot, 'one-account-direct-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'direct@gmail.com', 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'keep@gmail.com', 'socks5://127.0.0.1:1080');
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{
        id: 'ai-studio',
        proxy: '',
        accountProxies: { 'direct@gmail.com': 'direct' }
      }]
    });

    const applied = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(applied.owned, true);
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:7890');
    const byId = Object.fromEntries(listStudioAccountConfigs(dataDir).map(entry => [entry.id, entry.config.proxy]));
    assert.equal(byId['direct@gmail.com'], '');
    assert.equal(byId['keep@gmail.com'], 'socks5://127.0.0.1:1080');
  });

  it('startup with two Magpie accountProxies entries syncs each configured account', async () => {
    const dataDir = path.join(tmpRoot, 'startup-two-accounts');
    const magpieDir = path.join(tmpRoot, 'startup-two-accounts-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'one@gmail.com', 'http://127.0.0.1:1');
    writeAccount(dataDir, 'two@gmail.com', 'http://127.0.0.1:2');
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{
        id: 'ai-studio',
        proxy: '',
        accountProxies: {
          'one@gmail.com': 'direct',
          'two@gmail.com': 'http://127.0.0.1:9000'
        }
      }]
    });

    const applied = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(applied.owned, true);
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:7890');
    const byId = Object.fromEntries(listStudioAccountConfigs(dataDir).map(entry => [entry.id, entry.config.proxy]));
    assert.equal(byId['one@gmail.com'], '');
    assert.equal(byId['two@gmail.com'], 'http://127.0.0.1:9000');
  });

  it('Magpie proxy sync leaves a user-managed backend .env and account.json untouched', async () => {
    const dataDir = path.join(tmpRoot, 'user-backend-proxy');
    const magpieDir = path.join(tmpRoot, 'user-backend-proxy-magpie');
    const bin = path.join(tmpRoot, process.platform === 'win32' ? 'user-aistudio2api.exe' : 'user-aistudio2api');
    fs.writeFileSync(bin, 'user-bin', { mode: 0o755 });
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    config.backend = { mode: 'user', binaryPath: bin };
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config, null, 2) + '\n');
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'keep@gmail.com', 'socks5://127.0.0.1:1080');
    const envBefore = fs.readFileSync(path.join(dataDir, '.env'), 'utf8');
    const accountBefore = fs.readFileSync(path.join(dataDir, 'auth', 'keep@gmail.com', 'account.json'), 'utf8');
    writeMagpie(magpieDir, {
      settings: { proxy: 'direct' },
      providers: [{
        id: 'ai-studio',
        proxy: 'http://127.0.0.1:8000',
        accountProxies: { 'keep@gmail.com': 'direct' }
      }]
    });

    const applied = await applyMagpieStudioProxy({ dataDir, magpieDir, magpieAccount: 'keep@gmail.com' });
    assert.equal(applied.skipped, 'user_backend');
    assert.equal(applied.changed, false);
    assert.equal(fs.readFileSync(path.join(dataDir, '.env'), 'utf8'), envBefore);
    assert.equal(fs.readFileSync(path.join(dataDir, 'auth', 'keep@gmail.com', 'account.json'), 'utf8'), accountBefore);
  });

  it('Magpie proxy sync leaves files untouched when config.json is invalid', async () => {
    const dataDir = path.join(tmpRoot, 'invalid-config-proxy');
    const magpieDir = path.join(tmpRoot, 'invalid-config-proxy-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'keep@gmail.com', 'socks5://127.0.0.1:1080');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ backend: { mode: 'typo' } }, null, 2) + '\n');
    const envBefore = fs.readFileSync(path.join(dataDir, '.env'), 'utf8');
    const accountBefore = fs.readFileSync(path.join(dataDir, 'auth', 'keep@gmail.com', 'account.json'), 'utf8');
    writeMagpie(magpieDir, {
      settings: { proxy: 'direct' },
      providers: [{ id: 'ai-studio', proxy: 'direct' }]
    });

    const applied = await applyMagpieStudioProxy({ dataDir, magpieDir });
    assert.equal(applied.skipped, 'invalid_config');
    assert.equal(fs.readFileSync(path.join(dataDir, '.env'), 'utf8'), envBefore);
    assert.equal(fs.readFileSync(path.join(dataDir, 'auth', 'keep@gmail.com', 'account.json'), 'utf8'), accountBefore);
  });

  it('studio.proxy still wins over Magpie Direct, and cookie import follows Magpie when owned', async () => {
    const dataDir = path.join(tmpRoot, 'option-wins');
    const magpieDir = path.join(tmpRoot, 'option-wins-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeMagpie(magpieDir, {
      settings: { proxy: 'direct' },
      providers: [{ id: 'ai-studio', proxy: 'direct' }]
    });

    const skipped = await applyMagpieStudioProxy({
      dataDir, magpieDir, proxy: 'http://127.0.0.1:9000'
    });
    assert.equal(skipped.skipped, 'plugin');
    assert.equal(readStudioEnv(dataDir).PROXY, 'http://127.0.0.1:7890');

    assert.equal(
      studioCookieImportProxy({ magpieDir, proxy: undefined }, 'http://127.0.0.1:1111'),
      ''
    );
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{ id: 'ai-studio', proxy: '' }]
    });
    assert.equal(
      studioCookieImportProxy({ magpieDir }, 'http://127.0.0.1:1111'),
      'http://127.0.0.1:1111'
    );
  });

  it('studioProxy reports the Magpie source and pending restart until the service matches', async () => {
    const dataDir = path.join(tmpRoot, 'ui-source');
    const magpieDir = path.join(tmpRoot, 'ui-source-magpie');
    ensureStudioConfig(dataDir, undefined, { port: await freePort() });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    const pkgDir = path.join(dataDir, 'package');
    fs.mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(pkgDir, process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api'), 'bin');
    const local = localStudio({ dataDir });
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{ id: 'ai-studio', proxy: 'direct' }]
    });

    const fetchFn = async url => {
      if (String(url).includes('/api/auth/login')) {
        return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=t; Path=/', 'Content-Type': 'application/json' } });
      }
      if (String(url).endsWith('/api/config')) {
        return Response.json({ proxy: 'http://127.0.0.1:7890', active_proxy: 'http://127.0.0.1:7890' });
      }
      throw new Error(`unexpected ${url}`);
    };

    const pending = await studioProxy(local, { magpieDir, fetchFn });
    assert.equal(pending.wanted, '');
    assert.equal(pending.wantedSource, 'provider');
    assert.equal(pending.pending, 'restart');
    assert.match(proxyLine(pending, local, { commands: false }), /Magpie/);

    await applyMagpieStudioProxy({ dataDir, magpieDir });
    const appliedFetch = async url => {
      if (String(url).includes('/api/auth/login')) {
        return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=t; Path=/', 'Content-Type': 'application/json' } });
      }
      if (String(url).endsWith('/api/config')) {
        return Response.json({ proxy: '', active_proxy: '' });
      }
      throw new Error(`unexpected ${url}`);
    };
    const applied = await studioProxy(local, { magpieDir, fetchFn: appliedFetch });
    assert.deepEqual([applied.active, applied.source, applied.wanted, applied.wantedSource, applied.pending], ['', 'direct', '', 'provider', null]);
  });

  it('ensureStudio restarts a running managed service when Magpie Direct clears PROXY', { timeout: 20000 }, async () => {
    const dataDir = path.join(tmpRoot, 'restart-direct');
    const magpieDir = path.join(tmpRoot, 'restart-direct-magpie');
    const port = await freePort();
    ensureStudioConfig(dataDir, undefined, { port });
    saveStudioProxy(dataDir, 'http://127.0.0.1:7890');
    writeAccount(dataDir, 'keep@gmail.com', 'http://127.0.0.1:7890');
    writeMagpie(magpieDir, {
      settings: { proxy: '' },
      providers: [{ id: 'ai-studio', proxy: 'direct' }]
    });

    const pkg = path.join(dataDir, 'package');
    fs.mkdirSync(pkg, { recursive: true });
    const bin = path.join(pkg, process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api');
    fs.copyFileSync(process.execPath, bin, fs.constants.COPYFILE_FICLONE);
    writeValidManifest(dataDir, bin);

    const standIn = `
      const http = require('node:http');
      const proxy = process.env.STANDIN_PROXY || '';
      http.createServer((req, res) => {
        const json = body => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
        if (req.url === '/api/auth/login') {
          res.writeHead(200, { 'Set-Cookie': 'aistudio_admin=s; Path=/', 'Content-Type': 'application/json' });
          return res.end('{}');
        }
        if (req.url === '/api/status') return json({ version: process.env.VERSION, ready: true, running: true, state: 'RUNNING', accounts: { total: 1, ready: 1 } });
        if (req.url === '/api/config') return json({ proxy, active_proxy: proxy });
        if (req.url === '/api/accounts') return json({ accounts: [{ id: 'keep@gmail.com', label: 'keep@gmail.com', enabled: true, proxy, locale: '', timezone: '', note: '' }] });
        if (req.method === 'PUT' && req.url.startsWith('/api/accounts/')) return json({ id: 'keep@gmail.com', proxy: '' });
        if (req.url === '/api/control/stop') return json({});
        if (req.url === '/v1/models') return json({ object: 'list', data: [] });
        res.writeHead(404); res.end();
      }).listen(Number(process.env.PORT), '127.0.0.1');
    `;
    const nodeLib = path.join(path.dirname(fs.realpathSync(process.execPath)), '..', 'lib');
    const child = spawn(bin, ['-e', standIn], {
      env: {
        ...process.env,
        PORT: String(port),
        VERSION: STUDIO_VERSION,
        STANDIN_PROXY: 'http://127.0.0.1:7890',
        DYLD_LIBRARY_PATH: nodeLib,
        LD_LIBRARY_PATH: nodeLib
      },
      stdio: ['ignore', 'ignore', 'ignore']
    });
    const exited = new Promise(resolve => child.on('exit', resolve));
    fs.writeFileSync(path.join(dataDir, 'backend.pid'), `${child.pid}\n`);

    try {
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/api/status`);
          if (res.ok) break;
        } catch {}
        await new Promise(r => setTimeout(r, 50));
      }

      let spawned = 0;
      await ensureStudio({
        dataDir,
        magpieDir,
        managementOnly: true,
        startTimeoutMs: 3000,
        spawnFn: () => {
          spawned++;
          return { on() {}, unref() {} };
        }
      }).catch(() => {});

      assert.equal(readStudioEnv(dataDir).PROXY, '', 'Direct must clear the saved service proxy');
      assert.equal(listStudioAccountConfigs(dataDir)[0].config.proxy, '', 'Direct must clear the account proxy');
      assert.equal(spawned, 1, 'a running service whose PROXY no longer matches Magpie Direct must restart');
      await exited;
    } finally {
      try { child.kill('SIGKILL'); } catch {}
    }
  });
});
