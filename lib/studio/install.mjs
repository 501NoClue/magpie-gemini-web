import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveStudioRelease } from '../studio-upstream.mjs';
import { redactProxyUrl } from '../shared/fs-utils.mjs';
import {
  studioDataDir,
  computeFileHash,
  studioCommand,
  portAnswers,
  writeFileAtomic,
  removePackage,
  removeOtherArchives
} from './fs-util.mjs';
import {
  readStudioConfig,
  writeStudioConfig,
  ensureStudioConfig,
  validateConfig,
  validateStudioBinary,
  validateProxy,
  validateAccountOrder,
  validateModelAccounts,
  downloadProxy,
  readStudioEnv,
  newConfigPort,
  studioConnection,
  localStudio,
  studioAutoUpdates,
  writablePackage
} from './config.mjs';
import {
  LAUNCH_RECORD,
  studioProcessPids,
  hasStudioAuthArg,
  assertStudioExited,
  withLock
} from './process.mjs';
import {
  clearAdminSessions,
  checkStudioHealth,
  portTaken,
  notResponding
} from './admin.mjs';

// execFileAsync is execFile awaited: unpacking a download this way leaves the plugin host free to answer
// meanwhile, a sign-in's progress page among others.
const execFileAsync = promisify(execFile);

const EXTRACT_OPTS = { encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 };

// setupSteps is where a start of the service stands, by data dir, while one is in flight:
// { step: 'download', received, total } (bytes; total 0 while unknown), { step: 'install' } or
// { step: 'start' }. A sign-in's progress page reads it (setupStep).
const setupSteps = new Map();

let onStudioAssetInstalled = null;

export function setStudioAssetHook(fn) {
  onStudioAssetInstalled = typeof fn === 'function' ? fn : null;
}

export function setSetupStep(dataDir, step) {
  setupSteps.set(dataDir, step);
}

export function clearSetupStep(dataDir) {
  setupSteps.delete(dataDir);
}

// setupStep is where the start of the service in dataDir stands, null when none is in flight or
// it hasn't got to a step yet (as while it waits for another's lock).
export function setupStep(dataDir) {
  return setupSteps.get(dataDir) ?? null;
}

// downloadProgress is a download's step as curl writes it: the bytes in file so far, of the
// Content-Length the last response in headersFile gave (the archive's, after GitHub's redirects),
// 0 while that isn't known.
export function downloadProgress(file, headersFile) {
  let received = 0;
  let total = 0;
  try { received = fs.statSync(file).size; } catch {}
  try {
    const lengths = [...fs.readFileSync(headersFile, 'latin1').matchAll(/^content-length:\s*(\d+)/gim)];
    if (lengths.length) total = Number(lengths.at(-1)[1]);
  } catch {}
  return { step: 'download', received, total: total >= received ? total : 0 };
}

