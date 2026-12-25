import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { computeFileHash, writeFileAtomic, writePrivateJson } from './shared/fs-utils.mjs';
import release from './backend-release.json' with { type: 'json' };

export const BACKEND_VERSION = `v${release.version}`;
const RELEASE_BASE = `https://github.com/${release.repository}/releases/download/${release.tag}/`;
// Keep direct live mutable references (tests mutate PINNED_BINARIES/UPSTREAM_BINARIES in place).
export const PINNED_BINARIES = release.binaries;

const UPSTREAM_VERSION = 'v4.37.0';
const UPSTREAM_BASE = `https://github.com/zexadev/gemini-web2api-go/releases/download/${UPSTREAM_VERSION}/`;
// Retained for an explicit, checksum-verified rollback to the upstream release.
// Hashes are the official v4.37.0 SHA256SUMS.txt entries.
export const UPSTREAM_BINARIES = {
  'darwin-arm64': { asset: 'gemini-web2api-go_v4.37.0_darwin_arm64', sha256: '8bcadf9a398c14c20663e7712ccf652775f4a84dacedccdcbf7db92ac6e91f82' },
  'darwin-x64': { asset: 'gemini-web2api-go_v4.37.0_darwin_amd64', sha256: '6c5088aa96e4839f3a0d59080b01e333d3d87aa199ff99c8f4b734872042d265' },
  'linux-x64': { asset: 'gemini-web2api-go_v4.37.0_linux_amd64', sha256: '4a5c6d8545cf8c0ac96d8a2f9278a3719a2aa469c935137bc9af3cb13c8b0afa' },
  'linux-arm64': { asset: 'gemini-web2api-go_v4.37.0_linux_arm64', sha256: 'e74831b860992c975e861d42a6d2938216d64becfd9513843ce08481399ab80c' },
  'win32-x64': { asset: 'gemini-web2api-go_v4.37.0_windows_amd64.exe', sha256: '427f076aaf0c6e87b291b5c06065299d3355b40abac68fa66be73502fc947cdb' },
  'win32-arm64': { asset: 'gemini-web2api-go_v4.37.0_windows_arm64.exe', sha256: 'a88d238437b3ee94f0f6bcf3dfc20e70115c14c6dc10dd920afc804aeec4533a' }
};

export function normalizeBackendVersion(version) {
  return String(version || '').trim().replace(/^v/i, '');
}

export function pinnedBinary(platform = process.platform, arch = process.arch, channel = 'optimized') {
  if (channel !== 'optimized' && channel !== 'upstream') throw new Error(`Invalid backend channel: ${channel}`);
  const pins = channel === 'upstream' ? UPSTREAM_BINARIES : PINNED_BINARIES;
  const base = channel === 'upstream' ? UPSTREAM_BASE : RELEASE_BASE;
  const version = channel === 'upstream' ? UPSTREAM_VERSION : BACKEND_VERSION;
  const pin = pins[`${platform}-${arch}`];
  if (!pin) {
    throw new Error(`No gemini-web2api-go ${version} build for ${platform}/${arch}. See ${base.slice(0, -1).replace('/download/', '/tag/')}`);
  }
  return { url: base + pin.asset, sha256: pin.sha256 };
}

export function backendChannel(dataDir = getDataDir()) {
  try {
    const { channel } = JSON.parse(fs.readFileSync(path.join(dataDir, 'backend-channel.json'), 'utf8'));
    if (channel !== 'optimized' && channel !== 'upstream') throw new Error('Expected optimized or upstream');
    return channel;
  } catch (error) {
    if (error.code === 'ENOENT') return 'optimized';
    throw new Error(`Invalid backend-channel.json: ${error.message}`);
  }
}

export function saveBackendChannel(dataDir, channel) {
  const file = path.join(dataDir, 'backend-channel.json');
  writeFileAtomic(file, JSON.stringify({ channel }) + '\n', { mode: 0o600 });
}

export function getDataDir(env = process.env) {
  return env.GEMINI_WEB_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'magpie-gemini-web');
}

