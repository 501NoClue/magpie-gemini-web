import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  sleep,
  singleFlight,
  computeFileHash,
  writeFileAtomic,
  writePrivateJson,
  readFileTailSync,
  rotateLog as rotateLogShared,
  unlockDirectoriesRecursive,
  forceRemovePath
} from '../shared/fs-utils.mjs';

// The port a new setup tries first: AIStudio2API's own default.
export const DEFAULT_STUDIO_PORT = 2048;
export const DEFAULT_PREVIEW_PORT = 2050;
// backend.log is set aside as backend.log.1 when a start finds it past this size.
export const LOG_ROTATE_BYTES = 10 * 1024 * 1024;
export const STUDIO_ARCHIVE_RE = /^aistudio2api-v[^/\\]+\.(?:tar\.gz|zip)$/;
export const CAMOUFOX_ARCHIVE_RE = /^camoufox-.+\.zip(?:\.part)?$/;

// CAMOUFOX_EXECUTABLES are where upstream's Camoufox, the browser it signs Google accounts in
// with, has its executable in its folder, by platform (camoufoxnative.camoufoxExecutablePath).
export const CAMOUFOX_EXECUTABLES = {
  win32: 'camoufox.exe',
  linux: 'camoufox-bin',
  darwin: path.join('Camoufox.app', 'Contents', 'MacOS', 'camoufox')
};

export {
  sleep,
  singleFlight,
  computeFileHash,
  writeFileAtomic,
  writePrivateJson,
  readFileTailSync,
  unlockDirectoriesRecursive,
  forceRemovePath
};

export function studioDataDir(env = process.env) {
  return path.resolve(env.AI_STUDIO_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'magpie-ai-studio'));
}

// studioCommand is a command line for this plugin's own management CLI, to quote in messages.
// Magpie installs the plugin where its user doesn't look, so `npm run studio:*` from a checkout
// is no help to them; the CLI's full path also keeps its pinned version the plugin's own.
export function studioCommand(action, { dataDir } = {}) {
  const script = fileURLToPath(new URL('../../scripts/studio.mjs', import.meta.url));
  const command = `node "${script}" ${action}`;
  if (!dataDir) return command;
  const quoted = process.platform === 'win32'
    ? `"${dataDir.replaceAll('"', '""')}"`
    : `'${dataDir.replaceAll("'", "'\\''")}'`;
  return `${command} --data-dir ${quoted}`;
}

// portAnswers says whether something accepts connections on the port. Listening alone doesn't
// tell: on macOS a listener on 0.0.0.0 lets another bind 127.0.0.1 to the same port.
export function portAnswers(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = answered => {
      socket.destroy();
      resolve(answered);
    };
    socket.setTimeout(1000, () => done(true));
    socket.once('connect', () => done(true));
    socket.once('error', err => done(err.code !== 'ECONNREFUSED'));
  });
}

export function canListen(port) {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

// pickStudioPort is the port for a new setup: preferred when nothing uses it, else one the system
// has free. A user who already runs AIStudio2API keeps it on its default port, which a new setup
// would otherwise find taken on every start.
export async function pickStudioPort(preferred = DEFAULT_STUDIO_PORT) {
  if (preferred > 0 && !(await portAnswers(preferred)) && await canListen(preferred)) return preferred;
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

export function backendLogTail(logPath, maxBytes = 4000) {
  return readFileTailSync(logPath, maxBytes).trim();
}

export function withBackendLog(error, logPath) {
  const tail = backendLogTail(logPath);
  if (!tail || String(error?.message || '').includes(tail)) return error;
  const wrapped = new Error(`${error.message}\n${tail}`);
  wrapped.cause = error;
  return wrapped;
}

// rotateLog sets a log past LOG_ROTATE_BYTES aside as <log>.1, replacing the one before.
export function rotateLog(logPath) {
  rotateLogShared(logPath, LOG_ROTATE_BYTES);
}

export function removePackage(dir, platform) {
  if (!fs.existsSync(dir)) return;
  if (platform !== 'win32') fs.chmodSync(dir, 0o755);
  fs.rmSync(dir, { recursive: true, force: true });
}

// removeOtherArchives deletes the release archives earlier installs kept, all but keep.
export function removeOtherArchives(dataDir, keep) {
  for (const name of fs.readdirSync(dataDir)) {
    if (name !== keep && STUDIO_ARCHIVE_RE.test(name)) {
      try { fs.rmSync(path.join(dataDir, name), { force: true }); } catch {}
    }
  }
}

export function isStudioStagingEntry(name) {
  return (
    STUDIO_ARCHIVE_RE.test(name) ||
    name.startsWith('.install.tmp.') ||
    name.startsWith('.package.stage.') ||
    name.startsWith('.package.backup.')
  );
}

export function isCamoufoxRuntimeEntry(name) {
  return name === 'camoufox' || CAMOUFOX_ARCHIVE_RE.test(name) || name.startsWith('.camoufox-stage-');
}
