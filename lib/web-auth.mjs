import { normalizeBaseURL } from './backend.mjs';
import { ensureBackend, localBackend } from './native.mjs';
import {
  parseSignInPaste,
  parseAuthuser,
  importCookie,
  syncImportedAccountIdentity,
  validateProxyURL,
  dynamicAskPrompts,
  apiKeyPrompt,
  extractApiKey
} from './setup.mjs';
import { poolChoices, poolAccounts, accountEmail } from './usage.mjs';
import { dockerProxyHint } from './proc.mjs';
import { t, labelFields, messageFields } from './i18n.mjs';

const GEMINI_URL = 'https://gemini.google.com/app';

// Saved macOS Task sign-ins predate removal of the native bridge. Reject them here so their
// local key is not sent to the Gemini Web backend.
export function retiredTask(auth) {
  return auth?.type === 'api' && auth.metadata?.mode === 'task';
}

export function retiredTaskError() {
  return Object.assign(new Error(t(
    'The macOS native Task sign-in is retired. Sign in with Gemini Web instead.',
    'macOS 原生 Task 已停用，请改用 Gemini Web 登录'
  )), { signIn: 'expired' });
}

// The backend keeps the session alive by rotating its cookies, which signs the browser it came
// from out of Google. A private window that is closed afterwards gives the backend a session of
// its own.
export function cookieSteps(loginURL, quick) {
  const indexStep = quick
    ? t(
      'For more than one account, paste the cookie together with the index from the address bar. When the address is /u/4/app, paste {"cookie":"…","authuser":4}. A cookie pasted on its own uses 0. A private window may use a different index from a normal window.',
      '多账号请把 cookie 和地址栏里的索引一起粘贴，例如地址是 /u/4/app 时粘贴 {"cookie":"…","authuser":4}；只粘贴 cookie 原文则按 0。无痕窗口中的索引可能和普通窗口不同。'
    )
    : t(
      'Check that this window\'s account index matches the one you just entered. A private window may use a different index from a normal window. If the address is /u/4/app, enter 4. If it is wrong, cancel and sign in again.',
      '确认这个窗口的目标账号索引与刚才填写的一致；无痕窗口中的索引可能和普通窗口不同。如地址是 /u/4/app，应填 4；填错请取消并重新登录。'
    );
  const pasteStep = quick
    ? t(
      '4. Find the cookie line and copy its full value (it must include OSID; copy it from a gemini.google.com request, not an export from a google.com page). For one account, paste that value. For more than one, paste {"cookie":"<that value>","authuser":N}',
      '4. 找到 cookie 那一行并复制它的完整值（必须含 OSID；从 gemini.google.com 的请求复制，不要从 google.com 页面导出）。单账号直接粘贴该值；多账号粘贴 {"cookie":"<该值>","authuser":N}'
    )
    : t(
      '4. Find the cookie line and copy its full value (it must include OSID; copy it from a gemini.google.com request, not an export from a google.com page), then paste it below',
      '4. 找到 cookie 那一行，复制它的完整值（必须含 OSID；从 gemini.google.com 的请求复制，不要从 google.com 页面导出），粘贴到下面'
    );
  return [
    t(
      'Use a private / incognito window (Firefox recommended), not the window where you normally stay signed in to Google. The backend refreshes this sign-in on a timer, and sharing it with your browser gets you signed out of Google.',
      '请用浏览器的无痕 / 隐私窗口（推荐 Firefox），不要用你平时登录着 Google 的窗口：后端会定时刷新这份登录，和浏览器共用会被 Google 踢出登录。'
    ),
    t(
      `1. Open ${loginURL} in that private window and sign in to the Google account you want to use`,
      `1. 在无痕窗口打开 ${loginURL} 并登录要使用的 Google 账号`
    ),
    indexStep,
    t(
      '2. Press F12 (⌥⌘I on macOS) to open developer tools, switch to the Network panel, and reload the page',
      '2. 按 F12（macOS 按 ⌥⌘I）打开开发者工具，切到 Network（网络）面板，刷新页面'
    ),
    t(
      '3. Click any gemini.google.com request in the list → Headers → Request Headers',
      '3. 点列表里任意一个 gemini.google.com 的请求 → Headers（标头）→ Request Headers（请求标头）'
    ),
    pasteStep,
    t(
      '5. Close the private window directly. Do not click Sign out (signing out invalidates this Cookie)',
      '5. 直接关掉无痕窗口，不要点「退出登录」（退出会让这份 Cookie 失效）'
    ),
    t(
      'The Cookie stays in the Gemini Web backend on this computer. It is not sent anywhere else.',
      'Cookie 只保存在本机的 Gemini Web 后端里，不会发到别处。'
    )
  ].join('\n');
}