export function binaryPath(dataDir, platform = process.platform) {
  return path.join(dataDir, 'bin', platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go');
}

export function hasCustomArgonBuild(dataDir) {
  try {
    const argon = JSON.parse(fs.readFileSync(path.join(dataDir, 'argon-build.json'), 'utf8'));
    return typeof argon?.sha256 === 'string' && /^[a-f0-9]{64}$/.test(argon.sha256);
  } catch {
    return false;
  }
}

// trustedHashes accepts the selected release channel and any explicitly installed local build.
export function trustedHashes(dataDir, platform, arch) {
  const hashes = [];
  try {
    hashes.push(pinnedBinary(platform, arch, backendChannel(dataDir)).sha256);
  } catch {}
  try {
    const argon = JSON.parse(fs.readFileSync(path.join(dataDir, 'argon-build.json'), 'utf8'));
    if (/^[a-f0-9]{64}$/.test(argon.sha256)) hashes.push(argon.sha256);
  } catch {}
  return hashes;
}

// adoptInstallerStrictModel sets strict_model when the installer never wrote it.
// Returns the parsed config object (or null if unreadable/invalid) to avoid double reads.
function adoptInstallerStrictModel(configPath) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    return null;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  if (!Object.hasOwn(config, 'strict_model')) {
    config.strict_model = true;
    writePrivateJson(configPath, config);
  }
  return config;
}

// ensureDataFiles creates config.json and secrets.json when missing. An existing config is
// kept, except a missing strict_model: that was the one-click default, which inherited the
// backend's false and let a quota downgrade return HTTP 200. A boolean already in the file
// is an explicit choice and is not changed. fallback_direct is never written here.
export function ensureDataFiles(dataDir) {
  const configPath = path.join(dataDir, 'config.json');
  if (!fs.existsSync(configPath)) {
    writePrivateJson(configPath, {
      host: '127.0.0.1',
      port: 8083,
      log_requests: false,
      multi_turn: false,
      temporary_chat: true,
      strict_model: true
    });
    console.log(`Created default config: ${configPath}`);
  } else {
    fs.chmodSync(configPath, 0o600);
    adoptInstallerStrictModel(configPath);
  }

  const secretsPath = path.join(dataDir, 'secrets.json');
  if (!fs.existsSync(secretsPath)) {
    const defaultSecrets = {
      apiKey: 'gw_' + crypto.randomBytes(32).toString('hex'),
      adminToken: crypto.randomBytes(32).toString('hex')
    };
    writePrivateJson(secretsPath, defaultSecrets);
    console.log(`Created secrets: ${secretsPath}`);
  } else {
    fs.chmodSync(secretsPath, 0o600);
  }

  return { configPath, secretsPath };
}

function isSqliteFile(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(15);
    const n = fs.readSync(fd, buf, 0, 15, 0);
    return n === 15 && buf.toString('utf8') === 'SQLite format 3';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

// openBackendDb reads gemini.db the way lib/usage.mjs does: bun:sqlite under Magpie's Bun,
// node:sqlite under Node. It does not create a database.
async function openBackendDb(file, readOnly) {
  if (globalThis.Bun) {
    const { Database } = await import('bun:sqlite');
    const db = new Database(file, { readonly: readOnly, create: false });
    return {
      exec: sql => db.exec(sql),
      all: (sql, ...params) => db.query(sql).all(...params),
      run: (sql, ...params) => db.query(sql).run(...params),
      close: () => db.close()
    };
  }
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly });
  return {
    exec: sql => db.exec(sql),
    all: (sql, ...params) => db.prepare(sql).all(...params),
    run: (sql, ...params) => db.prepare(sql).run(...params),
    close: () => db.close()
  };
}

