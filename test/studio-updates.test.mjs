import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { ensureStudioConfig, binaryPath, setStudioAutoUpdate } from '../lib/studio-native.mjs';
import { acquireStudioUse, holdStudioResponse, newerStudioRelease, updateStudioAutomatically, watchStudioUpdates } from '../lib/studio-updates.mjs';
import { resolveStudioRelease } from '../lib/studio-upstream.mjs';
import { officialArchive } from './helpers/studio-official.mjs';

let root, archive;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-automatic-tests-'));
  archive = officialArchive(path.join(root, 'archive'));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(root, 'data-'));
  ensureStudioConfig(dataDir);
  const bin = binaryPath(dataDir);
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, 'current executable', { mode: 0o755 });
  const f = {
    dataDir, bin, requests: [], tasks: [], accounts: [], updating: false,
    status: { version: 'v0.3.6', running: true, ready: false, state: 'RUNNING', active_requests: 0, accounts: { total: 0, busy: 0 }, camoufox: { ready: false, preparing: false } }
  };
  f.fetchFn = async (url, init) => {
    url = String(url);
    f.requests.push(url);
    if (url.includes('github.com')) {
      if (url.includes('/download/')) {
        await f.onDownload?.();
        if (f.corrupt) return new Response('corrupt download');
      }
      if (f.offline) throw new Error('offline');
      return archive.fetchFn(url, init);
    }
    const pathname = new URL(url).pathname;
    if (pathname === '/api/auth/login') return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=fixture; Path=/' } });
    if (pathname === '/api/status') return Response.json(f.status);
    if (pathname === '/api/accounts/tasks') return Response.json({ tasks: f.tasks });
    if (pathname === '/api/accounts') return Response.json({ accounts: f.accounts });
    if (pathname === '/api/update') {
      await f.onUpdateStatus?.(init);
      return Response.json({ updating: f.updating, current: f.status.version });
    }
    assert.fail('A protected/deferred update must not stop or start the service: ' + pathname);
  };
  f.run = options => updateStudioAutomatically({ dataDir, fetchFn: f.fetchFn, ...options });
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return f;
}

const releaseLookups = f => f.requests.filter(url => url.includes('api.github.com')).length;

