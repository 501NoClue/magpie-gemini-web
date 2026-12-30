import { normalizeBaseURL } from '../backend.mjs';
import { openProgressPage } from '../studio-page.mjs';
import { openStudioConnect } from '../studio-connect.mjs';
import { watchStudioUpdates } from '../studio-updates.mjs';
import { supportsOfficialStudio, unsupportedStudioMessage } from '../studio-upstream.mjs';
import { dockerProxyHint } from '../proc.mjs';
import { parseAuthuser, dynamicAskPrompts, apiKeyPrompt, extractApiKey } from '../setup.mjs';
import { t, isChinese, labelFields, messageFields, hintFields, textFor, currentLocale } from '../i18n.mjs';
import { studioDataDir } from './fs-util.mjs';
import {
  localStudio,
  readStudioConfig,
  readStudioEnv,
  validateStudioBinary,
  normalizeStudioProxy,
  downloadProxy,
  redactProxy
} from './config.mjs';
import { studioAccounts, studioProxy, checkStudioHealth } from './admin.mjs';
import { studioLogin, studioImportCookie, parseStudioCookiePaste, camoufoxState } from './accounts-api.mjs';
import { setupStep, useStudioBinary } from './install.mjs';
import { ensureStudio as ensureStudioBackend } from './lifecycle.mjs';
import { labelOf, stateHint } from './account-state.mjs';
import { accountGroupEmail, orderAccounts, proxyLine } from './usage.mjs';
import { magpieStudioAccountHint } from './magpie-proxy.mjs';
import { studioCookieImportProxy, magpieOwnsStudioProxy, applyMagpieStudioProxy } from './proxy-sync.mjs';

// Magpie waits 10 minutes for a sign-in once authorize returns (signInTimeout), downloads and the
// login window included, and doesn't stop the callback when it gives up: the callback ends a
// little before, saying so, and the service's login window closes with its request.
export const SIGN_IN_BUDGET_MS = 10 * 60 * 1000 - 20 * 1000;
// How long the question which account to sign in waits for the service to start: Magpie gives
// the question a minute, with nothing on screen. A start that takes longer (an update to
// download) goes on behind a new account's sign-in, whose progress page shows it.
const ASK_WAIT_MS = 15 * 1000;
// Agent2API bounds method.ask at 10s and closes that RPC's fetch context when it returns.
// A start left running there keeps failing after the close, and the connect page joins the same
// shared promise. The shorter cap only covers listing accounts on a service that is already up.
const AGENT2API_ASK_WAIT_MS = 8 * 1000;
const STUDIO_CHAT_URL = 'https://aistudio.google.com/prompts/new_chat';
// A progress page stays up this long after its sign-in ends, to say how it ended.
const PAGE_LINGER_MS = 2 * 60 * 1000;
// The choice of a new account among the local service's (whose ids are emails, so none is this)
const NEW_ACCOUNT = '+new';

const ADD_ACCOUNT = ['Add an account and connect (recommended)', '添加账号并连接（推荐）'];
const COOKIE_DESKTOP = ['Sign in by pasting a Cookie (for headless / remote environments)', '通过粘贴 Cookie 登录（无头 / 远程环境适用）'];
const COOKIE_CONTAINER = ['Paste a Cookie (recommended for Docker / remote servers)', '粘贴 Cookie 无头登录（Docker / 远程服务器推荐）'];

export async function ensureStudio(options) {
  const resolved = { ...options, dataDir: options.dataDir || studioDataDir() };
  try { return await ensureStudioBackend(resolved); }
  finally { watchStudioUpdates(resolved); }
}

function lateMessage() {
  return t(
    'Magpie stopped waiting after 10 minutes. Anything already downloaded is kept, and signing in again continues from there.',
    '超过了 Magpie 等登录的 10 分钟。已经下载的部分会保留，再登录一次会接着来。'
  );
}

function loginWindowText() {
  return t(
    'The first sign-in downloads the Camoufox browser used for login (about 1.3 GB). The window can take a few minutes to appear, and nothing here changes while that happens.\nThe sign-in window is separate from the browser you normally use. Magpie waits at most 10 minutes (the download counts). Sign in promptly; you can close the sign-in window when you are done.',
    '第一次登录要先下载登录用的浏览器 Camoufox（约 1.3 GB），可能要等几分钟窗口才出现，期间这里没有变化，请耐心等待。\n登录窗口是独立的，不影响你平时用的浏览器。Magpie 最多等 10 分钟（下载的时间也算在内），请尽快在窗口里登录；完成后可以关掉登录窗口。'
  );
}