// readRuntimeKv reports the saved admin runtime config's strict_model.
// 'set' is a boolean the panel (or a previous apply) stored and must win over the file.
// 'absent' means the file's value is what a restart will use. 'unknown' means the database
// could not be read, so a live update might clobber a choice we failed to see.
async function readRuntimeKv(dataDir) {
  const file = path.join(dataDir, 'gemini.db');
  if (!fs.existsSync(file)) return { state: 'absent', raw: null, sqlite: false };
  if (!isSqliteFile(file)) return { state: 'unknown', sqlite: false };
  let db;
  try {
    db = await openBackendDb(file, true);
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* a readonly pragma miss still allows the read */ }
    const rows = db.all('SELECT v FROM kv WHERE k = ?', 'runtime_config');
    if (!rows.length || rows[0].v == null || rows[0].v === '') return { state: 'absent', raw: null, sqlite: true };
    const raw = String(rows[0].v);
    let saved;
    try {
      saved = JSON.parse(raw);
    } catch {
      return { state: 'absent', raw, sqlite: true };
    }
    if (saved && typeof saved === 'object' && !Array.isArray(saved) && typeof saved.strict_model === 'boolean') {
      return { state: 'set', value: saved.strict_model, sqlite: true };
    }
    return { state: 'absent', raw, sqlite: true };
  } catch (err) {
    if (/no such table/i.test(String(err?.message || err))) return { state: 'absent', raw: null, sqlite: true };
    return { state: 'unknown', sqlite: true };
  } finally {
    db?.close();
  }
}

// strictModelOverlay keeps any other saved runtime keys and sets strict_model. A full admin
// PUT would freeze every runtime field over config.json; the row is narrowed again so a later
// edit of the file still applies. null means the caller must not write.
function strictModelOverlay(previousRaw) {
  if (previousRaw == null || previousRaw === '') return JSON.stringify({ strict_model: true });
  let saved;
  try {
    saved = JSON.parse(previousRaw);
  } catch {
    return JSON.stringify({ strict_model: true });
  }
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return JSON.stringify({ strict_model: true });
  if (typeof saved.strict_model === 'boolean') return null;
  saved.strict_model = true;
  return JSON.stringify(saved);
}

async function writeStrictModelOverlay(dataDir, previousRaw, sqliteVerified = false) {
  const file = path.join(dataDir, 'gemini.db');
  const next = strictModelOverlay(previousRaw);
  if (next == null) return;
  if (!sqliteVerified && !isSqliteFile(file)) return;
  const db = await openBackendDb(file, false);
  try {
    try { db.exec('PRAGMA busy_timeout = 5000'); } catch { /* the write below still has SQLite's own wait */ }
    db.run(
      'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      'runtime_config',
      next
    );
  } finally {
    db.close();
  }
}

