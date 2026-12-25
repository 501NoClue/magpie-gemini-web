'use strict';

process.title = 'magpie-gemini-web-cleanup';

const fs = require('node:fs');

const MIN_POLL_MS = 50;
const DEFAULT_POLL_MS = 2000;
const DEFAULT_CONFIRM_DELAY_MS = 1500;
const MIN_AUTO_CONFIRM_MS = 150;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function clampPollMs(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_POLL_MS;
  return Math.max(MIN_POLL_MS, Math.floor(num));
}

function resolveConfirmDelayMs(value, safePollMs) {
  if (value !== undefined && value !== null && value !== '') {
    const num = Number(value);
    if (Number.isFinite(num)) return Math.max(0, Math.floor(num));
  }
  return Math.min(DEFAULT_CONFIRM_DELAY_MS, Math.max(safePollMs * 2, MIN_AUTO_CONFIRM_MS));
}

function parsePidRecord(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (text.startsWith('{')) {
    try {
      const obj = JSON.parse(text);
      const pid = Number(obj?.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return {
        pid,
        started: typeof obj.started === 'string' && obj.started ? obj.started : null,
        token: typeof obj.token === 'string' && obj.token ? obj.token : null
      };
    } catch {
      return null;
    }
  }
  const lines = text.split(/\r?\n/);
  const pid = Number((lines[0] || '').trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return {
    pid,
    started: (lines[1] || '').trim() || null,
    token: (lines[2] || '').trim() || null
  };
}

function removePidFile(pidFile, token) {
  if (!pidFile) return;
  try {
    const raw = fs.readFileSync(pidFile, 'utf8');
    const record = parsePidRecord(raw);
    if (!record || record.pid !== process.pid) return;
    if (token && record.token && record.token !== token) return;
    if (fs.readFileSync(pidFile, 'utf8') === raw) {
      fs.rmSync(pidFile, { force: true });
    }
  } catch {}
}

(async () => {
  let pidFile = process.env.MAGPIE_CLEANUP_PID_FILE || '';
  let token = '';
  try {
    let cfg;
    try {
      cfg = JSON.parse(process.env.MAGPIE_CLEANUP_CFG || '{}');
    } catch {
      return;
    }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return;

    const {
      magpieDir,
      pluginRoot,
      studioDir,
      webDir,
      mode = 'watch',
      pollMs = DEFAULT_POLL_MS,
      confirmDelayMs
    } = cfg;
    if (typeof cfg.pidFile === 'string' && cfg.pidFile) pidFile = cfg.pidFile;
    if (typeof cfg.token === 'string' && cfg.token) token = cfg.token;

    const safePollMs = clampPollMs(pollMs);
    const safeConfirmDelayMs = resolveConfirmDelayMs(confirmDelayMs, safePollMs);

    // Load the cleanup module into memory immediately on startup before sleeping or polling so
    // the worker still has all code resident even if `bun remove` deletes node_modules/magpie-gemini-web.
    const {
      isPluginInMagpie,
      hasDownloadedAssets,
      cleanDownloadedAssets
    } = await import('./cleanup.mjs');

    if (mode === 'immediate') {
      if (magpieDir) {
        if (safeConfirmDelayMs > 0) {
          await sleep(safeConfirmDelayMs);
        }
        if (isPluginInMagpie(magpieDir, { pluginRoot }) !== false) {
          return;
        }
      }
      await cleanDownloadedAssets({ studioDir, webDir });
      return;
    }

    for (;;) {
      const state = isPluginInMagpie(magpieDir, { pluginRoot });
      if (state === false) {
        // Require a second consecutive false reading after the grace delay so transient
        // plugins.json rewrites during a plugin update never wipe downloaded assets.
        if (safeConfirmDelayMs > 0) {
          await sleep(safeConfirmDelayMs);
        }
        if (isPluginInMagpie(magpieDir, { pluginRoot }) === false) {
          await cleanDownloadedAssets({ studioDir, webDir });
          return;
        }
        await sleep(safePollMs);
        continue;
      }
      if (!hasDownloadedAssets({ studioDir, webDir })) {
        return;
      }
      await sleep(safePollMs);
    }
  } catch {
    // Best-effort background cleanup
  } finally {
    removePidFile(pidFile, token);
  }
})();