function loginSteps() {
  const windowText = loginWindowText();
  return isChinese()
    ? `${windowText}\n想加更多 Google 账号，再来一次即可，每个账号一张卡片。`
    : `${windowText}\nTo add another Google account, do this again. Each account gets its own card.`;
}

function studioCookieSteps(loginURL) {
  return t(
    `1. Open Google AI Studio in your own browser and finish signing in:\n${loginURL}\n2. Open developer tools (F12) → Network, filter for aistudio.google.com or reload the page\n3. Select any request to aistudio.google.com → Request Headers → copy the full cookie line (do not copy entries one by one from the Application panel). A Cookie-Editor JSON export or Netscape cookies.txt also works\n4. Paste it here and submit. The plugin checks it headlessly through the local AIStudio2API and saves the account (no 127.0.0.1 browser page, and no 1.3 GB Camoufox download)`,
    `1. 用自己的浏览器打开 Google AI Studio 并完成登录：\n${loginURL}\n2. 打开开发者工具（F12）→ Network（网络），筛选 aistudio.google.com 或刷新页面\n3. 选中任意发往 aistudio.google.com 的请求 → Request Headers → 复制 cookie 一行的完整值（不要从 Application 面板逐条复制）；也可粘贴 Cookie-Editor 导出的 JSON 或 Netscape cookies.txt\n4. 回到此处粘贴并提交；插件会通过本地 AIStudio2API 无头校验并写入账号（无需打开 127.0.0.1 浏览器页面，也无需下载 1.3 GB Camoufox）`
  );
}

function setupProxyHint() {
  return t(
    'If GitHub cannot be reached, set a proxy in the plugin option studio.proxy or the AI_STUDIO_PROXY environment variable, then sign in again.',
    '连不上 GitHub 时，请先在插件选项 studio.proxy 或环境变量 AI_STUDIO_PROXY 里设置代理，再重新登录。'
  );
}

function pageLine() {
  return t(
    'Download and sign-in progress is on the browser page that just opened. If it did not open, copy the link below into a browser.',
    '下载和登录的进度显示在刚打开的浏览器页面里；没有自动打开的话，把下面的链接复制到浏览器里打开。'
  );
}

// TooLate is a deadline passing before what was waited for (byDeadline).
class TooLate extends Error {}

// byDeadline is work, or a TooLate when deadline (ms since the epoch) passes first; the work goes
// on behind it.
function byDeadline(work, deadline) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new TooLate()), Math.max(0, deadline - Date.now()));
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// failedWhy is why a sign-in failed, as its error says it: LATE once its deadline has passed (a
// request or login task cut off by it fails with a timeout/abort of its own).
function failedWhy(err, deadline) {
  return err instanceof TooLate || err?.timedOut || Date.now() >= deadline ? lateMessage() : err.message;
}

// accountSignIn is the Magpie sign-in for one Google account of the local service: the service's
// key, with the account's id for its usage card and its email (the account's label, or its id,
// which upstream makes the lowercased email), which names the card and keeps each account a
// sign-in of its own, as Gemini Web's are. Forwarding then sends X-AIStudio-Account so the
// service uses that account, and a cooling model is refused here instead of being served by
// another account in the pool.
function accountSignIn(local, account) {
  return {
    type: 'success',
    key: local.apiKey,
    metadata: { mode: 'studio', managed: true, baseURL: local.baseURL, account: account.id, email: labelOf(account) }
  };
}