async function adminConfig(setup, fetchFn, method, body) {
  const res = await fetchFn(`${setup.origin}/admin/api/config`, {
    method,
    headers: {
      Authorization: `Bearer ${setup.adminToken}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(3000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const strictModelNoted = new Set();

// applyStrictModelIfUnset pushes strict_model to a backend that is already running. The
// process read config.json at start, and a saved runtime_config row overrides the file, so
// writing the file alone does not change it. The admin PUT is the whole runtime object (a
// partial body would zero the other fields); the kv row is then narrowed to strict_model
// plus whatever it already saved. A stored true or false is left alone. fallback_direct is
// only sent back if the backend's current config already has it.
export async function applyStrictModelIfUnset(dataDir, setup, fetchFn) {
  const configPath = path.join(dataDir, 'config.json');
  const file = adoptInstallerStrictModel(configPath);
  if (!file || file.strict_model !== true) return;
  const persisted = await readRuntimeKv(dataDir);
  if (persisted.state !== 'absent') return;
  try {
    const data = await adminConfig(setup, fetchFn, 'GET');
    const current = data?.config;
    if (!current || typeof current !== 'object' || Array.isArray(current) || current.strict_model === true) return;
    const again = await readRuntimeKv(dataDir);
    if (again.state !== 'absent') return;
    await adminConfig(setup, fetchFn, 'PUT', { ...current, strict_model: true });
    if (again.sqlite) {
      try {
        await writeStrictModelOverlay(dataDir, again.raw, true);
      } catch (err) {
        console.error(`[gemini-web] strict_model is on; the saved runtime config could not be narrowed: ${err?.message || err}`);
      }
    }
  } catch (err) {
    if (strictModelNoted.has(dataDir)) return;
    strictModelNoted.add(dataDir);
    console.error(`[gemini-web] could not turn on strict_model: ${err?.message || err}`);
  }
}

// prepareLaunch checks the installed backend before it is run: a binary whose hash is one of
// trustedHashes, a loopback-only config and well-formed secrets. It returns what to spawn.
export function prepareLaunch(dataDir, trusted, platform = process.platform, options = {}) {
  const binPath = binaryPath(dataDir, platform);
  const configPath = path.join(dataDir, 'config.json');
  const secretsPath = path.join(dataDir, 'secrets.json');

  if (!fs.existsSync(binPath)) {
    throw new Error(`Binary not found at ${binPath}. Run 'npm run backend:install' first.`);
  }
  if (!fs.existsSync(configPath)) {
    throw new Error(`Configuration not found at ${configPath}. Run 'npm run backend:install' first.`);
  }
  if (!fs.existsSync(secretsPath)) {
    throw new Error(`Secrets not found at ${secretsPath}. Run 'npm run backend:install' first.`);
  }

  const actualHash = options.verifiedHash || computeFileHash(binPath);
  if (!trusted.includes(actualHash)) {
    throw new Error(`Binary integrity verification failed: expected ${trusted.join(' or ')}, got ${actualHash}`);
  }

  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(`Failed to parse configuration file at ${configPath}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`Invalid configuration format in ${configPath}`);
  }

  if (config.host !== '127.0.0.1') {
    throw new Error(`Security validation failed: host must be strictly 127.0.0.1, got ${config.host}`);
  }

  if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) {
    throw new Error(`Invalid port number in configuration: ${config.port}`);
  }

  let secrets;
  try {
    secrets = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
  } catch {
    throw new Error(`Failed to parse secrets file at ${secretsPath}`);
  }
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets) ||
      !secrets.apiKey || typeof secrets.apiKey !== 'string' ||
      !secrets.adminToken || typeof secrets.adminToken !== 'string') {
    throw new Error('Invalid secrets format in secrets.json');
  }

  const dbPath = path.join(dataDir, 'gemini.db');
  const args = ['--config', configPath, '--db', dbPath];
  const env = {
    ...process.env,
    API_KEY: secrets.apiKey,
    ADMIN_TOKEN: secrets.adminToken
  };

  return { binPath, args, env, port: config.port, secrets };
}

export function readLocalSetup(dataDir) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
    const secrets = JSON.parse(fs.readFileSync(path.join(dataDir, 'secrets.json'), 'utf8'));
    if (!config || typeof config !== 'object' || !secrets || typeof secrets !== 'object' ||
        config.host !== '127.0.0.1' || !Number.isInteger(config.port) ||
        typeof secrets.apiKey !== 'string' || typeof secrets.adminToken !== 'string') {
      return null;
    }
    const origin = `http://127.0.0.1:${config.port}`;
    return { origin, baseURL: `${origin}/v1`, apiKey: secrets.apiKey, adminToken: secrets.adminToken };
  } catch {
    return null;
  }
}

// localSetup returns the saved configuration and credentials in dataDir ({ origin, baseURL,
// apiKey, adminToken }), or null when none has been configured there, even if the binary was
// cleaned up.
export function localSetup(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  return readLocalSetup(dataDir);
}

// localBackend returns the backend this plugin manages in dataDir ({ origin, baseURL, apiKey,
// adminToken }), or null when none has been set up there.
export function localBackend(options = {}) {
  const dataDir = options.dataDir || getDataDir();
  const platform = options.platform || process.platform;
  if (!fs.existsSync(binaryPath(dataDir, platform))) return null;
  return readLocalSetup(dataDir);
}