describe('Automatic official backend updates', () => {
  it('advances stable releases without downgrading newer, prerelease or unknown installations', () => {
    for (const [latest, installed, expected] of [
      ['v0.3.7', 'v0.3.6', true], ['v0.3.7', '0.3.7', false],
      ['v0.3.7', 'v0.4.0', false], ['v0.3.7', 'v0.4.0-beta.1', false],
      ['v0.3.7', 'v0.3.7-magpie.1', true], ['v0.3.7', 'v0.3.7-beta.1', true],
      ['v0.3.7-beta.1', 'v0.3.6', false], ['v0.3.7', 'development', false],
      ['v2.0.0', 'v1.99.99+local', true], ['v0.3.7', 'v01.3.6', false]
    ]) assert.equal(newerStudioRelease(latest, installed), expected, installed + ' -> ' + latest);
  });

  for (const [name, change] of [
    ['active generation', f => { f.status.active_requests = 1; }],
    ['browser preparation', f => { f.status.camoufox.preparing = true; }],
    ['legacy browser downloads', f => { f.status.camoufox = { ready: false, download: { received: 20, total: 20 } }; }],
    ['Google sign-in', f => { f.tasks = [{ state: 'running' }]; }],
    ['unreadable account activity', f => { f.status.accounts.total = 1; f.accounts = null; }],
    ['an incomplete account list', f => { f.status.accounts.total = 1; }],
    ['a concurrent official update', f => { f.updating = true; }],
    ['unknown request counters', f => { delete f.status.active_requests; }],
    ['unknown task states', f => { f.tasks = [{ state: 'new-upstream-state' }]; }]
  ]) it('defers for ' + name, async t => {
    const f = fixture(t);
    change(f);
    assert.equal((await f.run()).state, 'busy');
    assert.equal(releaseLookups(f), 0);
    assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
  });

  it('allows a cold upstream update-status lookup to take longer than five seconds', { timeout: 15000 }, async t => {
    const f = fixture(t);
    f.status.version = 'v0.3.7';
    f.onUpdateStatus = async ({ signal }) => {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5500);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    };
    assert.equal((await f.run()).state, 'current');
  });

  it('defers a real fetch timeout while reading the update-status body', async t => {
    const f = fixture(t);
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{'); // Headers arrive, but the JSON body never finishes.
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const original = f.fetchFn;
    let receivedHeaders = false;
    f.fetchFn = async (url, init) => {
      if (new URL(url).pathname !== '/api/update') return original(url, init);
      // Start the short timeout only once headers arrive, so slow CI connection
      // setup cannot accidentally turn this into a pre-header timeout test.
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${server.address().port}`, {
        ...init, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
      });
      receivedHeaders = true;
      setTimeout(() => controller.abort(new DOMException('body deadline exceeded', 'TimeoutError')), 10);
      return response;
    };
    assert.equal((await f.run()).state, 'busy');
    assert.equal(receivedHeaders, true, 'exercise body consumption rather than connect timeout');
    assert.equal(releaseLookups(f), 0);
    assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
  });

  for (const phase of ['before download', 'before replacement']) {
    it('defers a timed-out update-status check ' + phase + ' and can recover', async t => {
      const f = fixture(t);
      let calls = 0;
      f.onUpdateStatus = () => {
        if (++calls === (phase === 'before download' ? 1 : 2)) {
          throw new DOMException('upstream release lookup timed out', 'TimeoutError');
        }
      };
      assert.equal((await f.run()).state, 'busy');
      assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
      assert.equal(fs.readdirSync(f.dataDir).some(n => n.startsWith('.automatic-update.') && n.endsWith('.lock')), false);
      assert.equal(f.requests.some(url => url.includes('/download/')), phase === 'before replacement');
      const stateFile = path.join(f.dataDir, 'automatic-update.json');
      const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : {};
      assert.ok(!state.error && !state.failedArchive && !state.retryAt);
      f.onUpdateStatus = undefined;
      f.status.version = 'v0.3.7';
      assert.equal((await f.run()).state, 'current');
    });
  }

  for (const activity of ['request', 'sign-in', 'account refresh']) {
    it('rechecks ' + activity + ' activity after a slow update-status lookup', async t => {
      const f = fixture(t);
      let calls = 0;
      f.onUpdateStatus = () => {
        if (++calls === 2) {
          if (activity === 'request') f.status.active_requests = 1;
          else if (activity === 'sign-in') f.tasks = [{ state: 'running' }];
          else {
            f.status.accounts.total = 1;
            f.accounts = [{ id: 'a', state: 'restricted', verification_required: true, transition: 'refreshing' }];
          }
        }
      };
      assert.equal((await f.run()).state, 'busy');
      assert.equal(calls, 2, 'exercise the final check while holding the maintenance gate');
      assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
      assert.equal(fs.readdirSync(f.dataDir).some(n => n.startsWith('.automatic-update.') && n.endsWith('.lock')), false);
      if (activity === 'account refresh') {
        delete f.accounts[0].transition;
        f.status.version = 'v0.3.7';
        assert.equal((await f.run()).state, 'current', 'normal updates resume once the backend refresh ends');
      }
    });
  }

  it('does not hide non-timeout failures from the update-status endpoint', async t => {
    const f = fixture(t);
    f.onUpdateStatus = () => { throw new Error('unexpected backend failure'); };
    const result = await f.run();
    assert.equal(result.state, 'failed');
    assert.match(result.error, /unexpected backend failure/);
    assert.equal((await f.run()).state, 'waiting');
  });

  it('keeps explicit manual policy and custom programs out of automatic installation', async t => {
    const f = fixture(t);
    await setStudioAutoUpdate(false, { dataDir: f.dataDir });
    assert.equal((await f.run({ force: true })).state, 'disabled');
    await setStudioAutoUpdate(true, { dataDir: f.dataDir });
    const configPath = path.join(f.dataDir, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath));
    fs.writeFileSync(configPath, JSON.stringify({ ...config, backend: { mode: 'user', binaryPath: path.join(root, 'owned-program') } }));
    assert.equal((await f.run({ force: true })).state, 'disabled');
    assert.equal(f.requests.length, 0);
  });

  it('observes enabling automatic updates in a host started with manual policy', async t => {
    const f = fixture(t);
    f.status.version = 'v0.3.7';
    await setStudioAutoUpdate(false, { dataDir: f.dataDir });
    watchStudioUpdates({ dataDir: f.dataDir, fetchFn: f.fetchFn });
    assert.equal(f.requests.length, 0);
    await setStudioAutoUpdate(true, { dataDir: f.dataDir });
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(path.join(f.dataDir, 'automatic-update.json')) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal(releaseLookups(f), 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dataDir, 'automatic-update.json'))).version, 'v0.3.7');
  });

  it('accepts the older ready/download schema after all account tasks finish', async t => {
    const f = fixture(t);
    f.status.version = 'v0.3.7';
    f.status.camoufox = { ready: false };
    f.tasks = [{ state: 'done' }];
    assert.equal((await f.run()).state, 'current');
    assert.equal(releaseLookups(f), 1);
  });

  it('caches a successful latest-version check instead of requesting every minute', async t => {
    const f = fixture(t);
    f.status.version = 'v0.3.7';
    assert.equal((await f.run()).state, 'current');
    assert.equal((await f.run()).state, 'current');
    assert.equal(releaseLookups(f), 1);
    assert.ok(!f.requests.some(url => url.includes('/download/')));
  });

  it('leaves a manually installed newer executable unchanged', async t => {
    const f = fixture(t);
    f.status.version = 'v1.0.0';
    assert.equal((await f.run()).state, 'current');
    assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
    assert.ok(!f.requests.some(url => url.includes('/download/')));
  });

  for (const cause of ['offline', 'corrupt']) it('keeps the old service and backs off after ' + cause, async t => {
    const f = fixture(t);
    f[cause] = true;
    assert.equal((await f.run()).state, 'failed');
    const requests = f.requests.length;
    assert.equal((await f.run()).state, 'waiting');
    assert.equal(f.requests.length, requests);
    assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
    assert.equal(fs.readdirSync(f.dataDir).some(n => n.startsWith('.automatic-update.') && n.endsWith('.lock')), false);
  });

  it('rechecks activity after downloading and retains the verified archive for retry', async t => {
    const f = fixture(t);
    let release;
    f.onDownload = async () => { release = await acquireStudioUse({ dataDir: f.dataDir }); };
    try {
      assert.equal((await f.run()).state, 'busy');
      assert.equal(fs.readFileSync(f.bin, 'utf8'), 'current executable');
      assert.ok(fs.existsSync(path.join(f.dataDir, archive.name)));
      assert.equal(fs.readdirSync(f.dataDir).some(n => n.startsWith('.automatic-update.') && n.endsWith('.lock')), false);
    } finally { release?.(); }
  });

  it('holds streamed responses until their bodies finish or are cancelled', async t => {
    const f = fixture(t);
    f.status.version = 'v0.3.7';
    let source, cancelled = false;
    const release = await acquireStudioUse({ dataDir: f.dataDir });
    const response = holdStudioResponse(new Response(new ReadableStream({
      start(controller) { source = controller; controller.enqueue(new TextEncoder().encode('first chunk')); },
      cancel() { cancelled = true; }
    })), release);
    const reader = response.body.getReader();
    await reader.read();
    assert.equal((await f.run()).state, 'busy', 'response headers do not release a stream');
    await reader.cancel();
    assert.equal(cancelled, true);
    assert.equal((await f.run()).state, 'current');
    const completed = holdStudioResponse(new Response('finished'), await acquireStudioUse({ dataDir: f.dataDir }));
    assert.equal(await completed.text(), 'finished');
    assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);
  });

  it('releases a stream lease when its caller aborts before reading the body', async t => {
    const f = fixture(t), controller = new AbortController();
    const response = holdStudioResponse(new Response(new ReadableStream()), await acquireStudioUse({ dataDir: f.dataDir }), controller.signal);
    controller.abort();
    await response.body.cancel();
    assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);
  });

  it('waits for maintenance and removes a record whose PID was reused', async t => {
    const f = fixture(t);
    const release = await acquireStudioUse({ dataDir: f.dataDir });
    const name = fs.readdirSync(f.dataDir).find(n => n.startsWith('.studio-use.'));
    const owner = JSON.parse(fs.readFileSync(path.join(f.dataDir, name)));
    assert.ok(owner.started, 'this regression requires the current process start identity');
    release();
    const gate = path.join(f.dataDir, '.automatic-update.lock');
    fs.writeFileSync(gate, JSON.stringify(owner));
    await assert.rejects(acquireStudioUse({ dataDir: f.dataDir, timeoutMs: 30 }), /finishing an automatic update/);
    fs.writeFileSync(gate, JSON.stringify({ ...owner, started: 'not this process birth' }));
    (await acquireStudioUse({ dataDir: f.dataDir, timeoutMs: 1000 }))();
    assert.equal(fs.existsSync(gate), false);
  });

  it('keeps a successor gate created while another host reclaims an exited owner', async t => {
    const f = fixture(t);
    const stale = path.join(f.dataDir, '.automatic-update.exited.lock');
    const successor = path.join(f.dataDir, '.automatic-update.successor.lock');
    fs.writeFileSync(stale, JSON.stringify({ pid: process.pid, started: 'previous process birth' }));
    const read = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function(file, ...args) {
      const contents = read.call(this, file, ...args);
      if (file === stale && ++reads === 2) {
        fs.rmSync(stale);
        fs.writeFileSync(successor, JSON.stringify({ pid: process.pid }));
      }
      return contents;
    };
    try {
      await assert.rejects(acquireStudioUse({ dataDir: f.dataDir, timeoutMs: 30 }), /finishing an automatic update/);
      assert.ok(fs.existsSync(successor));
      assert.equal(fs.readdirSync(f.dataDir).some(n => n.startsWith('.studio-use.')), false);
    } finally { fs.readFileSync = read; }
  });

  it('respects another host in a different timezone and removes its abandoned leases', { timeout: 30000 }, async t => {
    const f = fixture(t);
    f.status.version = 'v0.3.7';
    const script = path.join(f.dataDir, 'holder.mjs');
    fs.writeFileSync(script, `import { acquireStudioUse } from ${JSON.stringify(new URL('../lib/studio-updates.mjs', import.meta.url).href)};\nawait acquireStudioUse({ dataDir: process.argv[2] });\nconsole.log('held');\nsetInterval(() => {}, 1000);\n`);
    const zone = process.env.TZ;
    const child = spawn(process.execPath, [script, f.dataDir], {
      stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true, env: { ...process.env, TZ: 'Asia/Shanghai' }
    });
    const exit = once(child, 'exit');
    try {
      const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) });
      assert.match(String(ready), /held/);
      process.env.TZ = 'UTC';
      assert.equal((await f.run()).state, 'busy');
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
      child.kill();
      await exit;
    }
    assert.equal((await f.run()).state, 'current');
    assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);
  });

  it('lazy-initializes ownStart inside live() before record() is ever called', { timeout: 20000 }, async t => {
    const f = fixture(t);
    const script = path.join(f.dataDir, 'fresh-updater.mjs');
    fs.writeFileSync(script, `
      import fs from 'node:fs';
      import path from 'node:path';
      import { updateStudioAutomatically } from ${JSON.stringify(new URL('../lib/studio-updates.mjs', import.meta.url).href)};
      const dataDir = process.argv[2];
      // Write a stale use lease carrying THIS process's PID with a previous boot identity,
      // then invoke updateStudioAutomatically without ever calling acquireStudioUse/record() first.
      const stale = path.join(dataDir, '.studio-use.' + process.pid + '.stale.json');
      fs.writeFileSync(stale, JSON.stringify({ pid: process.pid, started: 'stale-previous-boot', token: 'stale' }));
      const result = await updateStudioAutomatically({
        dataDir,
        force: true,
        fetchFn: async (url) => {
          const str = String(url);
          if (str.includes('api.github.com')) {
            return Response.json({
              tag_name: 'v0.3.7',
              assets: [
                'darwin-arm64.tar.gz', 'darwin-amd64.tar.gz', 'linux-arm64.tar.gz', 'linux-amd64.tar.gz', 'windows-amd64.zip'
              ].map(t => ({
                name: 'aistudio2api-v0.3.7-' + t,
                digest: 'sha256:' + 'a'.repeat(64),
                browser_download_url: 'https://github.com/Mag1cFall/AIStudio2API/releases/download/v0.3.7/aistudio2api-v0.3.7-' + t
              }))
            });
          }
          const p = new URL(str).pathname;
          if (p === '/api/auth/login') return new Response('{}', { headers: { 'Set-Cookie': 'aistudio_admin=fixture; Path=/' } });
          if (p === '/api/status') return Response.json({ version: 'v0.3.7', running: true, ready: false, state: 'RUNNING', active_requests: 0, accounts: { total: 0, busy: 0 }, camoufox: { ready: false, preparing: false } });
          if (p === '/api/accounts/tasks') return Response.json({ tasks: [] });
          if (p === '/api/update') return Response.json({ updating: false, current: 'v0.3.7' });
          throw new Error('unexpected ' + p);
        }
      });
      console.log(JSON.stringify({ result, staleExists: fs.existsSync(stale) }));
    `);
    const child = spawn(process.execPath, [script, f.dataDir], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, err);
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.result.state, 'current');
    assert.equal(parsed.staleExists, false);
  });

  it('preserves fresh corrupt/0-byte locks but reclaims unparseable locks older than 30s', async t => {
    const f = fixture(t);
    const corrupt = path.join(f.dataDir, '.automatic-update.corrupt.lock');
    fs.writeFileSync(corrupt, '');
    // Fresh 0-byte lock (simulating in-progress write) must still block.
    await assert.rejects(acquireStudioUse({ dataDir: f.dataDir, timeoutMs: 30 }), /finishing an automatic update/);
    assert.equal(fs.existsSync(corrupt), true);

    // Backdate mtime by 35 seconds -> must be reclaimed via content-checked unlink.
    const oldTime = new Date(Date.now() - 35_000);
    fs.utimesSync(corrupt, oldTime, oldTime);
    (await acquireStudioUse({ dataDir: f.dataDir, timeoutMs: 500 }))();
    assert.equal(fs.existsSync(corrupt), false);

    // Content-checked race: if an aged corrupt file is rewritten to valid live JSON before unlink, keep it.
    const raced = path.join(f.dataDir, '.automatic-update.raced.lock');
    fs.writeFileSync(raced, '{truncated');
    fs.utimesSync(raced, oldTime, oldTime);
    const origRead = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function(file, ...args) {
      if (file === raced && ++reads === 2) {
        fs.writeFileSync(raced, JSON.stringify({ pid: process.pid }));
      }
      return origRead.call(this, file, ...args);
    };
    try {
      await assert.rejects(acquireStudioUse({ dataDir: f.dataDir, timeoutMs: 30 }), /finishing an automatic update/);
      assert.equal(fs.existsSync(raced), true);
    } finally {
      fs.readFileSync = origRead;
    }
  });

  it('releases lease immediately in holdStudioResponse when body is null, consumed, or locked', async t => {
    const f = fixture(t);
    // null body (e.g. 204)
    holdStudioResponse(new Response(null, { status: 204 }), await acquireStudioUse({ dataDir: f.dataDir }));
    assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);

    // already consumed body (bodyUsed === true)
    const consumed = new Response('already read');
    assert.equal(await consumed.text(), 'already read');
    assert.equal(consumed.bodyUsed, true);
    holdStudioResponse(consumed, await acquireStudioUse({ dataDir: f.dataDir }));
    assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);

    // locked body
    const locked = new Response(new ReadableStream({ start() {} }));
    const reader = locked.body.getReader();
    try {
      holdStudioResponse(locked, await acquireStudioUse({ dataDir: f.dataDir }));
      assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);
    } finally {
      reader.releaseLock();
    }
  });

  it('does not eagerly read unconsumed 0-chunk streams and allows GC to reclaim abandoned leases', { timeout: 15000 }, async t => {
    const f = fixture(t);
    let pulls = 0;
    let sourceController;
    const stream = new ReadableStream({
      start(controller) { sourceController = controller; },
      pull() { pulls++; }
    }, { highWaterMark: 0 });
    const wrapped = holdStudioResponse(new Response(stream), await acquireStudioUse({ dataDir: f.dataDir }));
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(pulls, 0, 'holdStudioResponse must not trigger reader.read() before a consumer reads');

    const reader = wrapped.body.getReader();
    const pending = reader.read();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(pulls, 1, 'consumer read triggers pull on demand');
    sourceController.enqueue(new TextEncoder().encode('event'));
    sourceController.close();
    assert.equal(new TextDecoder().decode((await pending).value), 'event');
    assert.equal((await reader.read()).done, true);
    assert.equal(fs.readdirSync(f.dataDir).filter(n => n.startsWith('.studio-use.')).length, 0);

    // Verify in a --expose-gc subprocess that an abandoned unconsumed 0-chunk open stream is not self-pinned.
    const script = path.join(f.dataDir, 'gc-abandoned.mjs');
    fs.writeFileSync(script, `
      import { holdStudioResponse } from ${JSON.stringify(new URL('../lib/studio-updates.mjs', import.meta.url).href)};
      let released = false, cancelled = false, pulls = 0;
      (() => {
        const open = new ReadableStream({
          pull() { pulls++; },
          cancel() { cancelled = true; }
        }, { highWaterMark: 0 });
        holdStudioResponse(new Response(open), () => { released = true; });
      })();
      for (let i = 0; i < 20 && !released; i++) {
        globalThis.gc();
        await new Promise(r => setTimeout(r, 25));
      }
      console.log(JSON.stringify({ released, cancelled, pulls }));
    `);
    const child = spawn(process.execPath, ['--expose-gc', script], {
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, err);
    const gcResult = JSON.parse(out.trim());
    assert.equal(gcResult.pulls, 0);
    assert.equal(gcResult.released, true);
    assert.equal(gcResult.cancelled, true);
  });

  it('copies cached archive atomically and ignores stage cleanup EPERM in finally', async t => {
    const f = fixture(t);
    let release;
    f.onDownload = async () => { release = await acquireStudioUse({ dataDir: f.dataDir }); };
    const origRm = fs.promises.rm;
    let stageRmFailed = false;
    t.mock.method(fs.promises, 'rm', async (target, options) => {
      if (String(target).includes('magpie-studio-update-')) {
        stageRmFailed = true;
        // Still clean up in t.after so /tmp does not accumulate dirs.
        t.after(() => origRm.call(fs.promises, target, { recursive: true, force: true }).catch(() => {}));
        throw Object.assign(new Error('busy directory'), { code: 'EPERM' });
      }
      return origRm.call(fs.promises, target, options);
    });
    try {
      const outcome = await f.run();
      assert.equal(outcome.state, 'busy');
      assert.equal(stageRmFailed, true);
      assert.equal(fs.existsSync(path.join(f.dataDir, archive.name)), true);
      assert.equal(fs.readdirSync(f.dataDir).some(n => n.endsWith('.tmp')), false);
    } finally { release?.(); }
  });

  it('redacts proxy credentials on curl timeout/failure and rejects ASCII control chars in token', async t => {
    const priorToken = process.env.AI_STUDIO_GITHUB_TOKEN;
    try {
      // POSIX process.env strips at NUL, so test representable control chars on env token and NUL on proxy option.
      for (const badToken of ['tok\x01en', 'tok\x1ben', 'tok\x7fen', 'tok\ten', 'tok\r\nen']) {
        process.env.AI_STUDIO_GITHUB_TOKEN = badToken;
        await assert.rejects(
          resolveStudioRelease({ fetchFn() { assert.fail('must reject before network'); } }),
          /Invalid AI_STUDIO_GITHUB_TOKEN/
        );
      }
      delete process.env.AI_STUDIO_GITHUB_TOKEN;
      await assert.rejects(
        resolveStudioRelease({ proxy: 'http://127.0.0.1:8080\x00', fetchFn() { assert.fail('must reject before network'); } }),
        /Invalid proxy URL/
      );

      const secretProxy = 'http://alice:TOP_SECRET_PROXY_PASS@127.0.0.1:8080';
      let capturedArgs = null, capturedStdin = '';
      t.mock.method(childProcess, 'execFile', (_cmd, args, _opts, cb) => {
        capturedArgs = [...args];
        const err = Object.assign(
          new Error(`Command failed: curl --proxy ${secretProxy} https://api.github.com/repos/Mag1cFall/AIStudio2API/releases/latest`),
          { killed: true, signal: 'SIGTERM', code: null }
        );
        queueMicrotask(() => cb(err, '', ''));
        return {
          stdin: {
            on() {},
            end(data) { capturedStdin = String(data || ''); }
          }
        };
      });

      await assert.rejects(
        resolveStudioRelease({ proxy: secretProxy }),
        err => {
          assert.match(err.message, /curl timed out \(SIGTERM\)/);
          assert.doesNotMatch(err.message, /TOP_SECRET_PROXY_PASS/);
          assert.doesNotMatch(err.message, /Command failed/);
          return true;
        }
      );
      assert.equal(capturedArgs.includes('--proxy'), false, 'proxy must travel over curl --config stdin, not argv');
      assert.equal(capturedArgs.some(arg => arg.includes('TOP_SECRET_PROXY_PASS')), false);
      assert.match(capturedStdin, /proxy = "http:\/\/alice:TOP_SECRET_PROXY_PASS@127\.0\.0\.1:8080"/);

      // Generic curl error with no code/signal must still never leak raw execFile err.message.
      t.mock.method(childProcess, 'execFile', (_cmd, _args, _opts, cb) => {
        queueMicrotask(() => cb(new Error(`raw execFile error with ${secretProxy}`), '', ''));
        return { stdin: { on() {}, end() {} } };
      });
      await assert.rejects(
        resolveStudioRelease({ proxy: secretProxy }),
        err => {
          assert.match(err.message, /\(curl failed\)/);
          assert.doesNotMatch(err.message, /TOP_SECRET_PROXY_PASS|raw execFile/);
          return true;
        }
      );
    } finally {
      if (priorToken === undefined) delete process.env.AI_STUDIO_GITHUB_TOKEN;
      else process.env.AI_STUDIO_GITHUB_TOKEN = priorToken;
    }
  });
});