// accountQuestion is the sign-in's question which Google account to sign in (opts the plugin's):
// a new one, or one the local service has. null when there is nothing to ask: no service set up,
// no account in it, or a service not up within waitMs. deferUntilUp (Agent2API) returns at once
// when the service is not already up, and does not start it: that host closes the ask() fetch
// context when the fields RPC returns, so a shared start begun here fails and the connect page
// joins the failure. The sign-in request starts the service in its own context.
export async function accountQuestion(opts, waitMs = ASK_WAIT_MS, browserOnly = false, deferUntilUp = false) {
  const local = localStudio(opts);
  if (!local && !supportsOfficialStudio()) throw new Error(unsupportedStudioMessage());
  if (!local) return null;
  const deadline = Date.now() + waitMs;
  async function listedAccounts() {
    let env = {};
    try {
      env = readStudioEnv(local.dataDir);
    } catch {}
    const routingStrategy = (env.ROUTING_STRATEGY || '').trim().toLowerCase();
    const accountOrder = routingStrategy === 'round-robin' ? '' : (env.ACCOUNT_ORDER || opts?.accountOrder || '');
    const accounts = orderAccounts(await studioAccounts({ ...opts, local }), accountOrder);
    if (!accounts.length) return null;
    return {
      type: 'select',
      key: 'account',
      ...messageFields('Choose a Google account', '选择 Google 账号'),
      placeholder: '',
      options: [
        {
          ...labelFields('Add a new Google account', '添加新的 Google 账号'),
          value: NEW_ACCOUNT,
          ...hintFields(
            browserOnly ? 'Opens a sign-in window' : 'Import from Chrome or a Cookie, or sign in with the browser',
            browserOnly ? '打开登录窗口' : '导入 Chrome / Cookie，或浏览器登录'
          )
        },
        ...accounts.map(a => ({
          label: labelOf(a),
          value: a.id,
          ...(a.state === 'auth_required'
            ? hintFields(
              browserOnly ? 'Needs to sign in again: a sign-in window will open' : 'Sign in again on the account admin page',
              browserOnly ? '需要重新登录：会打开登录窗口' : '需要在账号管理页重新登录'
            )
            : stateHint(a.state))
        }))
      ]
    };
  }
  if (deferUntilUp) {
    const probe = checkStudioHealth(local, globalThis.fetch);
    let health = null;
    try {
      health = await byDeadline(probe, deadline);
    } catch (err) {
      if (err instanceof TooLate) probe.catch(() => {});
    }
    // Not up, refused, timed out, or another program on the port: ask nothing and do not
    // start. authorize starts the service while its own fetch context is still open.
    if (health?.state !== 'up') return null;
    const list = listedAccounts();
    try {
      return await byDeadline(list, deadline);
    } catch (err) {
      if (err instanceof TooLate) {
        list.catch(() => {});
        return null;
      }
      throw err;
    }
  }
  const start = ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
  try {
    await byDeadline(start, deadline);
  } catch (err) {
    if (err instanceof TooLate) {
      start.catch(() => {});
      return null;
    }
    throw err;
  }
  return listedAccounts();
}

// progressSteps is what a sign-in's progress page shows: the service set up, Camoufox downloaded,
// the login itself, and how far the one under way has got.
function progressSteps(sign, dataDir, tr = t) {
  const steps = [
    { label: tr('Prepare the local AI Studio service', '准备本地 AI Studio 服务'), state: 'done' },
    { label: tr('Prepare the Camoufox browser used for sign-in', '准备登录用的浏览器 Camoufox'), state: 'pending' },
    { label: tr('Sign in to the Google account in the window that opens', '在弹出的登录窗口里登录 Google 账号'), state: 'pending' }
  ];
  let current;
  if (sign.at === 'service') {
    current = steps[0];
    const setup = setupStep(dataDir);
    if (setup?.step === 'download') Object.assign(current, { detail: tr('Downloading from GitHub', '正在从 GitHub 下载'), received: setup.received, total: setup.total });
    else current.detail = { install: tr('Installing', '正在安装'), start: tr('Starting', '正在启动') }[setup?.step] ?? tr('Checking', '正在检查');
  } else if (sign.at === 'login') {
    const camoufox = camoufoxState(dataDir);
    if (camoufox.ready) {
      steps[1].state = 'done';
      current = steps[2];
      current.detail = tr('The sign-in window opens on its own. Sign in there, then you can close it.', '登录窗口是单独弹出的，在里面登录即可，登录完可以关掉它。');
    } else {
      current = steps[1];
      if (camoufox.unpacking) current.detail = tr('Unpacking', '正在解压');
      else Object.assign(current, { detail: tr('Downloading from GitHub (about 1.3 GB)', '正在从 GitHub 下载（约 1.3 GB）'), received: camoufox.received, total: camoufox.total });
    }
  } else {
    for (const step of steps) step.state = 'done';
  }
  if (current && sign.error) Object.assign(current, { state: 'failed', detail: tr('Did not finish', '没有完成') });
  else if (current) current.state = 'active';
  return {
    note: tr('This page only shows progress. The magpie-gemini-web plugin opened it. Google sign-in happens in a separate window.', '这个页面只显示进度，由 Magpie 的 magpie-gemini-web 插件打开；Google 登录在另外弹出的窗口里完成。'),
    steps,
    done: sign.at === 'done',
    doneText: tr('Sign-in is done. You can close this page and return to Magpie.', '登录完成了，可以关掉这个页面，回到 Magpie。'),
    error: sign.error
  };
}

