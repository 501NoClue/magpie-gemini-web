import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { setProcRoot } from '../lib/proc.mjs';
import {
  sleep,
  singleFlight,
  computeFileHash,
  writeFileAtomic,
  writePrivateJson,
  readFileTailSync,
  rotateLog,
  unlockDirectoriesRecursive,
  forceRemovePath,
  redactProxyUrl,
  withSetupLock
} from '../lib/shared/fs-utils.mjs';
import {
  sameExecutable,
  replacedExecutable,
  launchedFrom,
  processStarted,
  processStartedAsync,
  verifyProcessIdentity,
  findProcessPids,
  findListenerPids,
  terminateVerifiedPids
} from '../lib/shared/proc-inspect.mjs';
import {
  normalizeCookiePasteText,
  parseCookiePairsFromTable,
  parseCookiePairsFromHeader,
  parseCookiePairs,
  parseCookieJsonEnvelope,
  validateProxyUrlCore
} from '../lib/shared/cookies.mjs';

describe('lib/shared/fs-utils.mjs', () => {
  let root;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-shared-fs-'));
  });
  afterEach(() => {
    setProcRoot();
  });
  after(() => {
    unlockDirectoriesRecursive(root);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('singleFlight deduplicates concurrent calls and cleans up on resolve, reject, and sync throw', async () => {
    const map = new Map();
    let runs = 0;
    const work = () => {
      const id = ++runs;
      return sleep(20).then(() => `run-${id}`);
    };
    const [a, b, c] = await Promise.all([
      singleFlight(map, 'k', work),
      singleFlight(map, 'k', work),
      singleFlight(map, 'other', work)
    ]);
    assert.equal(a, b);
    assert.notEqual(a, c);
    assert.equal(runs, 2);
    assert.equal(map.size, 0);

    // Next call after completion runs fresh.
    const next = await singleFlight(map, 'k', work);
    assert.equal(next, 'run-3');
    assert.equal(map.size, 0);

    // Async rejection cleans up.
    await assert.rejects(
      Promise.all([
        singleFlight(map, 'err', () => sleep(10).then(() => { throw new Error('async boom'); })),
        singleFlight(map, 'err', () => Promise.resolve('should not run'))
      ]),
      /async boom/
    );
    assert.equal(map.size, 0);

    // Synchronous throw returns rejected promise and leaves map clean.
    await assert.rejects(
      singleFlight(map, 'sync', () => { throw new Error('sync boom'); }),
      /sync boom/
    );
    assert.equal(map.size, 0);
  });

  it('computeFileHash streams in 256 KiB chunks and closes FD in finally', t => {
    const emptyPath = path.join(root, 'empty.bin');
    fs.writeFileSync(emptyPath, Buffer.alloc(0));
    assert.equal(computeFileHash(emptyPath), crypto.createHash('sha256').update('').digest('hex'));

    const bigBuf = crypto.randomBytes(256 * 1024 * 2 + 12345);
    const bigPath = path.join(root, 'big.bin');
    fs.writeFileSync(bigPath, bigBuf);
    const expected = crypto.createHash('sha256').update(bigBuf).digest('hex');

    const origRead = fs.readSync;
    const origClose = fs.closeSync;
    let reads = 0;
    const readMock = t.mock.method(fs, 'readSync', (...args) => {
      reads++;
      return origRead(...args);
    });
    try {
      assert.equal(computeFileHash(bigPath), expected);
      assert.ok(reads >= 3, `expected chunked reads (>=3), got ${reads}`);
    } finally {
      readMock.mock.restore();
    }

    // Verify FD is closed when readSync throws.
    let closedFd = null;
    const failRead = t.mock.method(fs, 'readSync', () => { throw new Error('EIO'); });
    const trackClose = t.mock.method(fs, 'closeSync', fd => {
      closedFd = fd;
      return origClose(fd);
    });
    try {
      assert.throws(() => computeFileHash(bigPath), /EIO/);
      assert.equal(typeof closedFd, 'number');
    } finally {
      failRead.mock.restore();
      trackClose.mock.restore();
    }
  });

  it('writeFileAtomic and writePrivateJson clean up .tmp on error and enforce mode', t => {
    const dir = path.join(root, 'atomic');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'secret-config.json');

    writePrivateJson(target, { a: 1, b: 'two' });
    assert.equal(fs.readFileSync(target, 'utf8'), '{\n  "a": 1,\n  "b": "two"\n}\n');
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(dir), ['secret-config.json']);

    // Simulate rename failure: original file stays intact and temp file is removed.
    const renameMock = t.mock.method(fs, 'renameSync', () => { throw new Error('EXDEV'); });
    try {
      assert.throws(() => writeFileAtomic(target, 'corrupted', { mode: 0o600 }), /EXDEV/);
    } finally {
      renameMock.mock.restore();
    }
    assert.equal(fs.readFileSync(target, 'utf8'), '{\n  "a": 1,\n  "b": "two"\n}\n');
    assert.deepEqual(fs.readdirSync(dir), ['secret-config.json'], 'temporary file must be cleaned up in finally');

    // Post-rename chmodSync must still be invoked and tolerate EPERM/ENOSYS/ENOTSUP, while rethrowing other errors.
    const origChmod = fs.chmodSync;
    for (const code of ['EPERM', 'ENOSYS', 'ENOTSUP']) {
      let sawTargetChmod = false;
      const chmodMock = t.mock.method(fs, 'chmodSync', (file, mode) => {
        if (file === target) {
          sawTargetChmod = true;
          throw Object.assign(new Error(`chmod ${code}`), { code });
        }
        return origChmod(file, mode);
      });
      try {
        writeFileAtomic(target, `ok-${code}`, { mode: 0o600 });
        assert.equal(sawTargetChmod, true, `chmodSync(target) must be called (${code})`);
        assert.equal(fs.readFileSync(target, 'utf8'), `ok-${code}`);
      } finally {
        chmodMock.mock.restore();
      }
    }
    const unexpectedChmod = t.mock.method(fs, 'chmodSync', (file, mode) => {
      if (file === target) throw new Error('simulated chmod failure');
      return origChmod(file, mode);
    });
    try {
      assert.throws(() => writeFileAtomic(target, 'unexpected', { mode: 0o600 }), /simulated chmod failure/);
    } finally {
      unexpectedChmod.mock.restore();
    }
  });

  it('readFileTailSync seeks to tail, avoids split UTF-8 corruption, and closes FD on error', t => {
    const missing = path.join(root, 'does-not-exist.log');
    assert.equal(readFileTailSync(missing, 128), '');

    const empty = path.join(root, 'empty.log');
    fs.writeFileSync(empty, '');
    assert.equal(readFileTailSync(empty, 128), '');

    const log = path.join(root, 'tail.log');
    const content = 'A'.repeat(500) + 'TAIL-END-12345';
    fs.writeFileSync(log, content);
    assert.equal(readFileTailSync(log, 1000), content);
    assert.equal(readFileTailSync(log, 14), 'TAIL-END-12345');
    assert.equal(readFileTailSync(log, 0), '');

    // Multi-byte UTF-8: each Chinese char is 3 bytes. Reading 4 bytes slices into the middle of the prior char.
    const utf8Log = path.join(root, 'utf8.log');
    fs.writeFileSync(utf8Log, '测试日志完成', 'utf8');
    const tail = readFileTailSync(utf8Log, 4);
    assert.equal(tail, '成', 'leading continuation bytes must be skipped cleanly');
    assert.ok(!tail.includes('\uFFFD'));

    // Verify FD is closed if readSync fails.
    const origClose = fs.closeSync;
    let closedFd = null;
    const failRead = t.mock.method(fs, 'readSync', () => { throw new Error('read failure'); });
    const trackClose = t.mock.method(fs, 'closeSync', fd => {
      closedFd = fd;
      return origClose(fd);
    });
    try {
      assert.equal(readFileTailSync(log, 14), '');
      assert.equal(typeof closedFd, 'number');
    } finally {
      failRead.mock.restore();
      trackClose.mock.restore();
    }
  });

  it('rotateLog rotates only when size exceeds maxBytes', () => {
    const log = path.join(root, 'backend.log');
    assert.equal(rotateLog(log, 10), false);
    fs.writeFileSync(log, '0123456789');
    assert.equal(rotateLog(log, 10), false);
    assert.equal(fs.existsSync(`${log}.1`), false);

    fs.writeFileSync(log, '0123456789X');
    assert.equal(rotateLog(log, 10), true);
    assert.equal(fs.existsSync(log), false);
    assert.equal(fs.readFileSync(`${log}.1`, 'utf8'), '0123456789X');
  });

  it('unlockDirectoriesRecursive and forceRemovePath remove nested read-only trees without following symlinks', { skip: process.platform === 'win32' }, async () => {
    const outside = path.join(root, 'outside-protected');
    fs.mkdirSync(outside, { mode: 0o555 });

    const tree = path.join(root, 'readonly-tree');
    const nested = path.join(tree, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'file.txt'), 'hello', { mode: 0o444 });
    fs.symlinkSync(outside, path.join(tree, 'link-out'));
    fs.symlinkSync(path.join(root, 'missing-target'), path.join(tree, 'broken-link'));
    fs.chmodSync(nested, 0o555);
    fs.chmodSync(path.join(tree, 'a'), 0o555);
    fs.chmodSync(tree, 0o555);

    const removed = await forceRemovePath(tree);
    assert.equal(removed, true);
    assert.equal(fs.existsSync(tree), false);
    assert.equal(fs.statSync(outside).mode & 0o777, 0o555, 'symlink target outside tree must not be modified');
    assert.equal(await forceRemovePath(tree), false);

    // Broken symlink itself can be removed directly.
    const broken = path.join(root, 'dangling-symlink');
    fs.symlinkSync(path.join(root, 'does-not-exist'), broken);
    assert.equal(await forceRemovePath(broken), true);
    assert.throws(() => fs.lstatSync(broken), /ENOENT/);
  });

  it('redactProxyUrl masks credentials safely across URLs and stderr without corrupting emails/paths', () => {
    assert.equal(redactProxyUrl(''), '');
    assert.equal(redactProxyUrl(null), '');
    assert.equal(redactProxyUrl('http://alice:s3cr3t@127.0.0.1:7890'), 'http://***@127.0.0.1:7890');
    assert.equal(redactProxyUrl('socks5://user:p@ss:word@proxy.local:1080'), 'socks5://***@proxy.local:1080');
    assert.equal(redactProxyUrl('socks5h://tokenOnly@[::1]:1080'), 'socks5h://***@[::1]:1080');
    assert.equal(
      redactProxyUrl('http://127.0.0.1:7890,https://u:p@host.docker.internal:8080'),
      'http://127.0.0.1:7890,https://***@host.docker.internal:8080'
    );
    assert.equal(
      redactProxyUrl('curl: (5) Could not resolve proxy: http://bob:mySecret@proxy.local:7890 for https://github.com/org/repo'),
      'curl: (5) Could not resolve proxy: http://***@proxy.local:7890 for https://github.com/org/repo'
    );
    assert.equal(
      redactProxyUrl('https://example.com/path?email=user@domain.com#frag@x'),
      'https://example.com/path?email=user@domain.com#frag@x'
    );
    assert.equal(
      redactProxyUrl('https://github.com/repo contact bob@example.com'),
      'https://github.com/repo contact bob@example.com'
    );
  });

  it('withSetupLock writes 4-line format, serializes callers, and handles dead PID, PID reuse, legacy locks, TOCTOU, ENOENT, heartbeat, and ownership', async t => {
    const lockDir = path.join(root, 'locks');
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, '.setup.lock');

    // 1. 4-line format & mutual exclusion
    const order = [];
    let observedLines = null;
    const p1 = withSetupLock(lockPath, async () => {
      observedLines = fs.readFileSync(lockPath, 'utf8').trimEnd().split('\n');
      order.push('1-start');
      await sleep(40);
      order.push('1-end');
      return 'first';
    }, { pollMs: 15, timeoutMs: 2000 });
    await sleep(10);
    const p2 = withSetupLock(lockPath, async () => {
      order.push('2-start');
      order.push('2-end');
      return 'second';
    }, { pollMs: 15, timeoutMs: 2000 });
    assert.deepEqual(await Promise.all([p1, p2]), ['first', 'second']);
    assert.deepEqual(order, ['1-start', '1-end', '2-start', '2-end']);
    assert.equal(observedLines.length, 4);
    assert.equal(Number(observedLines[0]), process.pid);
    assert.match(observedLines[1], /^\d+$/);
    assert.match(observedLines[2], /^[a-f0-9]{32}$/);
    assert.ok(observedLines[3].length > 0);
    assert.equal(fs.existsSync(lockPath), false);

    // 2. Dead PID lock reclaimed immediately (even with timeoutMs: 0)
    fs.writeFileSync(lockPath, `9999999\n${Date.now()}\ndead-token\nold-boot:1\n`);
    assert.equal(await withSetupLock(lockPath, async () => 'reclaimed-dead', { timeoutMs: 0 }), 'reclaimed-dead');
    assert.equal(fs.existsSync(lockPath), false);

    // 3. PID reuse: ownerPid is live (process.pid) but recorded start time differs
    fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\nreused-token\ndifferent-boot:1\n`);
    assert.equal(await withSetupLock(lockPath, async () => 'reclaimed-reused', { timeoutMs: 0 }), 'reclaimed-reused');
    assert.equal(fs.existsSync(lockPath), false);

    // 4. Inspection unavailable (processStarted -> null) fails safe and does NOT reclaim live PID
    fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\nunknown-start\nsome-boot:1\n`);
    await assert.rejects(
      withSetupLock(lockPath, async () => 'nope', { timeoutMs: 40, pollMs: 15, processStarted: () => null }),
      /Timed out waiting/
    );
    fs.rmSync(lockPath, { force: true });

    // 5. Legacy 2-line and 3-line lock files for live PID are respected as held
    for (const legacyContent of [
      `${process.pid}\n${Date.now()}\n`,
      `${process.pid}\n${Date.now()}\nlegacy-token\n`
    ]) {
      fs.writeFileSync(lockPath, legacyContent);
      let entered = false;
      const waiting = withSetupLock(lockPath, async () => { entered = true; return 'ok'; }, { pollMs: 15, timeoutMs: 1000 });
      await sleep(50);
      assert.equal(entered, false, 'live legacy lock must not be reclaimed');
      fs.rmSync(lockPath, { force: true });
      assert.equal(await waiting, 'ok');
    }

    // 6. Corrupt / 0-byte lock file: fresh is respected, stale (> staleMs) is reclaimed
    fs.writeFileSync(lockPath, '');
    await assert.rejects(
      withSetupLock(lockPath, async () => 'nope', { timeoutMs: 30, pollMs: 15, staleMs: 30000 }),
      /Timed out waiting/
    );
    const oldTime = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldTime, oldTime);
    assert.equal(await withSetupLock(lockPath, async () => 'reclaimed-empty', { timeoutMs: 0, staleMs: 1000 }), 'reclaimed-empty');

    // 7. Content-checked stale unlink (TOCTOU): if another live host replaces the stale lock
    // between initial read and unlink recheck, the new live lock must NOT be unlinked.
    const staleRaw = `9999999\n${Date.now()}\nstale-tok\n`;
    const newLiveRaw = `${process.pid}\n${Date.now()}\nlive-tok\n`;
    fs.writeFileSync(lockPath, staleRaw);
    const origReadFile = fs.readFileSync;
    let swapped = false;
    const swapMock = t.mock.method(fs, 'readFileSync', (file, enc) => {
      const val = origReadFile(file, enc);
      if (file === lockPath && !swapped && val === staleRaw) {
        swapped = true;
        // Simulate another contender replacing the stale lock right after our first read.
        fs.writeFileSync(lockPath, newLiveRaw);
      }
      return val;
    });
    try {
      await assert.rejects(
        withSetupLock(lockPath, async () => 'stole', { timeoutMs: 40, pollMs: 15 }),
        /Timed out waiting/
      );
    } finally {
      swapMock.mock.restore();
    }
    assert.equal(fs.readFileSync(lockPath, 'utf8'), newLiveRaw, 'TOCTOU guard must preserve the new holder lock');
    fs.rmSync(lockPath, { force: true });

    // 8. Immediate retry on ENOENT without waiting out pollMs
    const origOpen = fs.openSync;
    let firstOpen = true;
    const enoentMock = t.mock.method(fs, 'openSync', (file, flags, mode) => {
      if (file === lockPath && flags === 'wx' && firstOpen) {
        firstOpen = false;
        throw Object.assign(new Error('exists'), { code: 'EEXIST' });
      }
      return origOpen(file, flags, mode);
    });
    // Warm the current-process start fingerprint first. On Windows that lookup
    // shells out to PowerShell and can exceed a tight wall-clock budget even
    // when the ENOENT retry itself never sleeps pollMs.
    processStarted(process.pid);
    const startedAt = Date.now();
    try {
      assert.equal(await withSetupLock(lockPath, async () => 'fast', { pollMs: 500, timeoutMs: 1000 }), 'fast');
    } finally {
      enoentMock.mock.restore();
    }
    assert.ok(Date.now() - startedAt < 500, 'ENOENT after EEXIST must retry immediately without sleeping pollMs');

    // 9. Heartbeat refreshes mtime & owner-verified release does not unlink replaced lock
    let mtimeBefore = 0;
    let mtimeAfter = 0;
    await withSetupLock(lockPath, async () => {
      const past = new Date(Date.now() - 10000);
      fs.utimesSync(lockPath, past, past);
      mtimeBefore = fs.statSync(lockPath).mtimeMs;
      await sleep(70);
      mtimeAfter = fs.statSync(lockPath).mtimeMs;
      // Externally replace lock with another owner's token before returning.
      fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\nother-owner-token\n`);
    }, { heartbeatMs: 25, timeoutMs: 1000 });
    assert.ok(mtimeAfter > mtimeBefore, 'heartbeat must update lock mtime');
    assert.match(fs.readFileSync(lockPath, 'utf8'), /other-owner-token/, 'release must not delete another owner lock');
    fs.rmSync(lockPath, { force: true });

    // 10. FD closed and partial file removed if writeFileSync throws during open('wx')
    const origWrite = fs.writeFileSync;
    const origClose = fs.closeSync;
    let closedFd = null;
    const failWrite = t.mock.method(fs, 'writeFileSync', (target, ...args) => {
      if (typeof target === 'number') throw new Error('ENOSPC');
      return origWrite(target, ...args);
    });
    const trackClose = t.mock.method(fs, 'closeSync', fd => {
      closedFd = fd;
      return origClose(fd);
    });
    try {
      await assert.rejects(withSetupLock(lockPath, async () => 'never'), /ENOSPC/);
      assert.equal(typeof closedFd, 'number');
      assert.equal(fs.existsSync(lockPath), false, 'failed open(wx)+write must not leave 0-byte lock file');
    } finally {
      failWrite.mock.restore();
      trackClose.mock.restore();
    }
  });
});

describe('lib/shared/proc-inspect.mjs', () => {
  let root;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-shared-proc-'));
  });
  afterEach(() => {
    setProcRoot();
  });
  after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('sameExecutable and replacedExecutable respect the explicit platform argument and symlinks', () => {
    assert.equal(sameExecutable('C:\\Apps\\AISTUDIO2API.EXE', 'c:\\apps\\aistudio2api.exe', 'win32'), true);
    assert.equal(sameExecutable('C:/Apps/aistudio2api.exe', 'C:\\apps\\aistudio2api.exe', 'win32'), true);
    assert.equal(sameExecutable('/tmp/App/Bin', '/tmp/app/bin', 'linux'), false);
    assert.equal(sameExecutable('/tmp/App/Bin', '/tmp/app/bin', 'darwin'), false);
    assert.equal(sameExecutable('/tmp/app/bin (deleted)', '/tmp/app/bin', 'linux'), true);
    assert.equal(sameExecutable('bin', '/tmp/app/bin', 'linux'), false);

    assert.equal(replacedExecutable('C:\\Apps\\.AISTUDIO2API.EXE.old', 'c:\\apps\\aistudio2api.exe', 'win32'), true);
    assert.equal(replacedExecutable('/tmp/app/.bin.old (deleted)', '/tmp/app/bin', 'linux'), true);
    assert.equal(replacedExecutable('/tmp/app/other.old', '/tmp/app/bin', 'linux'), false);

    if (process.platform !== 'win32') {
      const realDir = path.join(root, 'real-dir');
      const linkDir = path.join(root, 'link-dir');
      fs.mkdirSync(realDir);
      const realBin = path.join(realDir, 'tool');
      fs.writeFileSync(realBin, 'bin');
      fs.symlinkSync(realDir, linkDir);
      assert.equal(sameExecutable(path.join(linkDir, 'tool'), realBin, 'linux'), true);
    }
  });

  it('launchedFrom supports Windows case-insensitivity and symlink realpathSync fallback', () => {
    assert.equal(launchedFrom('"C:\\Program Files\\Studio\\AISTUDIO2API.EXE" -auth=x', 'c:\\program files\\studio\\aistudio2api.exe', 'win32'), true);
    assert.equal(launchedFrom('C:\\Apps\\AISTUDIO2API.EXE', 'c:\\apps\\aistudio2api.exe', 'win32'), true);
    assert.equal(launchedFrom('C:\\Apps\\aistudio2api.exe2 -auth=x', 'C:\\Apps\\aistudio2api.exe', 'win32'), false);
    assert.equal(launchedFrom('/tmp/App/bin -arg', '/tmp/app/bin', 'linux'), false);

    if (process.platform !== 'win32') {
      const realDir = path.join(root, 'launch-real');
      const linkDir = path.join(root, 'launch-link');
      fs.mkdirSync(realDir);
      const realBin = path.join(realDir, 'aistudio2api');
      fs.writeFileSync(realBin, 'bin');
      fs.symlinkSync(realDir, linkDir);
      const linkBin = path.join(linkDir, 'aistudio2api');

      assert.equal(launchedFrom(`${realBin} -open-ui=false`, linkBin, 'darwin'), true);
      assert.equal(launchedFrom(`${linkBin} -open-ui=false`, realBin, 'darwin'), true);
      assert.equal(launchedFrom(`"${linkBin}" -open-ui=false`, realBin, 'darwin'), true);
    }
  });

  it('processStarted validates Linux stat field 19, caches boot_id, and preserves Windows PowerShell contract', t => {
    assert.equal(processStarted(9999999), null);

    // Windows contract
    const winCalls = [];
    const winRun = (...args) => { winCalls.push(args); return '2026-12-25T00:00:00.0000000Z\r\n'; };
    assert.equal(processStarted(process.pid, 'win32', winRun), '2026-12-25T00:00:00.0000000Z');
    assert.equal(winCalls.length, 1);
    assert.match(winCalls[0][1].at(-1), /if \(-not \$p -or -not \$p\.CreationDate\) \{ return \}/);
    assert.equal(winCalls[0][2].env.TARGET_PID, String(process.pid));
    assert.equal(winCalls[0][2].timeout, 20000);
    assert.deepEqual(winCalls[0][2].stdio, ['ignore', 'pipe', 'pipe']);

    // Linux stat validation + boot_id caching
    if (process.platform === 'linux') {
      const first = processStarted(process.pid, 'linux');
      assert.match(first, /^[^:]+:\d+$/);

      const origRead = fs.readFileSync;
      let bootIdReads = 0;
      const cacheCheck = t.mock.method(fs, 'readFileSync', (file, enc) => {
        if (String(file) === '/proc/sys/kernel/random/boot_id') bootIdReads++;
        return origRead(file, enc);
      });
      try {
        assert.equal(processStarted(process.pid, 'linux'), first);
        assert.equal(bootIdReads, 0, 'boot_id must be cached after first read');
      } finally {
        cacheCheck.mock.restore();
      }

      for (const badStat of [
        '123 malformed no paren 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 999',
        '123 (cmd) S 1 2 3',
        '123 (cmd) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 notanumber 0 0\n'
      ]) {
        const mock = t.mock.method(fs, 'readFileSync', (file, enc) => {
          if (String(file) === `/proc/${process.pid}/stat`) return badStat;
          return origRead(file, enc);
        });
        try {
          assert.equal(processStarted(process.pid, 'linux'), null, `malformed stat must return null: ${badStat}`);
        } finally {
          mock.mock.restore();
        }
      }
    }
  });

  it('processStartedAsync queries Windows start time without blocking the event loop', async () => {
    assert.equal(await processStartedAsync(9999999, 'win32'), null);

    let unrefCalled = false;
    const winCalls = [];
    const winRun = (cmd, args, opts, cb) => {
      winCalls.push([cmd, args, opts]);
      queueMicrotask(() => cb(null, '2026-12-25T00:00:00.0000000Z\r\n'));
      return {
        unref() { unrefCalled = true; },
        on() {}
      };
    };
    assert.equal(await processStartedAsync(process.pid, 'win32', winRun), '2026-12-25T00:00:00.0000000Z');
    assert.equal(winCalls.length, 1);
    assert.equal(winCalls[0][0], 'powershell');
    assert.match(winCalls[0][1].at(-1), /if \(-not \$p -or -not \$p\.CreationDate\) \{ return \}/);
    assert.equal(winCalls[0][2].env.TARGET_PID, String(process.pid));
    assert.equal(winCalls[0][2].timeout, 20000);
    assert.deepEqual(winCalls[0][2].stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(unrefCalled, true, 'async Windows lookup must unref the PowerShell child');

    let timerFired = false;
    const delayedRun = (_cmd, _args, _opts, cb) => {
      setTimeout(() => cb(null, 'started-later\n'), 180);
      return { unref() {}, on() {} };
    };
    const timer = setTimeout(() => { timerFired = true; }, 40);
    const pending = processStartedAsync(process.pid, 'win32', delayedRun);
    await sleep(80);
    assert.equal(timerFired, true, 'async Windows start lookup must not block timers');
    assert.equal(await pending, 'started-later');
    clearTimeout(timer);

    const errRun = (_cmd, _args, _opts, cb) => {
      queueMicrotask(() => cb(new Error('powershell failed')));
      return { unref() {}, on() {} };
    };
    assert.equal(await processStartedAsync(process.pid, 'win32', errRun), null);

    if (process.platform === 'win32') {
      assert.equal(await processStartedAsync(process.pid), processStarted(process.pid));
    }
  });

  it('verifyProcessIdentity supports positional, options, and syncBuiltinESMExports live bindings', t => {
    assert.equal(verifyProcessIdentity(process.pid, process.execPath), true);
    assert.equal(verifyProcessIdentity(process.pid, path.join(root, 'wrong-bin')), false);

    // Options object form with custom macOS runner
    const bin = '/opt/studio/aistudio2api';
    const old = '/opt/studio/.aistudio2api.old';
    assert.equal(
      verifyProcessIdentity(42, bin, {
        platform: 'darwin',
        run: (_cmd, args) => args.at(-1) === 'comm=' ? `${old} (deleted)` : `${bin} -open-ui=false`
      }),
      true
    );
    assert.equal(
      verifyProcessIdentity(42, bin, {
        platform: 'darwin',
        run: (_cmd, args) => args.at(-1) === 'comm=' ? '/unrelated/aistudio2api' : `${bin} -open-ui=false`
      }),
      false
    );

    // Windows case-insensitive executable match
    assert.equal(
      verifyProcessIdentity(42, 'c:\\studio\\aistudio2api.exe', {
        platform: 'win32',
        run: () => 'C:\\Studio\\AISTUDIO2API.EXE\r\n'
      }),
      true
    );

    // Live binding through syncBuiltinESMExports()
    const seen = [];
    const execMock = t.mock.method(childProcess, 'execFileSync', (cmd, args) => {
      seen.push([cmd, args]);
      return '/opt/studio/aistudio2api\n';
    });
    syncBuiltinESMExports();
    try {
      assert.equal(verifyProcessIdentity(process.pid, bin, 'darwin'), true);
      assert.equal(seen.length, 1);
      assert.equal(seen[0][0], 'ps');
    } finally {
      execMock.mock.restore();
      syncBuiltinESMExports();
    }
  });

  it('findProcessPids matches Linux /proc exe, realpath, cmdline, and fixes Windows dataDir on errors', () => {
    // Windows error path: distinguishes <dataDir>/package/aistudio2api.exe vs <dataDir>/aistudio2api.exe
    const rootData = 'C:\\Users\\test\\studio-data';
    for (const [binPath, expectedDir] of [
      ['C:\\Users\\test\\studio-data\\package\\aistudio2api.exe', rootData],
      ['C:\\Users\\test\\studio-data\\aistudio2api.exe', rootData],
      ['C:\\Users\\test\\web-data\\bin\\gemini-web2api-go.exe', 'C:\\Users\\test\\web-data']
    ]) {
      const cause = Object.assign(new Error('CIM failed'), { code: 'ETIMEDOUT' });
      assert.throws(() => findProcessPids(binPath, 'win32', () => { throw cause; }), err => {
        assert.equal(err.cause, cause);
        assert.equal(err.dataDir, expectedDir);
        assert.ok(err.message.includes(expectedDir));
        return true;
      });
      let callbackDir = null;
      assert.throws(
        () => findProcessPids(binPath, 'win32', () => { throw cause; }, {
          onWinError(err, dataDir) {
            callbackDir = dataDir;
            return new Error(`custom:${dataDir}`, { cause: err });
          }
        }),
        err => err.message === `custom:${expectedDir}` && err.cause === cause
      );
      assert.equal(callbackDir, expectedDir);
    }

    // Linux fake /proc tree: exe match, deleted exe, symlinked bin via cmdline, and zombie exclusion
    if (process.platform !== 'win32') {
      const realDir = path.join(root, 'proc-bin-real');
      const linkDir = path.join(root, 'proc-bin-link');
      fs.mkdirSync(realDir);
      const realBin = path.join(realDir, 'aistudio2api');
      const oldBin = path.join(realDir, '.aistudio2api.old');
      fs.writeFileSync(realBin, 'bin');
      fs.writeFileSync(oldBin, 'old');
      fs.symlinkSync(realDir, linkDir);
      const linkBin = path.join(linkDir, 'aistudio2api');

      const fakeProc = path.join(root, 'fake-proc');
      const makeEntry = (pid, { exe, cmdline, state = 'S' }) => {
        const dir = path.join(fakeProc, String(pid));
        fs.mkdirSync(dir, { recursive: true });
        if (exe) fs.symlinkSync(exe, path.join(dir, 'exe'));
        if (cmdline !== undefined) fs.writeFileSync(path.join(dir, 'cmdline'), cmdline);
        fs.writeFileSync(path.join(dir, 'stat'), `${pid} (aistudio2api) ${state} 1 ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0\n`);
      };

      makeEntry(101, { exe: realBin, cmdline: `./aistudio2api\0` }); // matched via /proc/<pid>/exe
      makeEntry(102, { exe: oldBin, cmdline: `${realBin}\0` }); // matched via .old exe
      makeEntry(103, { cmdline: `${realBin}\0-auth=x\0` }); // no exe, matched via cmdline + realpath
      makeEntry(104, { exe: realBin, state: 'Z' }); // zombie excluded via options.procRoot stat
      makeEntry(106, { exe: realBin, state: 'X' }); // dead/tearing-down excluded via options.procRoot stat
      makeEntry(105, { exe: '/usr/bin/node', cmdline: '/usr/bin/node\0index.mjs\0' }); // unrelated

      // Do NOT call setProcRoot(fakeProc): options.procRoot must check zombie state directly against fakeProc.
      setProcRoot();
      const found = findProcessPids(linkBin, 'linux', execFileSync, { procRoot: fakeProc }).sort((a, b) => a - b);
      assert.deepEqual(found, [101, 102, 103]);
    }
  });

  it('findListenerPids validates ports and falls back from lsof to ss on Linux', () => {
    assert.throws(() => findListenerPids(0, 'linux', () => ''), /Invalid listener port/);
    assert.throws(() => findListenerPids(70000, 'linux', () => ''), /Invalid listener port/);
    assert.throws(() => findListenerPids('2048;bad', 'win32', () => ''), /Invalid listener port/);

    const calls = [];
    const pids = findListenerPids(2048, 'linux', (cmd, args) => {
      calls.push(cmd);
      if (cmd === 'lsof') throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      assert.equal(cmd, 'ss');
      assert.ok(args.includes('sport = :2048'));
      return 'LISTEN 0 128 127.0.0.1:2048 0.0.0.0:* users:(("aistudio2api",pid=412,fd=7),("aistudio2api",pid=412,fd=8))\n';
    });
    assert.deepEqual(calls, ['lsof', 'ss']);
    assert.deepEqual(pids, [412]);
  });

  it('terminateVerifiedPids escalates SIGTERM to SIGKILL and re-verifies identity before each signal', async () => {
    const alive = new Set([10, 20, 30, 40]);
    const signals = [];
    let pid30Reused = false;

    const result = await terminateVerifiedPids(
      [10, 10, 20, 30, 40, 999],
      pid => {
        if (pid === 40) return null; // uninspectable -> must NOT kill
        if (pid === 30) return !pid30Reused;
        return pid === 10 || pid === 20;
      },
      {
        termWaitMs: 30,
        killWaitMs: 30,
        pollMs: 10,
        killPollMs: 10,
        isAlive: pid => alive.has(pid),
        killFn: (pid, sig) => {
          signals.push([pid, sig]);
          if (pid === 10 && sig === 'SIGTERM') alive.delete(10);
          if (pid === 20 && sig === 'SIGKILL') alive.delete(20);
          if (pid === 30 && sig === 'SIGTERM') pid30Reused = true; // simulate PID reuse before SIGKILL
        }
      }
    );

    assert.deepEqual(signals, [
      [10, 'SIGTERM'],
      [20, 'SIGTERM'],
      [30, 'SIGTERM'],
      [20, 'SIGKILL']
    ], 'PID 30 must not receive SIGKILL after identity verification flips to false; PID 40 (null) must never be signaled');
    assert.deepEqual(result.attempted, [10, 20, 30]);
    assert.deepEqual(result.remaining, [30]);
  });
});

describe('lib/shared/cookies.mjs', () => {
  it('normalizeCookiePasteText handles balanced quotes and cookie: prefix without corrupting quoted values', () => {
    assert.equal(normalizeCookiePasteText('SID=1; FOO="bar"'), 'SID=1; FOO="bar"');
    assert.equal(normalizeCookiePasteText('FOO="bar"'), 'FOO="bar"');
    assert.equal(normalizeCookiePasteText('"SID=1; FOO=bar"'), 'SID=1; FOO=bar');
    assert.equal(normalizeCookiePasteText("'SID=1; FOO=bar'"), 'SID=1; FOO=bar');
    assert.equal(normalizeCookiePasteText('cookie: "SID=1; FOO=bar"'), 'SID=1; FOO=bar');
    assert.equal(normalizeCookiePasteText('"cookie: SID=1; FOO=bar"'), 'SID=1; FOO=bar');
    assert.equal(normalizeCookiePasteText('Cookie: SID=1; FOO="bar"'), 'SID=1; FOO="bar"');
    assert.equal(normalizeCookiePasteText('cookie: "SID=1; FOO="bar""'), 'SID=1; FOO="bar"');
    assert.equal(normalizeCookiePasteText('cookie:   '), '');
    assert.equal(normalizeCookiePasteText(null), '');
  });

  it('parseCookiePairs fixes trailing quote, tab-in-header fallback, and inner JSON cookie: prefix bugs', () => {
    // Bug 1: unmatched trailing quote on valid cookie value & quoted cookie: header
    assert.deepEqual(parseCookiePairs('SID=1; FOO="bar"'), [['SID', '1'], ['FOO', '"bar"']]);
    assert.deepEqual(parseCookiePairs('cookie: "SID=1; HSID=2"'), [['SID', '1'], ['HSID', '2']]);

    // Bug 2: Cookie header containing a tab must fall back from table parser to header parser
    assert.deepEqual(parseCookiePairsFromTable('SID=1;\tHSID=2; SSID=3'), []);
    assert.deepEqual(parseCookiePairs('SID=1;\tHSID=2; SSID=3'), [['SID', '1'], ['HSID', '2'], ['SSID', '3']]);
    assert.deepEqual(parseCookiePairs('SID=1; HSID=2\t'), [['SID', '1'], ['HSID', '2']]);

    // Bug 3: JSON envelope with inner `cookie: ` prefix strips prefix and preserves first cookie
    assert.deepEqual(
      parseCookiePairs(JSON.stringify({ cookie: 'cookie: SID=1; HSID=2', authuser: 4 })),
      [['SID', '1'], ['HSID', '2']]
    );

    // DevTools table domain filtering
    const table = [
      'SID\tv1\t.google.com\t/\tSession',
      'OSID\tv2\tgemini.google.com\t/\tSession',
      'BAD\tv3\t.youtube.com\t/\tSession',
      'EVIL\tv4\tevilgoogle.com\t/\tSession'
    ].join('\n');
    assert.deepEqual(parseCookiePairs(table), [['SID', 'v1'], ['OSID', 'v2']]);

    // Cookie-Editor JSON array and flat map (omitting authuser)
    assert.deepEqual(
      parseCookiePairs(JSON.stringify([
        { name: 'SID', value: 'v1', domain: '.google.com' },
        { name: 'OTHER', value: 'x', domain: '.example.com' }
      ])),
      [['SID', 'v1']]
    );
    assert.deepEqual(
      parseCookiePairs(JSON.stringify({ SID: 'v1', HSID: 'v2', authuser: '3' })),
      [['SID', 'v1'], ['HSID', 'v2']]
    );
    assert.deepEqual(parseCookiePairsFromHeader('SID=a=b=c; EMPTY=; HSID=d'), [['SID', 'a=b=c'], ['HSID', 'd']]);
  });

  it('parseCookieJsonEnvelope extracts cookie and authuser with a single JSON.parse', t => {
    const origParse = JSON.parse;
    let parseCount = 0;
    const parseMock = t.mock.method(JSON, 'parse', (...args) => {
      parseCount++;
      return origParse(...args);
    });
    try {
      const raw = `cookie: "${JSON.stringify({ cookie: 'cookie: SID=1; HSID=2', authuser: 4 })}"`;
      const env = parseCookieJsonEnvelope(raw);
      assert.equal(parseCount, 1, 'must parse JSON at most once');
      assert.equal(env.isJson, true);
      assert.equal(env.jsonError, null);
      assert.equal(env.cookie, 'SID=1; HSID=2');
      assert.equal(env.authuser, 4);
      // Passing the envelope directly to parseCookiePairs must not re-parse JSON.
      assert.deepEqual(parseCookiePairs(env), [['SID', '1'], ['HSID', '2']]);
      assert.equal(parseCount, 1);
    } finally {
      parseMock.mock.restore();
    }

    const storage = parseCookieJsonEnvelope(JSON.stringify({
      cookies: [{ name: 'SID', value: '1', domain: '.google.com' }],
      authuser: 2
    }));
    assert.equal(storage.authuser, 2);
    assert.deepEqual(parseCookiePairs(storage), [['SID', '1']]);

    const broken = parseCookieJsonEnvelope('{broken');
    assert.equal(broken.isJson, false);
    assert.ok(broken.jsonError instanceof SyntaxError);
    assert.equal(broken.authuser, undefined);

    const plain = parseCookieJsonEnvelope('SID=1; HSID=2');
    assert.equal(plain.isJson, false);
    assert.equal(plain.jsonError, null);
    assert.equal(plain.cookie, 'SID=1; HSID=2');
    assert.equal(plain.authuser, undefined);
  });

  it('validateProxyUrlCore rejects empty hostnames such as socks5:// while accepting valid proxies', () => {
    assert.equal(validateProxyUrlCore(undefined), '');
    assert.equal(validateProxyUrlCore(null), '');
    assert.equal(validateProxyUrlCore(''), '');
    assert.equal(validateProxyUrlCore('   '), '');
    assert.equal(validateProxyUrlCore('  http://127.0.0.1:7890  '), 'http://127.0.0.1:7890');
    assert.equal(validateProxyUrlCore('https://user:pass@proxy.local:8443'), 'https://user:pass@proxy.local:8443');
    assert.equal(validateProxyUrlCore('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
    assert.equal(validateProxyUrlCore('socks5h://[::1]:1080'), 'socks5h://[::1]:1080');

    for (const emptyHost of ['socks5://', 'socks5h://', 'socks5:///path', 'socks5://user:pass@', 'socks5://:1080']) {
      assert.throws(() => validateProxyUrlCore(emptyHost), /Invalid proxy URL/, `must reject ${emptyHost}`);
    }
    assert.throws(() => validateProxyUrlCore(123), /must be a string/);
    assert.throws(() => validateProxyUrlCore('http://127.0.0.1:7890\nfoo'), /newlines/);
    assert.throws(() => validateProxyUrlCore('http://127.0.0.1:7890\0'), /Invalid proxy URL/);
    assert.throws(() => validateProxyUrlCore('ftp://127.0.0.1:21'), /protocol/);
    assert.throws(() => validateProxyUrlCore('127.0.0.1:7890'), /Invalid proxy URL/);
    assert.throws(
      () => validateProxyUrlCore('socks5://', { messages: { invalidUrl: () => 'custom invalid' } }),
      /custom invalid/
    );
  });
});