function copyFileAtomic(src, dest, mode = 0o600) {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let renamed = false;
  try {
    fs.copyFileSync(src, tmp);
    try { fs.chmodSync(tmp, mode); } catch {}
    fs.renameSync(tmp, dest);
    renamed = true;
    fs.chmodSync(dest, mode);
  } finally {
    if (!renamed) {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }
}

async function extractOfficialArchive(archivePath, extractDir, platform) {
  if (platform === 'win32') {
    await execFileAsync('powershell', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$ErrorActionPreference = 'Stop';
      Add-Type -AssemblyName System.IO.Compression.FileSystem;
      $zip = [System.IO.Compression.ZipFile]::OpenRead($env:ARCHIVE_PATH);
      try {
        foreach ($entry in $zip.Entries) {
          $name = $entry.FullName.Replace('\\', '/');
          $kind = ($entry.ExternalAttributes -shr 16) -band 61440;
          if ($name.StartsWith('/') -or $name -match '^[A-Za-z]:' -or ($name.Split('/') -contains '..') -or ($kind -ne 0 -and $kind -ne 32768 -and $kind -ne 16384)) {
            throw 'Dangerous member or special file in archive rejected';
          }
        }
      } finally { $zip.Dispose() }
      [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ARCHIVE_PATH, $env:DEST_PATH)`
    ], {
      env: { ...process.env, ARCHIVE_PATH: archivePath, DEST_PATH: extractDir },
      windowsHide: true,
      timeout: EXTRACT_OPTS.timeout,
      maxBuffer: EXTRACT_OPTS.maxBuffer
    });
    return;
  }

  const [verboseRes, listRes] = await Promise.all([
    execFileAsync('tar', ['-tvf', archivePath], EXTRACT_OPTS),
    execFileAsync('tar', ['-tf', archivePath], EXTRACT_OPTS)
  ]);
  for (const line of verboseRes.stdout.split('\n').filter(Boolean)) {
    const mode = line.split(/\s+/)[0];
    if (!mode.startsWith('-') && !mode.startsWith('d')) {
      throw new Error(`Symlinks or special files in archive rejected: ${line}`);
    }
  }
  for (const entry of listRes.stdout.split('\n').filter(Boolean)) {
    const entryParts = entry.replace(/\\/g, '/').split('/');
    if (entryParts.includes('..') || entry.startsWith('/') || entry.startsWith('\\') || /^[a-zA-Z]:/.test(entry)) {
      throw new Error(`Dangerous member in archive rejected: ${entry}`);
    }
  }
  await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir], EXTRACT_OPTS);
}

// swapPackageAtomically replaces package/ (and Windows root aistudio2api.exe) and
// install-manifest.json with full rollback on any failure. Used by both explicit
// installStudioFiles and automatic replaceStudioPackage.
export async function swapPackageAtomically({
  dataDir,
  platform,
  stagePackageDir,
  manifestBytes,
  binName = platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api',
  afterSwap,
  onRollbackBeforeRestore,
  onRollbackAfterRestore
}) {
  const manifestPath = path.join(dataDir, 'install-manifest.json');
  const oldManifestExists = fs.existsSync(manifestPath);
  const oldManifestBytes = oldManifestExists ? fs.readFileSync(manifestPath) : null;

  const finalPackageDir = path.join(dataDir, 'package');
  const backupPackageDir = path.join(dataDir, `.package.backup.${crypto.randomBytes(4).toString('hex')}`);
  const rootBinary = path.join(dataDir, binName);
  const rootBackup = path.join(backupPackageDir, '.root-executable');
  const oldPackageMode = platform !== 'win32' && fs.existsSync(finalPackageDir)
    ? fs.statSync(finalPackageDir).mode & 0o777 : null;

  let hasBackup = false;
  let createdBackupDir = false;
  let installedNewFinal = false;
  let rootBackedUp = false;
  let installedRoot = false;

  try {
    if (fs.existsSync(finalPackageDir)) {
      // macOS can reject renaming a read-only directory even when its parent
      // is writable. Unlock only for this controlled swap and restore on failure.
      if (oldPackageMode !== null) fs.chmodSync(finalPackageDir, oldPackageMode | 0o700);
      fs.renameSync(finalPackageDir, backupPackageDir);
      hasBackup = true;
    }
    fs.renameSync(stagePackageDir, finalPackageDir);
    installedNewFinal = true;
    // The official Windows build is a desktop executable: it changes cwd to
    // its executable directory. Keep that executable beside .env and runtime/.
    if (platform === 'win32') {
      if (fs.existsSync(rootBinary)) {
        if (!hasBackup) {
          fs.mkdirSync(backupPackageDir, { recursive: true });
          createdBackupDir = true;
        }
        fs.renameSync(rootBinary, rootBackup);
        rootBackedUp = true;
      }
      fs.renameSync(path.join(finalPackageDir, binName), rootBinary);
      installedRoot = true;
    }

    writeFileAtomic(manifestPath, manifestBytes, { mode: 0o600 });
    await afterSwap?.();
  } catch (swapErr) {
    if (onRollbackBeforeRestore) {
      await onRollbackBeforeRestore(swapErr, { installed: installedNewFinal });
    }
    let restoreErr = null;
    const step = fn => {
      if (restoreErr) return;
      try { fn(); } catch (err) { restoreErr = err; }
    };
    if (installedRoot) step(() => fs.rmSync(rootBinary, { force: true }));
    if (installedNewFinal) step(() => removePackage(finalPackageDir, platform));
    if (rootBackedUp) step(() => fs.renameSync(rootBackup, rootBinary));
    if (hasBackup) {
      step(() => fs.renameSync(backupPackageDir, finalPackageDir));
    } else if (createdBackupDir) {
      try { removePackage(backupPackageDir, platform); } catch {}
    }
    if (!restoreErr && oldPackageMode !== null && fs.existsSync(finalPackageDir)) {
      try { fs.chmodSync(finalPackageDir, oldPackageMode); } catch {}
    }
    try { removePackage(stagePackageDir, platform); } catch {}
    if (restoreErr) {
      // Do not overwrite install-manifest.json with the old manifest or restart the service
      // when restoring the previous package failed, as the rejected binary may still be on disk.
      if (swapErr && typeof swapErr === 'object' && swapErr.studioRejectedRelease !== undefined) {
        restoreErr.studioRejectedRelease = swapErr.studioRejectedRelease;
      }
      restoreErr.cause ??= swapErr;
      throw restoreErr;
    }
    if (oldManifestExists && oldManifestBytes) {
      try { writeFileAtomic(manifestPath, oldManifestBytes, { mode: 0o600 }); } catch {
        fs.writeFileSync(manifestPath, oldManifestBytes, { mode: 0o600 });
      }
    } else {
      fs.rmSync(manifestPath, { force: true });
    }
    if (onRollbackAfterRestore) {
      await onRollbackAfterRestore(swapErr);
    }
    throw swapErr;
  }

  // A failure deleting an old backup must not roll a successful installation back to a
  // partially deleted directory. Keep any leftover backup for later cleanup.
  if (hasBackup || rootBackedUp || createdBackupDir) {
    try { removePackage(backupPackageDir, platform); } catch {}
  }
}

export async function installStudio(options = {}) {
  const dataDir = options.dataDir || studioDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return withLock(dataDir, async () => {
    const local = await installStudioFiles({ ...options, dataDir });
    if (options.version !== undefined) {
      const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
      writeStudioConfig(dataDir, { ...raw, autoUpdate: false });
    }
    return local;
  }, options.lockTimeoutMs ?? 600000)
    .finally(() => setupSteps.delete(dataDir));
}

export async function installStudioFiles(options) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;

  const dataDir = options.dataDir || studioDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);

  // Validate ownership before touching any installation files.
  const savedConfig = readStudioConfig(dataDir);
  if (savedConfig?.backend?.mode === 'user') {
    throw new Error(`This AI Studio backend uses a custom executable. Update it yourself, or stop it and select the default installation directory: ${studioCommand('use-default', { dataDir })}`);
  }

  validateProxy(options.proxy);
  validateAccountOrder(options.accountOrder);
  validateModelAccounts(options.modelAccounts);
  readStudioEnv(dataDir);
  const requireStopped = async (existingCfg = undefined) => {
    // Check the saved port even when an old executable is missing or being replaced.
    const current = existingCfg !== undefined ? existingCfg : readStudioConfig(dataDir);
    const local = current ? studioConnection(current, dataDir, platform) : null;
    if (local) {
      const health = await checkStudioHealth(local, options.fetchFn || globalThis.fetch);
      if (health.state === 'up') throw new Error('Cannot install or update AIStudio2API while service is running. Stop the service first.');
      if (health.state === 'foreign') throw portTaken(local);
      if (health.state === 'unresponsive') throw notResponding(local, health);
    }
    assertStudioExited(dataDir, platform, current, local?.binaryPath);
  };
  await requireStopped(savedConfig);
  const proxy = downloadProxy(dataDir, options.proxy, savedConfig);
  setupSteps.set(dataDir, { step: 'download', received: 0, total: 0 });
  const selectedRelease = await resolveStudioRelease({ ...options, platform, arch, proxy });
  const expectedHash = selectedRelease.sha256;
  let archivePath = options.archivePath;
  let archiveVerified = false;
  // An explicit install can reuse the exact requested official archive after verifying it.
  const retainedArchive = path.join(dataDir, selectedRelease.asset);
  if (!archivePath && fs.existsSync(retainedArchive) && computeFileHash(retainedArchive) === expectedHash) {
    archivePath = retainedArchive;
    archiveVerified = true;
  }
  const stageDir = path.join(dataDir, `.install.tmp.${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });

  try {
    if (archivePath) {
      if (!archiveVerified) {
        if (!fs.existsSync(archivePath)) {
          throw new Error(`Provided archive does not exist: ${archivePath}`);
        }
        const actualHash = computeFileHash(archivePath);
        if (actualHash !== expectedHash) {
          throw new Error(`SHA256 checksum mismatch for archive: expected ${expectedHash}, got ${actualHash}`);
        }
      }
    } else {
      const downloadUrl = selectedRelease.url;
      archivePath = path.join(stageDir, selectedRelease.asset);
      setupSteps.set(dataDir, { step: 'download', received: 0, total: 0 });

      if (options.fetchFn && options.fetchFn !== globalThis.fetch) {
        const res = await options.fetchFn(downloadUrl, { signal: AbortSignal.timeout(300000) });
        if (!res.ok) {
          throw new Error(`Failed to download AIStudio2API archive from ${downloadUrl}: HTTP ${res.status}`);
        }
        const buffer = Buffer.from(await res.arrayBuffer());
        const downloadedHash = crypto.createHash('sha256').update(buffer).digest('hex');
        if (downloadedHash !== expectedHash) {
          throw new Error(`SHA256 checksum mismatch for downloaded archive: expected ${expectedHash}, got ${downloadedHash}`);
        }
        fs.writeFileSync(archivePath, buffer, { mode: 0o600 });
      } else {
        // Without a progress meter curl's stderr holds just the reason a download failed.
        // Pass any proxy URL over curl's --config - stdin so credentials never appear in argv.
        const curlArgs = ['--fail', '--location', '--silent', '--show-error', '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '15', '--speed-limit', '1', '--speed-time', '60', '--max-time', '600'];
        let curlConfig = '';
        if (proxy) {
          curlArgs.push('--config', '-');
          curlConfig = `proxy = ${JSON.stringify(proxy)}\n`;
        }
        // The headers curl dumps as they come say the archive's size, and the file it writes says
        // how much has come: together they show the download's progress.
        const headersPath = path.join(stageDir, 'headers.txt');
        curlArgs.push('-D', headersPath, '-o', archivePath, downloadUrl);
        const watch = setInterval(() => setupSteps.set(dataDir, downloadProgress(archivePath, headersPath)), 500);
        watch.unref?.();
        try {
          await new Promise((resolve, reject) => {
            const child = execFile('curl', curlArgs, {
              encoding: 'utf8',
              windowsHide: true,
              timeout: 620000,
              maxBuffer: 1024 * 1024
            }, (err, _stdout, stderr) => {
              if (err) {
                const status = err.killed || err.signal ? (err.signal || 'timeout') : (err.code || err.status || 'failed');
                const reason = redactProxyUrl(String(stderr || '').trim()).slice(0, 500);
                reject(new Error(`Failed to download AIStudio2API archive via curl (status: ${status})${reason ? `: ${reason}` : ''}`));
              } else {
                resolve();
              }
            });
            child.stdin?.on('error', () => {});
            child.stdin?.end(curlConfig);
          });
        } finally {
          clearInterval(watch);
        }
        const downloadedHash = computeFileHash(archivePath);
        if (downloadedHash !== expectedHash) {
          throw new Error(`SHA256 checksum mismatch for downloaded archive: expected ${expectedHash}, got ${downloadedHash}`);
        }
      }
    }

    if (archivePath !== retainedArchive) {
      copyFileAtomic(archivePath, retainedArchive, 0o600);
    }

    setupSteps.set(dataDir, { step: 'install' });
    const extractDir = path.join(stageDir, 'extracted');
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 });
    await extractOfficialArchive(archivePath, extractDir, platform);

    let topDir = extractDir;
    const entries = fs.readdirSync(extractDir);
    if (entries.length === 1 && fs.statSync(path.join(extractDir, entries[0])).isDirectory()) {
      topDir = path.join(extractDir, entries[0]);
    }

    const binName = platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api';
    const foundBin = path.join(topDir, binName);
    if (!fs.existsSync(foundBin) || !fs.lstatSync(foundBin).isFile()) {
      throw new Error(`Could not find ${binName} in extracted package`);
    }
    fs.chmodSync(foundBin, 0o755);

    const binarySha256 = computeFileHash(foundBin);
    const stagePackageDir = path.join(dataDir, `.package.stage.${crypto.randomBytes(4).toString('hex')}`);

    // Download/extraction can take minutes: recheck HTTP and process ownership before the swap.
    await requireStopped();
    const port = await newConfigPort(dataDir, options);
    fs.renameSync(topDir, stagePackageDir);

    const manifest = {
      source: 'official',
      repository: selectedRelease.repository,
      asset: selectedRelease.asset,
      version: selectedRelease.version.slice(1),
      platform,
      arch,
      ...(platform === 'win32' ? { binaryLayout: 'data' } : {}),
      archiveSha256: expectedHash,
      binarySha256
    };
    const manifestBytes = JSON.stringify(manifest, null, 2) + '\n';

    await swapPackageAtomically({
      dataDir,
      platform,
      stagePackageDir,
      manifestBytes,
      binName,
      afterSwap: () => {
        const cfg = ensureStudioConfig(dataDir, options.proxy, {
          port,
          accountOrder: options.accountOrder,
          modelAccounts: options.modelAccounts
        });
        writablePackage(dataDir, platform, cfg);
      }
    });

    removeOtherArchives(dataDir, selectedRelease.asset);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  onStudioAssetInstalled?.();
  return localStudio({ dataDir, platform });
}

// The selection belongs to the data directory, so a plugin upgrade and an existing Magpie
// login keep using it. Changing ownership requires the previous service to be fully stopped.
async function selectStudioBackend(backend, options) {
  const dataDir = options.dataDir || studioDataDir();
  const platform = options.platform || process.platform;
  validateProxy(options.proxy);
  validateAccountOrder(options.accountOrder);
  validateModelAccounts(options.modelAccounts);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return withLock(dataDir, async () => {
    const saved = readStudioConfig(dataDir);
    if (saved && JSON.stringify(saved.backend) === JSON.stringify(backend)) return localStudio({ dataDir, platform });
    const local = localStudio({ dataDir, platform });
    const occupied = local
      ? (await checkStudioHealth(local, options.fetchFn || globalThis.fetch)).state !== 'down'
      : saved && await portAnswers(saved.port);
    if (occupied) {
      throw new Error(`Stop the current AI Studio service before changing backends: ${studioCommand('stop', { dataDir })}`);
    }
    assertStudioExited(dataDir, platform, saved, local?.binaryPath);
    if (backend && studioProcessPids(backend.binaryPath, platform).some(pid => hasStudioAuthArg(pid, dataDir, platform) !== false)) {
      throw new Error('The selected AIStudio2API is still running for this data directory; wait for it to exit before changing backends');
    }
    readStudioEnv(dataDir); // Validate before changing the saved selection.
    if (saved) {
      const next = { ...saved };
      if (backend) next.backend = backend;
      else delete next.backend;
      writeStudioConfig(dataDir, next);
    }
    ensureStudioConfig(dataDir, options.proxy, {
      port: await newConfigPort(dataDir, options), backend,
      accountOrder: options.accountOrder, modelAccounts: options.modelAccounts
    });
    fs.rmSync(path.join(dataDir, LAUNCH_RECORD), { force: true });
    clearAdminSessions(local?.origin);
    return localStudio({ dataDir, platform });
  }, options.lockTimeoutMs ?? 600000);
}

export async function useStudioBinary(value, options = {}) {
  const selected = validateStudioBinary(value, options);
  return selectStudioBackend({ mode: 'user', binaryPath: selected }, options);
}

export async function useDefaultStudio(options = {}) {
  return selectStudioBackend(undefined, options);
}

export async function setStudioAutoUpdate(enabled, options = {}) {
  if (typeof enabled !== 'boolean') throw new Error('Automatic updates must be enabled or disabled');
  const dataDir = options.dataDir || studioDataDir();
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return withLock(dataDir, async () => {
    ensureStudioConfig(dataDir, undefined, { port: await newConfigPort(dataDir, {}) });
    const raw = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    validateConfig(raw);
    writeStudioConfig(dataDir, { ...raw, autoUpdate: enabled });
    // Explicitly enabling also retries a previously rejected release.
    if (enabled) fs.rmSync(path.join(dataDir, 'automatic-update.json'), { force: true });
    return studioAutoUpdates(dataDir);
  });
}