// signInProgress opens a progress page for a sign-in with something to wait for that Magpie can't
// show as it goes (its card shows the instructions authorize gives, and nothing after): the
// service to set up (serviceUp false), or Camoufox to download. Magpie opens the page as the
// sign-in's url. null when there is nothing to wait for, or the page can't open; login() says the
// service is up and the login has begun, end(error) that the sign-in ended.
export async function signInProgress(serviceUp) {
  const dataDir = studioDataDir();
  if (serviceUp && camoufoxState(dataDir).ready) return null;
  const sign = { at: 'service', error: '' };
  const tr = textFor(currentLocale());
  let page;
  try {
    page = await openProgressPage(() => progressSteps(sign, dataDir, tr));
  } catch (err) {
    console.error(`[ai-studio] could not open the sign-in progress page: ${err.message}`);
    return null;
  }
  // The first end stands: a step that ends after the sign-in did changes nothing.
  let ended = false;
  return {
    url: page.url,
    login() {
      if (!ended) sign.at = 'login';
    },
    end(error) {
      if (ended) return;
      ended = true;
      if (error) sign.error = error;
      else sign.at = 'done';
      setTimeout(page.close, PAGE_LINGER_MS).unref();
    }
  };
}

export function createStudioAuthMethods(_input, opts, { inContainer }) {
  const cookiePair = inContainer ? COOKIE_CONTAINER : COOKIE_DESKTOP;
  const cookieMethodLabel = () => t(cookiePair[0], cookiePair[1]);

  const studioProxyPrompt = {
    type: 'text',
    key: 'proxy',
    ...(inContainer
      ? messageFields(
        'Proxy address for reaching Google (on a container bridge network do not use 127.0.0.1; use http://host.docker.internal:<port> or the host\'s LAN IP. Leave blank if you need no proxy or one is already set on the admin page)',
        '访问 Google 的代理地址（容器 bridge 网络勿填 127.0.0.1，请填 http://host.docker.internal:<端口> 或宿主机局域网 IP；无需代理或已在管理页配置可留空）'
      )
      : messageFields(
        'Proxy address for reaching Google (leave blank if you need no proxy or a default proxy is already set)',
        '访问 Google 的代理地址（无需代理或已配置默认代理可留空）'
      )),
    placeholder: opts.proxy || (inContainer ? 'http://host.docker.internal:7890' : 'http://127.0.0.1:7890'),
    validate: value => {
      try {
        normalizeStudioProxy(value);
      } catch (e) {
        return e.message;
      }
    }
  };
  const studioAuthuserPrompt = {
    type: 'text',
    key: 'authuser',
    ...messageFields(
      'Google account index (the N in /u/N/ in the same window you copied the Cookie from; leave blank for 0 on a single account)',
      'Google 账号索引（复制 Cookie 的同一窗口中 /u/N/ 里的 N；单账号留空为 0）'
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

  // afterLogin is the sign-in once an account is signed in. Generation may still be starting;
  // the first request waits for it, so a slow start doesn't fail a sign-in that worked (and a
  // retry doesn't open another login window for the same account).
  function afterLogin(local, account) {
    const magpieAccount = Array.isArray(account)
      ? (account.length === 1 ? (account[0].id || labelOf(account[0])) : accountGroupEmail(account))
      : (account?.id || labelOf(account) || '');
    ensureStudio({ ...opts, proxy: opts.proxy, magpieAccount }).catch(err => {
      console.error(`[ai-studio] generation did not start after sign-in: ${err.message}`);
    });
    if (Array.isArray(account)) {
      if (account.length === 1) return accountSignIn(local, account[0]);
      return {
        type: 'success', key: local.apiKey,
        metadata: { mode: 'studio', managed: true, baseURL: local.baseURL, accounts: account.map(a => a.id), email: accountGroupEmail(account) }
      };
    }
    return accountSignIn(local, account);
  }

  // proxyNote is a line on the proxy the local service goes out through, for a sign-in to show
  // before its login window opens and when it fails: a wrong proxy is the usual reason the window
  // can't reach Google, and nothing else shows it before an account is signed in.
  async function proxyNote(local) {
    if (!local) return '';
    try {
      const line = proxyLine(await studioProxy(local, opts), local);
      return t(
        `\nLocal service proxy: ${line}`,
        `\n本地服务的代理出口：${line}`
      );
    } catch {
      return '';
    }
  }

  // setupNote says a sign-in must set the service up first, which can take minutes.
  function setupNote() {
    const local = localStudio(opts);
    if (local?.backendMode === 'user') return t(
      `Starting the AIStudio2API you chose: ${local.binaryPath}. That backend prepares what browser sign-in needs.\n`,
      `正在启动你选择的 AIStudio2API：${local.binaryPath}。浏览器登录所需的组件由该后端准备。\n`
    );
    let proxy = '';
    try {
      proxy = downloadProxy(studioDataDir(), opts.proxy);
    } catch {}
    const via = proxy
      ? t(`through the proxy ${redactProxy(proxy)}`, `走代理 ${redactProxy(proxy)}`)
      : t('using Magpie\'s proxy settings', '按 Magpie 的代理设置');
    const updates = readStudioConfig(local?.dataDir || studioDataDir())?.autoUpdate === false
      ? t('updates are manual', '当前使用手动更新')
      : t('it will update later while idle', '之后会在空闲时自动更新');
    return t(
      `The local AI Studio service is not running yet. It has to start first. The first time it is not installed, the latest official release is downloaded from GitHub (${via}), ${updates}. This can take a few minutes. ${setupProxyHint()}\n`,
      `本地 AI Studio 服务还没启动：要先启动它，首次未安装时会从 GitHub 下载官方最新版（${via}），${updates}，可能要等几分钟。${setupProxyHint()}\n`
    );
  }

  // addAccount signs a new Google account in through the service's own login window, setting the
  // service up first if this is the first. Setting it up waits in the callback, after the
  // instructions show, so the sign-in doesn't sit without a word while it downloads.
  async function addAccount() {
    const installed = localStudio(opts);
    const serviceUp = !!installed && (await checkStudioHealth(installed, globalThis.fetch)).state === 'up';
    const note = serviceUp ? await proxyNote(installed) : '';
    const progress = await signInProgress(serviceUp);
    const deadline = Date.now() + SIGN_IN_BUDGET_MS;
    return {
      url: progress?.url ?? '',
      method: 'auto',
      instructions: (serviceUp ? '' : setupNote()) + (progress ? `${pageLine()}\n` : '') + loginSteps() +
        t(
          `\nIf this is Docker or a machine without a display and the sign-in window cannot open, go back and choose "${cookieMethodLabel()}" instead.`,
          `\n若部署在 Docker / 无图形界面环境无法打开登录窗口，请返回改选「${cookieMethodLabel()}」。`
        ) + note,
      async callback() {
        let local, account;
        try {
          local = await byDeadline(ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }), deadline);
          progress?.login();
          account = await studioLogin(local, null, { deadline });
          if (!account || typeof account.id !== 'string' || !account.id || account.enabled === false) {
            throw new Error('AIStudio2API did not return an enabled account');
          }
        } catch (err) {
          const why = failedWhy(err, deadline);
          const hint = local ? await proxyNote(local) : `\n${setupProxyHint()}`;
          const error = t(
            `Google sign-in did not finish: ${why}${hint}`,
            `Google 登录没有完成：${why}${hint}`
          );
          progress?.end(error);
          return { type: 'failed', error };
        }
        progress?.end();
        return afterLogin(local, account);
      }
    };
  }

  // signInAgain signs an account whose Google sign-in expired in again, in a login window.
  async function signInAgain(ready, chosen) {
    const progress = await signInProgress(true);
    const deadline = Date.now() + SIGN_IN_BUDGET_MS;
    return {
      url: progress?.url ?? '',
      method: 'auto',
      instructions: (progress ? `${pageLine()}\n` : '') + loginWindowText() + await proxyNote(ready),
      async callback() {
        let local;
        try {
          local = await byDeadline(ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }), deadline);
          progress?.login();
          const account = await studioLogin(local, chosen.id, { deadline });
          if (account?.state === 'auth_required') throw new Error(account.message || t('The account still needs to sign in again', '账号仍然需要重新登录'));
        } catch (err) {
          const why = failedWhy(err, deadline);
          const note = await proxyNote(local);
          const error = t(
            `${labelOf(chosen)} did not sign in again: ${why}${note}`,
            `${labelOf(chosen)} 没有重新登录：${why}${note}`
          );
          progress?.end(error);
          return { type: 'failed', error };
        }
        progress?.end();
        return afterLogin(local, chosen);
      }
    };
  }

  // A capable backend owns import/login and tags this page's tasks. A successful task
  // completes the managed sign-in automatically, without a second account-selection screen.
  async function manageAccounts(accountId) {
    if (!supportsOfficialStudio() && !localStudio(opts)) throw new Error(unsupportedStudioMessage());
    const tr = textFor(currentLocale());
    const page = await openStudioConnect({
      deadline: Date.now() + SIGN_IN_BUDGET_MS,
      accountId,
      prepare: () => ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true }),
      progress: () => {
        const step = setupStep(studioDataDir());
        if (step?.step === 'download') {
          const received = (step.received / 1048576).toFixed(1);
          const total = step.total ? ` / ${(step.total / 1048576).toFixed(1)} MB` : ' MB';
          return tr(`Downloading the local AI Studio service: ${received}${total}`, `正在下载本地 AI Studio 服务：${received}${total}`);
        }
        return step?.step === 'install'
          ? tr('Installing the local AI Studio service…', '正在安装本地 AI Studio 服务…')
          : tr('Preparing the local AI Studio service…', '正在准备本地 AI Studio 服务…');
      }
    });
    return {
      url: page.url,
      method: 'auto',
      instructions: (accountId
        ? tr(
          `On the account admin page, find account ${accountId} and click Re-login for that account. Then return to the connection page, choose the original account, and click "Connect to Magpie". You do not need an address, an API key, or an admin password.\n`,
          `请在账号管理页找到账号 ${accountId}，点击该账号的「重新登录」；完成后返回连接页，选择原账号并点「连接到 Magpie」。无需填写地址、API key 或管理员密码。\n`
        )
        : tr(
          'When the local service is ready, click "Open account management" on the connection page and add a Google account. Then return to the connection page, choose the account, and click "Connect to Magpie". You do not need an address, an API key, or an admin password.\n',
          '本地服务准备完成后，在连接页点「打开账号管理页」，添加 Google 账号；完成后返回连接页，选择账号并点「连接到 Magpie」。无需填写地址、API key 或管理员密码。\n'
        )) +
        tr(
          `Chrome import or pasting a Cookie can use a sign-in you already have. Browser sign-in downloads about 1.3 GB of Camoufox the first time. You can finish the download and sign-in on the account admin page, then return to connect. If this is Docker or a remote server and a 127.0.0.1 page cannot be opened, go back and choose "${cookieMethodLabel()}" to paste a Cookie directly.\n`,
          `Chrome 导入或粘贴 Cookie 可以使用已有登录状态。浏览器登录首次需下载约 1.3 GB 的 Camoufox；可先在账号管理页完成下载和登录，再返回连接。若部署在 Docker / 远程服务器打不开 127.0.0.1 页面，请返回改选「${cookieMethodLabel()}」直接粘贴 Cookie。\n`
        ) +
        tr(
          'Magpie waits at most 10 minutes this round. Timing out does not cancel a download or sign-in still running on the official admin page. When preparation finishes, start the connection again and choose the existing account.\n',
          'Magpie 本轮最多等 10 分钟，超时不会取消官方管理页的后台下载和登录；准备完成后重新发起连接并选择已有账号即可。\n'
        ) + setupProxyHint(),
      async callback() {
        try {
          const { local, accounts } = await page.start();
          return afterLogin(local, accounts);
        } catch (err) {
          return { type: 'failed', error: tr(`Google AI Studio did not finish connecting: ${err.message}`, `Google AI Studio 连接没有完成：${err.message}`) };
        }
      }
    };
  }

  // accountAsk is the account question. Agent2API must answer inside its 10s ask budget, and
  // must not keep a start alive after that RPC closes its fetch context.
  function accountAsk(inputs, browserOnly) {
    if (inputs?.account) return null;
    const hosted = _input?.project?.id === 'agent2api';
    return accountQuestion(opts, hosted ? AGENT2API_ASK_WAIT_MS : ASK_WAIT_MS, browserOnly, hosted);
  }

  const connectLabel = inContainer
    ? (supportsOfficialStudio()
      ? ['Open the connection page (this computer\'s browser must reach 127.0.0.1)', '打开连接页登录（需本机浏览器可访问 127.0.0.1）']
      : ['Add an account and connect (this platform needs your own program or an existing service, and a browser that can reach 127.0.0.1)', '添加账号并连接（此平台需自备程序或已有服务，且需可访问 127.0.0.1）'])
    : (supportsOfficialStudio()
      ? ADD_ACCOUNT
      : ['Add an account and connect (this platform needs your own program or an existing service)', '添加账号并连接（此平台需自备程序或已有服务）']);

  const connectMethod = {
    type: 'oauth',
    ...labelFields(connectLabel[0], connectLabel[1]),
    prompts: dynamicAskPrompts(_input, messageFields('Choose a Google account', '选择 Google 账号')),
    ask(inputs) {
      return accountAsk(inputs, false);
    },
    async authorize(inputs) {
      const id = inputs?.account;
      if (!id || id === NEW_ACCOUNT) return manageAccounts();
      const local = await ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
      const chosen = (await studioAccounts({ ...opts, local })).find(a => a.id === id);
      if (!chosen) throw new Error(t(`The local Google AI Studio has no enabled account ${id}`, `本地 Google AI Studio 里没有启用的账号 ${id}`));
      if (chosen.state === 'auth_required') return manageAccounts(chosen.id);
      return { url: '', method: 'auto', instructions: '', callback: async () => afterLogin(local, chosen) };
    }
  };

  const browserMethod = {
    // Retain the direct isolated browser flow for hosts that cannot open a local page.
    type: 'oauth',
    ...labelFields('Open the Google sign-in window', '直接打开 Google 登录窗口'),
    prompts: dynamicAskPrompts(_input, messageFields('Choose a Google account', '选择 Google 账号')),
    ask(inputs) {
      return accountAsk(inputs, true);
    },
    async authorize(inputs) {
      const id = inputs?.account;
      if (!id || id === NEW_ACCOUNT) return addAccount();
      const local = await ensureStudio({ ...opts, proxy: opts.proxy, managementOnly: true });
      const chosen = (await studioAccounts({ ...opts, local })).find(a => a.id === id);
      if (!chosen) throw new Error(t(`The local Google AI Studio has no enabled account ${id}`, `本地 Google AI Studio 里没有启用的账号 ${id}`));
      if (chosen.state === 'auth_required') return signInAgain(local, chosen);
      return { url: '', method: 'auto', instructions: '', callback: async () => afterLogin(local, chosen) };
    }
  };

  const cookieMethod = {
    type: 'oauth',
    ...labelFields(cookiePair[0], cookiePair[1]),
    prompts: [studioProxyPrompt, studioAuthuserPrompt],
    ask(inputs) {
      if (!inputs || !('proxy' in inputs)) return studioProxyPrompt;
      return 'authuser' in inputs ? null : studioAuthuserPrompt;
    },
    async authorize(inputs) {
      if (!supportsOfficialStudio() && !localStudio(opts)) throw new Error(unsupportedStudioMessage());
      const explicitProxy = normalizeStudioProxy(inputs?.proxy || '');
      const magpieAccount = magpieStudioAccountHint(opts.magpieDir, opts.magpieAccount);
      const proxy = studioCookieImportProxy({ ...opts, magpieAccount }, explicitProxy);
      const rawAuthuser = inputs?.authuser;
      const hasExplicitAuthuser = rawAuthuser !== undefined && rawAuthuser !== null && String(rawAuthuser).trim() !== '';
      const authuser = parseAuthuser(rawAuthuser);
      const loginURL = authuser ? `https://aistudio.google.com/u/${authuser}/prompts/new_chat` : STUDIO_CHAT_URL;
      const firstInstall = !localStudio(opts);
      const containerProxyWarning = dockerProxyHint(proxy, { container: inContainer });
      const instructions = [
        firstInstall ? setupNote().trimEnd() : '',
        studioCookieSteps(loginURL),
        containerProxyWarning ? t(`Note: ${containerProxyWarning}`, `注意：${containerProxyWarning}`) : ''
      ].filter(Boolean).join('\n');
      return {
        url: loginURL,
        method: 'code',
        instructions,
        async callback(code) {
          const deadline = Date.now() + SIGN_IN_BUDGET_MS;
          let local;
          try {
            const paste = parseStudioCookiePaste(code);
            // Keep one-time prompt proxy out of process-wide env override (PROXY); on first
            // install save it into .env via savedProxy so Admin UI changes continue to work.
            const ensureOpts = {
              ...opts,
              proxy: opts.proxy,
              magpieAccount,
              managementOnly: true,
              ...(firstInstall && explicitProxy && !opts.proxy && !magpieOwnsStudioProxy({ ...opts, magpieAccount }) ? { savedProxy: explicitProxy } : {})
            };
            local = await byDeadline(ensureStudio(ensureOpts), deadline);
            const effectiveAuthuser = hasExplicitAuthuser ? authuser : parseAuthuser(paste.authuser);
            const account = await studioImportCookie(local, paste.cookies, {
              authuser: effectiveAuthuser,
              proxy: studioCookieImportProxy({ ...opts, magpieAccount }, explicitProxy),
              deadline
            });
            if (!account || typeof account.id !== 'string' || !account.id || account.enabled === false) {
              throw new Error('AIStudio2API did not return an enabled account');
            }
            await applyMagpieStudioProxy({
              dataDir: local.dataDir,
              magpieDir: opts.magpieDir,
              magpieAccount: account.id || labelOf(account) || opts.magpieAccount,
              proxy: opts.proxy,
              local,
              serviceUp: true
            });
            return afterLogin(local, account);
          } catch (err) {
            const why = failedWhy(err, deadline);
            const proxyHint = dockerProxyHint(proxy, { container: inContainer });
            const note = local ? await proxyNote(local) : `\n${setupProxyHint()}`;
            const hint = proxyHint ? `\n${proxyHint}${note}` : note;
            return { type: 'failed', error: t(
              `Cookie import did not finish: ${why}${hint}`,
              `Cookie 导入没有完成：${why}${hint}`
            ) };
          }
        }
      };
    }
  };

  const binaryMethod = {
    type: 'oauth',
    ...labelFields('Choose an AIStudio2API program path (advanced)', '指定 AIStudio2API 程序路径（高级）'),
    prompts: [{
      type: 'text',
      key: 'binaryPath',
      ...messageFields(
        'Path to the extracted AIStudio2API executable (normal sign-in installs it; stop the running service before switching programs)',
        '已解压的 AIStudio2API 可执行文件路径（普通登录会自动安装；切换程序前请停止已有服务）'
      ),
      placeholder: process.platform === 'win32' ? 'C:\\AIStudio2API\\aistudio2api.exe' : '~/Applications/AIStudio2API/aistudio2api',
      validate: value => {
        try { validateStudioBinary(value); } catch (err) { return err.message; }
      }
    }],
    async authorize(inputs) {
      await useStudioBinary(inputs?.binaryPath, opts);
      return manageAccounts();
    }
  };

  const apiMethod = {
    type: 'api',
    ...labelFields('Connect an existing AIStudio2API (address + API key)', '连接已有 AIStudio2API（地址 + API key）'),
    placeholder: 'AIStudio2API PROXY_API_KEY',
    prompts: [{
      type: 'text',
      key: 'baseURL',
      ...messageFields(
        'AIStudio2API base URL (blank: default http://127.0.0.1:2048/v1)',
        'AIStudio2API 地址（留空则用默认 http://127.0.0.1:2048/v1）'
      ),
      placeholder: opts.baseURL,
      validate: value => {
        try {
          normalizeBaseURL(value || opts.baseURL, opts);
        } catch (e) {
          return e.message;
        }
      }
    }, apiKeyPrompt('AIStudio2API API key', 'AIStudio2API PROXY_API_KEY', { zh: 'AIStudio2API 的 API 密钥' })],
    authorize: async inputs => {
      let key;
      try {
        key = extractApiKey(inputs);
      } catch (err) {
        return { type: 'failed', error: err.message };
      }
      return {
        type: 'success',
        ...(key === undefined ? {} : { key }),
        metadata: {
          mode: 'studio',
          managed: false,
          baseURL: normalizeBaseURL(inputs?.baseURL || opts.baseURL, opts)
        }
      };
    }
  };

  return inContainer
    ? [cookieMethod, connectMethod, browserMethod, binaryMethod, apiMethod]
    : [connectMethod, browserMethod, cookieMethod, binaryMethod, apiMethod];
}
