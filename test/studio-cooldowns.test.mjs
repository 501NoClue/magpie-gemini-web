import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AIStudioPlugin } from '../index.mjs';
import {
  boundStudioAccount,
  matchStudioCooldown,
  resetStudioCooldowns,
  studioCooldownModelId,
  studioCooldownResponse,
  studioSearchEnabled,
  STUDIO_COOLDOWN_TTL_MS
} from '../lib/studio.mjs';
import { computeFileHash } from '../lib/studio-native.mjs';
import { STUDIO_VERSION, PINNED_ARCHIVES } from './helpers/studio-legacy.mjs';

const jsonHeaders = { 'Content-Type': 'application/json' };

describe('AI Studio single-account binding and cooldown gate', () => {
  let mockServer;
  let serverPort;
  let serverURL;
  let serverRequests = [];
  let cooldownHandler = null;
  let chatHandler = null;
  let imageHandler = null;
  let tempStudioDataDir;
  let origStudioDataDir;
  let origDockerContainer;

  before(async () => {
    origStudioDataDir = process.env.AI_STUDIO_DATA_DIR;
    origDockerContainer = process.env.DOCKER_CONTAINER;
    tempStudioDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-studio-cooldown-'));
    process.env.AI_STUDIO_DATA_DIR = tempStudioDataDir;
    process.env.DOCKER_CONTAINER = '0';
    mockServer = http.createServer((req, res) => {
      let reqBody = '';
      req.on('data', chunk => { reqBody += chunk; });
      req.on('end', () => {
        serverRequests.push({ method: req.method, url: req.url, headers: req.headers, body: reqBody });
        if (req.url === '/api/auth/login') {
          res.writeHead(200, { 'Set-Cookie': 'aistudio_admin=stand-in; Path=/', 'Content-Type': 'application/json' });
          res.end('{}');
          return;
        }
        if (req.url === '/api/status') {
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({
            version: STUDIO_VERSION,
            state: 'RUNNING',
            running: true,
            ready: true,
            accounts: { total: 1, ready: 1, busy: 0, cooldown: 0, auth_required: 0 }
          }));
          return;
        }
        if (req.url === '/api/cooldowns') {
          if (cooldownHandler) {
            cooldownHandler(req, res, reqBody);
            return;
          }
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({ cooldowns: [] }));
          return;
        }
        if (req.url === '/v1/chat/completions') {
          if (chatHandler) {
            chatHandler(req, res, reqBody);
            return;
          }
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({
            id: 'chatcmpl_test',
            object: 'chat.completion',
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
          }));
          return;
        }
        if (req.url === '/v1/models') {
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({
            object: 'list',
            data: [{
              id: 'gemini-2.5-flash-image',
              supported_generation_methods: ['generateContent'],
              capabilities: { chat_model: true, image_route: true },
              capability_options: { image_aspect_ratios: ['1:1'] }
            }]
          }));
          return;
        }
        if (req.url === '/v1beta/models/gemini-2.5-flash-image:generateContent') {
          if (imageHandler) {
            imageHandler(req, res, reqBody);
            return;
          }
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'drawn' }] } }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', () => {
      serverPort = mockServer.address().port;
      serverURL = `http://127.0.0.1:${serverPort}/v1`;
      resolve();
    }));
  });

  after(async () => {
    if (mockServer) await new Promise(resolve => mockServer.close(resolve));
    if (tempStudioDataDir) fs.rmSync(tempStudioDataDir, { recursive: true, force: true });
    if (origStudioDataDir !== undefined) process.env.AI_STUDIO_DATA_DIR = origStudioDataDir;
    else delete process.env.AI_STUDIO_DATA_DIR;
    if (origDockerContainer !== undefined) process.env.DOCKER_CONTAINER = origDockerContainer;
    else delete process.env.DOCKER_CONTAINER;
  });

  beforeEach(() => {
    serverRequests = [];
    cooldownHandler = null;
    chatHandler = null;
    imageHandler = null;
    resetStudioCooldowns();
  });

  function standInSetup(apiKey) {
    const configPath = path.join(tempStudioDataDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      version: 1, port: serverPort, apiKey, adminUsername: 'magpie', adminPassword: 'stand-in-pw', proxy: ''
    }) + '\n', { mode: 0o600 });
    const bin = path.join(tempStudioDataDir, 'package', process.platform === 'win32' ? 'aistudio2api.exe' : 'aistudio2api');
    fs.mkdirSync(path.dirname(bin), { recursive: true, mode: 0o700 });
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(tempStudioDataDir, 'install-manifest.json'), JSON.stringify({
      version: STUDIO_VERSION.slice(1),
      platform: process.platform,
      arch: process.arch,
      archiveSha256: PINNED_ARCHIVES[`${process.platform}-${process.arch}`].sha256,
      binarySha256: computeFileHash(bin)
    }) + '\n', { mode: 0o600 });
    return {
      remove() {
        const pkg = path.join(tempStudioDataDir, 'package');
        if (fs.existsSync(pkg)) fs.chmodSync(pkg, 0o755);
        for (const name of ['config.json', 'install-manifest.json', '.env', 'package', 'auth']) {
          fs.rmSync(path.join(tempStudioDataDir, name), { recursive: true, force: true });
        }
      }
    };
  }

  function cooldownHits() {
    return serverRequests.filter(r => r.url === '/api/cooldowns').length;
  }

  function chatHits() {
    return serverRequests.filter(r => r.url === '/v1/chat/completions');
  }

  async function loaderFor(metadata) {
    const plugin = await AIStudioPlugin({}, { studio: { baseURL: serverURL } });
    return plugin.auth.loader(async () => ({
      type: 'api',
      key: metadata.managed === false ? 'ext-key' : 'managed-key',
      metadata: { mode: 'studio', baseURL: serverURL, ...metadata }
    }));
  }

  function chat(loader, body, headers = {}) {
    return loader.fetch(`${serverURL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
  }

  it('binds a managed single-account card and ignores a caller X-AIStudio-Account', async () => {
    const setup = standInSetup('managed-key');
    try {
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const res = await chat(loader, {
        model: 'gemini-4-argon',
        messages: [{ role: 'user', content: 'hi' }]
      }, { 'X-AIStudio-Account': 'account-c' });
      assert.equal(res.status, 200);
      const sent = chatHits();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].headers['x-aistudio-account'], 'account-a');

      serverRequests = [];
      const viaRequest = await loader.fetch(new Request(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AIStudio-Account': 'account-c' },
        body: JSON.stringify({ model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] })
      }));
      assert.equal(viaRequest.status, 200);
      assert.equal(chatHits()[0].headers['x-aistudio-account'], 'account-a');
    } finally {
      setup.remove();
    }
  });

  it('does not bind pool, unmanaged, or managed cards without a single account', async () => {
    const setup = standInSetup('managed-key');
    try {
      const cases = [
        { managed: true, accounts: ['account-a', 'account-b'] },
        { managed: true },
        { managed: false, account: 'account-a' }
      ];
      for (const metadata of cases) {
        serverRequests = [];
        const loader = await loaderFor(metadata);
        const res = await chat(loader, {
          model: 'gemini-4-argon',
          messages: [{ role: 'user', content: 'hi' }]
        }, { 'X-AIStudio-Account': 'account-c' });
        assert.equal(res.status, 200, JSON.stringify(metadata));
        const sent = chatHits();
        assert.equal(sent.length, 1, JSON.stringify(metadata));
        assert.equal(sent[0].headers['x-aistudio-account'], undefined, JSON.stringify(metadata));
        assert.equal(cooldownHits(), 0, 'pool and unmanaged cards skip the per-account cooldown gate');
      }
    } finally {
      setup.remove();
    }
  });

  it('matches single-model, account-wide, search, and ignores build-channel cooldowns', () => {
    const now = Date.parse('2026-12-29T04:00:00Z');
    const until = new Date(now + 60_000).toISOString();
    const rows = [
      { account_id: 'account-a', channel: 'playground', model_id: 'gemini-4-argon', scope: 'gemini-4-argon', until },
      { account_id: 'account-a', channel: 'build', model_id: 'gemini-4-argon', scope: 'build:gemini-4-argon', until },
      { account_id: 'account-a', channel: 'search', model_id: 'search', scope: 'search', until },
      { account_id: 'account-b', channel: 'playground', model_id: '*', scope: '*', until }
    ];
    const wide = [
      ...rows,
      { account_id: 'account-a', channel: 'playground', model_id: 'gemini-3-flash', scope: '*', until }
    ];
    assert.equal(matchStudioCooldown(wide, 'account-a', 'gemini-3-flash', false, now).kind, 'account');
    assert.equal(matchStudioCooldown(rows, 'account-a', 'gemini-4-argon', false, now).kind, 'model');
    assert.equal(matchStudioCooldown(rows, 'account-a', 'gemini-4-hydrogen', false, now), null);
    assert.equal(matchStudioCooldown(rows, 'account-a', 'gemini-4-hydrogen', true, now).kind, 'search');
    assert.equal(matchStudioCooldown(
      [{ account_id: 'account-a', channel: 'build', model_id: 'gemini-4-argon', until }],
      'account-a', 'gemini-4-argon', false, now
    ), null);
    assert.equal(matchStudioCooldown(rows, 'account-a', 'gemini-4-argon', false, now + 120_000), null);
    assert.equal(boundStudioAccount({ metadata: { managed: true, account: ' account-a ' } }), 'account-a');
    assert.equal(boundStudioAccount({ metadata: { managed: true, accounts: ['account-a'] } }), '');
    assert.equal(studioSearchEnabled('gemini-4-argon-search', {}), true);
    assert.equal(studioSearchEnabled('gemini-4-argon-search(high)', {}), true);
    assert.equal(studioSearchEnabled('models/gemini-4-argon-search', {}), true);
    assert.equal(studioSearchEnabled('gemini-4-argon', { tools: [{ type: 'web_search' }] }), true);
    assert.equal(studioSearchEnabled('gemini-4-argon', { tools: [{ googleSearch: {} }] }), true);
    assert.equal(studioSearchEnabled('gemini-4-argon', { tools: [{ googleSearchRetrieval: {} }] }), true);
    assert.equal(studioSearchEnabled('gemini-4-argon', { web_search_options: {} }), true);
    assert.equal(studioSearchEnabled('gemini-4-argon', { tools: [{ type: 'function', function: { name: 'read' } }] }), false);
    assert.equal(studioCooldownModelId('models/gemini-4-neon-search(high)'), 'gemini-4-neon');
    const neonUntil = until;
    const neonCooling = [{
      account_id: 'account-a', channel: 'playground', model_id: 'gemini-4-neon', scope: 'gemini-4-neon', until: neonUntil
    }];
    assert.equal(matchStudioCooldown(neonCooling, 'account-a', 'gemini-4-neon-search', true, now).kind, 'model');
    assert.equal(matchStudioCooldown(neonCooling, 'account-a', 'models/gemini-4-neon', false, now).kind, 'model');
    assert.equal(matchStudioCooldown(neonCooling, 'account-a', 'gemini-4-neon(high)', false, now).kind, 'model');
  });

  it('blocks -search aliases and models/ prefixes when the base model is cooling', async () => {
    const setup = standInSetup('managed-key');
    const until = new Date(Date.now() + 120_000).toISOString();
    try {
      cooldownHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          cooldowns: [{
            account_id: 'account-a',
            channel: 'playground',
            model_id: 'gemini-4-neon',
            scope: 'gemini-4-neon',
            until
          }]
        }));
      };
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      for (const model of ['gemini-4-neon-search', 'models/gemini-4-neon', 'gemini-4-neon(high)']) {
        const blocked = await chat(loader, {
          model,
          messages: [{ role: 'user', content: 'hi' }]
        });
        assert.equal(blocked.status, 429, model);
        const body = await blocked.json();
        assert.equal(body.error.type, 'quota_exceeded');
        assert.match(body.error.message, /for this model/);
      }
      assert.equal(chatHits().length, 0);
    } finally {
      setup.remove();
    }
  });

  it('formats model-scoped and account-wide 429s for Magpie routing', async () => {
    const now = Date.parse('2026-12-29T04:00:00Z');
    const until = now + 90_000;
    const modelRes = studioCooldownResponse({ until, kind: 'model' }, 'gemini-4-argon', now);
    assert.equal(modelRes.status, 429);
    assert.equal(modelRes.headers.get('retry-after'), '90');
    const modelBody = await modelRes.json();
    assert.equal(modelBody.error.type, 'quota_exceeded');
    assert.equal(modelBody.error.code, 'quota_exceeded');
    assert.equal(modelBody.error.resets_at, Math.ceil(until / 1000));
    assert.equal(modelBody.error.resets_in_seconds, 90);
    assert.match(modelBody.error.message, /for this model/);
    assert.match(modelBody.error.message, /switch to other models/i);
    assert.match(modelBody.error.message, /gemini-4-argon/);
    assert.match(modelBody.error.message, /resets at 2026-12-29 12:01:30 \(UTC\+8\),/);
    assert.doesNotMatch(modelBody.error.message, /rate_limit_exceeded/);

    const accountRes = studioCooldownResponse({ until, kind: 'account' }, 'gemini-4-argon', now);
    const accountBody = await accountRes.json();
    assert.equal(accountRes.headers.get('retry-after'), '90');
    assert.equal(accountBody.error.type, 'quota_exceeded');
    assert.equal(accountBody.error.code, 'quota_exceeded');
    assert.doesNotMatch(accountBody.error.message, /for this model/);
    assert.doesNotMatch(accountBody.error.message, /switch to other models/i);
    assert.doesNotMatch(accountBody.error.message, /gemini-4-argon/);
    assert.match(accountBody.error.message, /resets at 2026-12-29 12:01:30 \(UTC\+8\),/);
  });

  it('returns a local 429 for a cooling model and does not call chat completions', async () => {
    const setup = standInSetup('managed-key');
    const until = new Date(Date.now() + 120_000).toISOString();
    try {
      cooldownHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          cooldowns: [{
            account_id: 'account-a',
            channel: 'playground',
            model_id: 'gemini-4-argon',
            scope: 'gemini-4-argon',
            until
          }]
        }));
      };
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const blocked = await chat(loader, {
        model: 'gemini-4-argon',
        messages: [{ role: 'user', content: 'hi' }]
      });
      assert.equal(blocked.status, 429);
      assert.ok(blocked.headers.get('retry-after'));
      const body = await blocked.json();
      assert.equal(body.error.type, 'quota_exceeded');
      assert.match(body.error.message, /for this model/);
      assert.equal(chatHits().length, 0);

      const other = await chat(loader, {
        model: 'gemini-3-flash',
        messages: [{ role: 'user', content: 'hi' }]
      });
      assert.equal(other.status, 200);
      assert.equal(chatHits().length, 1);
      assert.equal(chatHits()[0].headers['x-aistudio-account'], 'account-a');
    } finally {
      setup.remove();
    }
  });

  it('holds the whole account on a * cooldown and search only for search requests', async () => {
    const setup = standInSetup('managed-key');
    const until = new Date(Date.now() + 120_000).toISOString();
    try {
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      cooldownHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          cooldowns: [{ account_id: 'account-a', channel: 'playground', model_id: 'gemini-4-argon', scope: '*', until }]
        }));
      };
      const wide = await chat(loader, {
        model: 'gemini-3-flash',
        messages: [{ role: 'user', content: 'hi' }]
      });
      assert.equal(wide.status, 429);
      const wideBody = await wide.json();
      assert.doesNotMatch(wideBody.error.message, /switch to other models/i);
      assert.equal(chatHits().length, 0);

      resetStudioCooldowns();
      cooldownHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          cooldowns: [{ account_id: 'account-a', channel: 'search', model_id: 'search', scope: 'search', until }]
        }));
      };
      const plain = await chat(loader, {
        model: 'gemini-4-argon',
        messages: [{ role: 'user', content: 'hi' }]
      });
      assert.equal(plain.status, 200);
      const searched = await chat(loader, {
        model: 'gemini-4-argon',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [{ type: 'web_search' }]
      });
      assert.equal(searched.status, 429);
      assert.equal(chatHits().length, 1);
    } finally {
      setup.remove();
    }
  });

  it('gates Gemini image generateContent the same way as chat', async () => {
    const setup = standInSetup('managed-key');
    const until = new Date(Date.now() + 120_000).toISOString();
    try {
      cooldownHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          cooldowns: [{
            account_id: 'account-a',
            model_id: 'gemini-2.5-flash-image',
            scope: 'gemini-2.5-flash-image',
            until
          }]
        }));
      };
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const blocked = await loader.fetch(`${serverURL}/models/gemini-2.5-flash-image:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'draw a cat' }] }] })
      });
      assert.equal(blocked.status, 429);
      assert.equal(serverRequests.filter(r => r.url === '/v1beta/models/gemini-2.5-flash-image:generateContent').length, 0);

      resetStudioCooldowns();
      cooldownHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({ cooldowns: [] }));
      };
      const drawn = await loader.fetch(`${serverURL}/models/gemini-2.5-flash-image:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-AIStudio-Account': 'account-c' },
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'draw a cat' }] }] })
      });
      assert.equal(drawn.status, 200);
      const sent = serverRequests.filter(r => r.url === '/v1beta/models/gemini-2.5-flash-image:generateContent');
      assert.equal(sent.length, 1);
      assert.equal(sent[0].headers['x-aistudio-account'], 'account-a');
    } finally {
      setup.remove();
    }
  });

  it('caches /api/cooldowns, shares one in-flight read, and refetches after the TTL', async () => {
    const setup = standInSetup('managed-key');
    try {
      let reads = 0;
      cooldownHandler = (_req, res) => {
        reads += 1;
        setTimeout(() => {
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({ cooldowns: [] }));
        }, 40);
      };
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const body = { model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] };
      const [a, b] = await Promise.all([chat(loader, body), chat(loader, body)]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      assert.equal(reads, 1, 'concurrent chats share one /api/cooldowns read');

      const cached = await chat(loader, body);
      assert.equal(cached.status, 200);
      assert.equal(reads, 1, 'a later chat within the TTL reuses the cache');

      await new Promise(resolve => setTimeout(resolve, STUDIO_COOLDOWN_TTL_MS + 50));
      const refreshed = await chat(loader, body);
      assert.equal(refreshed.status, 200);
      assert.equal(reads, 2, 'the cache expires after the TTL');
    } finally {
      setup.remove();
    }
  });

  it('invalidates the cooldown cache when the service returns 429', async () => {
    const setup = standInSetup('managed-key');
    try {
      let reads = 0;
      cooldownHandler = (_req, res) => {
        reads += 1;
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({ cooldowns: [] }));
      };
      chatHandler = (_req, res) => {
        res.writeHead(429, jsonHeaders);
        res.end(JSON.stringify({ error: { message: 'quota', type: 'quota_exceeded' } }));
      };
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const body = { model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] };
      const first = await chat(loader, body);
      assert.equal(first.status, 429);
      assert.equal(reads, 1);
      chatHandler = null;
      const second = await chat(loader, body);
      assert.equal(second.status, 200);
      assert.equal(reads, 2, 'an upstream 429 drops the cache so the next chat re-reads cooldowns');
    } finally {
      setup.remove();
    }
  });

  it('does not restore a stale cooldown cache after a 429 during an in-flight read', async () => {
    const setup = standInSetup('managed-key');
    try {
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const body = { model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] };
      const warm = await chat(loader, body);
      assert.equal(warm.status, 200);

      let reads = 0;
      cooldownHandler = (_req, res) => {
        reads += 1;
        setTimeout(() => {
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({ cooldowns: [] }));
        }, 80);
      };
      chatHandler = (_req, res) => {
        setTimeout(() => {
          res.writeHead(429, jsonHeaders);
          res.end(JSON.stringify({ error: { message: 'quota', type: 'quota_exceeded' } }));
        }, STUDIO_COOLDOWN_TTL_MS + 80);
      };

      const slow = chat(loader, body);
      await new Promise(resolve => setTimeout(resolve, STUDIO_COOLDOWN_TTL_MS + 20));
      const overlapping = chat(loader, body);
      const first = await slow;
      assert.equal(first.status, 429);
      chatHandler = (_req, res) => {
        res.writeHead(200, jsonHeaders);
        res.end(JSON.stringify({
          id: 'chatcmpl_test',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
        }));
      };
      await overlapping;
      const readsAfterInvalidate = reads;
      const next = await chat(loader, body);
      assert.equal(next.status, 200);
      assert.ok(reads > readsAfterInvalidate, 'the in-flight snapshot must not refill the cache after a 429');
    } finally {
      setup.remove();
    }
  });

  it('does not fail-open concurrent chats when the first caller aborts the shared cooldown read', async () => {
    const setup = standInSetup('managed-key');
    const until = new Date(Date.now() + 120_000).toISOString();
    try {
      cooldownHandler = (_req, res) => {
        setTimeout(() => {
          res.writeHead(200, jsonHeaders);
          res.end(JSON.stringify({
            cooldowns: [{
              account_id: 'account-a',
              channel: 'playground',
              model_id: 'gemini-4-argon',
              scope: 'gemini-4-argon',
              until
            }]
          }));
        }, 120);
      };
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const body = { model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] };
      const controller = new AbortController();
      const first = loader.fetch(`${serverURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const second = chat(loader, body);
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(first, err => err?.name === 'AbortError' || /abort/i.test(String(err?.message || err)));
      const blocked = await second;
      assert.equal(blocked.status, 429);
      assert.equal(chatHits().length, 0);
    } finally {
      setup.remove();
    }
  });

  it('fails open when /api/cooldowns errors or times out', async () => {
    const setup = standInSetup('managed-key');
    try {
      const loader = await loaderFor({ managed: true, account: 'account-a' });
      const body = { model: 'gemini-4-argon', messages: [{ role: 'user', content: 'hi' }] };

      cooldownHandler = (_req, res) => {
        res.writeHead(500, jsonHeaders);
        res.end('{}');
      };
      const errored = await chat(loader, body);
      assert.equal(errored.status, 200);
      assert.equal(chatHits().length, 1);

      resetStudioCooldowns();
      serverRequests = [];
      cooldownHandler = () => {};
      const timedOut = await chat(loader, body);
      assert.equal(timedOut.status, 200);
      assert.equal(chatHits().length, 1);
    } finally {
      setup.remove();
    }
  });
});