// signInFor is the Magpie sign-in for one account of the local backend's pool: the backend's
// key, with the account's id for its usage card and its Google email, which names the card and
// keeps each Google account a sign-in of its own (Magpie takes two sign-ins with one email for
// one account, and two with neither for one when their key is the same). The account is the
// pool's own entry (see poolAccounts), which says the way out to read the email by; without
// one the email isn't read.
export async function signInFor(local, account) {
  const email = account.email || await accountEmail(account).catch(() => undefined);
  return {
    type: 'success',
    key: local.apiKey,
    metadata: {
      baseURL: local.baseURL, account: account.id, ...(email ? { email } : {}),
      // The account index (/u/N) the email is for; usage takes the email only while it holds.
      ...(email && account.authuser > 0 ? { authuser: account.authuser } : {})
    }
  };
}

export function createAuthMethods({ input, opts, inContainer }) {
  const proxyPrompt = {
    type: 'text',
    key: 'proxy',
    ...(inContainer
      ? messageFields(
        'Proxy address for reaching Google (on a container bridge network do not use 127.0.0.1; use http://host.docker.internal:<port> or the host\'s LAN IP. Leave blank if you need no proxy or one is already in the proxy pool)',
        '访问 Google 的代理地址（容器 bridge 网络勿填 127.0.0.1，请填 http://host.docker.internal:<端口> 或宿主机局域网 IP；无需代理或已在代理池配置可留空）'
      )
      : messageFields(
        'Proxy address for reaching Google (leave blank if you need no proxy or one is already in the proxy pool)',
        '访问 Google 的代理地址（无需代理或已在代理池配置可留空）'
      )),
    placeholder: opts.proxy || (inContainer ? 'http://host.docker.internal:7890' : 'http://127.0.0.1:7890'),
    validate: value => {
      try {
        validateProxyURL(value);
      } catch (e) {
        return e.message;
      }
    }
  };

  const authuserPrompt = {
    type: 'text',
    key: 'authuser',
    ...messageFields(
      'Google account index (the N in /u/N/app in the same window you copied the Cookie from; leave blank for 0 on a single account; a private window may differ)',
      'Google 账号索引（复制 Cookie 的同一窗口中 /u/N/app 的 N；单账号留空为 0，无痕窗口可能不同）'
    ),
    placeholder: '0',
    validate: value => {
      try {
        parseAuthuser(value);
      } catch (e) {
        return e.message;
      }
    }
  };

  return [{
    type: 'oauth',
    ...labelFields('Set up local Gemini Web (recommended)', '一键配置本地 Gemini Web（推荐）'),
    // quickSignIn asks nothing before the cookie: the proxy comes from the options, the
    // environment or the pool, and the account index from the paste (else 0).
    prompts: opts.quickSignIn ? [] : [proxyPrompt, authuserPrompt],
    ask(inputs) {
      if (opts.quickSignIn) return null;
      if (!inputs || !('proxy' in inputs)) return proxyPrompt;
      return 'authuser' in inputs ? null : authuserPrompt;
    },
    // Installs and starts the pinned backend while the user copies the Gemini cookie; the
    // callback then waits for it, configures its proxy pool when a proxy URL is given, and
    // imports the cookie (importCookie checks the backend can bind the account to a proxy).
    // The result carries the backend's own API key, so Magpie saves an API-key sign-in,
    // one for each Google account (see signInFor).
    async authorize(inputs) {
      const proxy = validateProxyURL(inputs?.proxy || opts.proxy || '');
      const answered = inputs?.authuser !== undefined && inputs?.authuser !== null && String(inputs.authuser).trim() !== '';
      const asked = parseAuthuser(inputs?.authuser);
      const loginURL = asked ? `https://gemini.google.com/u/${asked}/app` : GEMINI_URL;
      const ready = ensureBackend({ proxy });
      ready.catch(() => {});
      const proxyHint = dockerProxyHint(proxy, { container: inContainer });
      return {
        // An empty url keeps Magpie from opening a browser (openBrowser: false).
        url: opts.openBrowser ? loginURL : '',
        method: 'code',
        instructions: cookieSteps(loginURL, opts.quickSignIn) + (proxyHint ? t(`\n\nNote: ${proxyHint}`, `\n\n注意：${proxyHint}`) : ''),
        async callback(code) {
          let local, pasted, added, authuser = asked;
          try {
            pasted = parseSignInPaste(code);
            if (pasted.authuser !== undefined) {
              if (answered && pasted.authuser !== asked) {
                throw new Error(t(
                  `The pasted account index is ${pasted.authuser}, which does not match the ${asked} you entered. Check the window you copied the Cookie from, then sign in again.`,
                  `粘贴内容里的账号索引是 ${pasted.authuser}，和刚才填写的 ${asked} 不一致：请确认复制 Cookie 的窗口后重新登录`
                ));
              }
              authuser = pasted.authuser;
            }
            local = await ready;
            const existingAccounts = await poolAccounts().catch(() => []);
            added = await importCookie(local, pasted.cookie, {
              authuser,
              ...(proxy ? { proxy } : {}),
              deduplicate: true,
              existingAccounts
            });
          } catch (err) {
            const hint = dockerProxyHint(proxy, { container: inContainer });
            return { type: 'failed', error: hint ? `${err.message}\n${hint}` : err.message };
          }
          const account = (await poolAccounts().catch(() => [])).find(a => a.id === added.id);
          const signIn = await signInFor(local, account || { id: added.id });
          if (signIn.metadata?.email) {
            await syncImportedAccountIdentity(local, added.id, signIn.metadata.email).catch(() => {});
          }
          return signIn;
        }
      };
    }
  }, {
    type: 'api',
    ...labelFields('Connect an existing backend (custom address + API key)', '连接已有后端（自定义地址 + API key）'),
    placeholder: 'Backend API key (not a Google cookie)',
    prompts: [{
      type: 'text',
      key: 'baseURL',
      ...messageFields('Backend OpenAI base URL (blank: plugin default)', '后端的 OpenAI 地址（留空则用插件默认值）'),
      placeholder: opts.baseURL,
      validate: value => {
        try {
          normalizeBaseURL(value || opts.baseURL, opts);
        } catch (e) {
          return e.message;
        }
      }
    }, apiKeyPrompt('Backend API key', 'Backend API key (not a Google cookie)', { zh: '后端 API 密钥' })],
    // Magpie stores raw prompt inputs as metadata unless authorize returns its own;
    // write the resolved URL so a blank answer doesn't persist as baseURL: "".
    // A host that still collects the key itself omits `key`; return metadata only then.
    authorize: async inputs => {
      let key;
      let baseURL;
      try {
        key = extractApiKey(inputs);
        baseURL = normalizeBaseURL(inputs?.baseURL || opts.baseURL, opts);
      } catch (err) {
        return { type: 'failed', error: err.message };
      }
      return {
        type: 'success',
        ...(key === undefined ? {} : { key }),
        metadata: { baseURL }
      };
    }
  }, {
    type: 'oauth',
    ...labelFields('Add a Google account already in the local backend', '添加本地后端里已有的 Google 账号'),
    // ask() lists the pool as it is now. The static prompt only keeps prompts non-empty
    // for Magpie, and does not share the account key Agent2API would then drop.
    prompts: dynamicAskPrompts(input, messageFields('Choose a Google account', '选择 Google 账号')),
    async ask(inputs) {
      if (inputs?.account) return null;
      if (!localBackend()) throw new Error(t(
        'There is no local backend yet. Set up local Gemini Web first.',
        '还没有本地后端：请先用「一键配置本地 Gemini Web」'
      ));
      const choices = await poolChoices();
      if (!choices.length) throw new Error(t(
        'The local backend has no enabled Google account.',
        '本地后端里没有启用的 Google 账号'
      ));
      return {
        type: 'select',
        key: 'account',
        ...messageFields('Choose a Google account', '选择 Google 账号'),
        placeholder: '',
        options: choices.map(c => ({ label: c.label, value: String(c.id), hint: c.hint }))
      };
    },
    async authorize(inputs) {
      const local = localBackend();
      if (!local) throw new Error(t(
        'There is no local backend yet. Set up local Gemini Web first.',
        '还没有本地后端：请先用「一键配置本地 Gemini Web」'
      ));
      const id = Number(inputs?.account);
      const chosen = (await poolChoices()).find(c => c.id === id);
      if (!chosen) throw new Error(t(
        `The local backend has no enabled account #${inputs?.account}`,
        `本地后端里没有启用的账号 #${inputs?.account}`
      ));
      return {
        url: '',
        method: 'auto',
        instructions: '',
        callback: async () => signInFor(local, chosen)
      };
    }
  }];
}
