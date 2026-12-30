import { credentials, forward, makeOpenAIError, UNREACHABLE_HEADER, PLUGIN_ICON } from './backend.mjs';
import { acquireStudioUse, holdStudioResponse } from './studio-updates.mjs';
import { registerMagpieCleanup } from './cleanup.mjs';
import { isContainerEnv } from './proc.mjs';
import { t } from './i18n.mjs';
import { localStudio, readStudioEnv } from './studio/config.mjs';
import { studioAdmin, studioProxy, isConnectRefused } from './studio/admin.mjs';
import { studioAccountsDisabled } from './studio/lifecycle.mjs';
import { STUDIO_ID, STUDIO_BASE, studioSettings } from './studio/settings.mjs';
import { magpieAccountName } from './studio/magpie-proxy.mjs';
import { listStudioModels, imageModelOf, keptModelList } from './studio/models.mjs';
import {
  boundStudioAccount,
  invalidateStudioCooldowns,
  studioCooldownGate
} from './studio/cooldowns.mjs';
import {
  accountGroupEmail,
  orderAccounts,
  cooldownWindows,
  accountUsage,
  poolUsage,
  dailyUsageWindows,
  proxyLine,
  serviceWindows,
  recheckCardAccounts
} from './studio/usage.mjs';
import {
  SIGN_IN_BUDGET_MS,
  ensureStudio,
  accountQuestion,
  signInProgress,
  createStudioAuthMethods
} from './studio/signin.mjs';

export {
  STUDIO_ID,
  STUDIO_BASE,
  studioSettings,
  listStudioModels,
  accountGroupEmail,
  orderAccounts,
  cooldownWindows,
  accountUsage,
  poolUsage,
  dailyUsageWindows,
  proxyLine,
  accountQuestion,
  signInProgress
};
export {
  boundStudioAccount,
  matchStudioCooldown,
  resetStudioCooldowns,
  studioCooldownResponse,
  studioSearchEnabled,
  studioCooldownModelId,
  STUDIO_COOLDOWN_TTL_MS
} from './studio/cooldowns.mjs';

function sameBackend(c, local) {
  return c.key === local.apiKey && c.baseURL === local.baseURL;
}

function managedMismatch() {
  const err = new Error('Managed AI Studio key or baseURL mismatch; please re-authenticate');
  err.signIn = 'expired';
  return err;
}

// staleManagedSignIn says whether a managed sign-in names a key or URL the local service no
// longer has. Without a local setup there is nothing to tell by: the request finds out when it
// reaches the service, which is installed again if it is down. Unusable credentials are left to
// forward(), which answers them as an expired sign-in.
function staleManagedSignIn(auth, opts) {
  const local = localStudio(opts);
  if (!local) return false;
  let c;
  try {
    c = credentials(auth, opts);
  } catch {
    return false;
  }
  return !sameBackend(c, local);
}

async function forwardManagedStudio(input, init, getAuth, opts) {
  let auth;
  try {
    auth = await getAuth();
  } catch {
    return makeOpenAIError(401, 'Authentication loader failed');
  }
  const managed = auth?.metadata?.managed === true;
  if (managed && staleManagedSignIn(auth, opts)) {
    return makeOpenAIError(401, 'Managed AI Studio key or baseURL changed; sign in to AI Studio again');
  }
  const studioAccount = boundStudioAccount(auth);
  const forwardOpts = {
    ...opts,
    nativeThinking: true,
    stripCitations: false,
    imageModel: opts.imageModels ? (c, id) => imageModelOf(c, opts, id) : undefined,
    studioAccount
  };
  const callerSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const release = managed
    ? await acquireStudioUse({ ...opts, signal: callerSignal }) : () => {};
  let retryInput = input;
  let retriedRequest = false;
  const cancelUnusedClone = () => {
    if (!retriedRequest && retryInput !== input && retryInput instanceof Request) {
      retryInput.body?.cancel().catch(() => {});
    }
  };
  const noteUpstream = res => {
    if (studioAccount && res?.status === 429) {
      invalidateStudioCooldowns(localStudio(opts)?.origin);
    }
    return res;
  };
  try {
    if (managed && input instanceof Request) {
      retryInput = input.clone();
    }
    if (studioAccount) {
      const blocked = await studioCooldownGate(input, init, studioAccount, opts, callerSignal);
      if (blocked) {
        cancelUnusedClone();
        return managed ? holdStudioResponse(blocked, release, callerSignal) : blocked;
      }
    }
    let res = noteUpstream(await forward(input, init, async () => auth, forwardOpts));
    if (res.headers.get(UNREACHABLE_HEADER) === 'unreachable' && !callerSignal?.aborted && managed) {
      try {
        await ensureStudio({ ...opts, proxy: opts.proxy, magpieAccount: magpieAccountName(auth) });
        if (!callerSignal?.aborted) {
          retriedRequest = true;
          const retried = noteUpstream(await forward(retryInput, init, getAuth, forwardOpts));
          await res.body?.cancel();
          res = retried;
        }
      } catch {
        // Return the original connection error if the service cannot restart.
      }
    }
    cancelUnusedClone();
    return managed ? holdStudioResponse(res, release, callerSignal) : res;
  } catch (err) {
    cancelUnusedClone();
    release();
    throw err;
  }
}

export const AIStudioPlugin = async (_input, options = {}) => {
  const magpieDir = typeof _input?.directory === 'string' ? _input.directory.trim() : '';
  const opts = { ...studioSettings(options), magpieDir };
  const verificationChecks = new Map();
  // Older hosts consume only base rates, silently underpricing long-context requests.
  const modelCost = _input?.magpie?.capabilities?.modelCost === 1;
  const inContainer = isContainerEnv();
  registerMagpieCleanup(_input);

  if (localStudio(opts)) {
    ensureStudio({ ...opts, proxy: opts.proxy }).catch(err => {
      console.error(`[ai-studio] could not start the local AI Studio service: ${err.message}`);
    });
  }

  const plugin = {
    config: async cfg => {
      cfg.provider ??= {};
      cfg.provider[STUDIO_ID] ??= {
        name: 'Google AI Studio',
        npm: '@ai-sdk/openai-compatible',
        api: opts.baseURL,
        models: {}
      };
    },
    auth: {
      provider: STUDIO_ID,
      icon: PLUGIN_ICON,
      maxConcurrency: 1,
      methods: createStudioAuthMethods(_input, opts, { inContainer }),
      async loader(getAuth) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return {};
        const c = credentials(auth, opts);
        if (auth.metadata?.managed === true) {
          // Bring the service up (installing it again if it went missing) before comparing:
          // only a setup that is there can tell that the sign-in's key is no longer its own.
          const local = await ensureStudio({ ...opts, proxy: opts.proxy, magpieAccount: magpieAccountName(auth) });
          if (!sameBackend(c, local)) throw managedMismatch();
        }
        return {
          apiKey: c.key,
          baseURL: c.baseURL,
          fetch: (input, init) => forwardManagedStudio(input, init, getAuth, opts)
        };
      },
      async usage(getAuth, _provider, options) {
        const auth = await getAuth();
        if (auth?.type !== 'api') return { error: t('AI Studio is not signed in yet', 'AI Studio 还没有登录'), windows: [], signIn: 'kept' };
        if (!auth.metadata?.managed) {
          return { error: t('A connection to an existing AIStudio2API cannot read local account state (an external service has no admin API)', '连接已有 AIStudio2API 时读不到本地账户状态（外部服务不提供管理接口）'), windows: [], signIn: 'kept' };
        }
        let c;
        try {
          c = credentials(auth, opts);
        } catch (err) {
          return { error: err.message, windows: [], signIn: 'kept' };
        }
        const local = localStudio(opts);
        if (!local) {
          return { error: t('The local AI Studio service is not installed yet. The next request installs it.', '本地 AI Studio 服务还没有装好，下一次请求时会自动安装'), windows: [], signIn: 'kept' };
        }
        if (!sameBackend(c, local)) {
          return { error: t('The local AI Studio configuration does not match. Sign in again.', '本地 AI Studio 配置不匹配，请重新登录'), windows: [], signIn: 'expired' };
        }

        const signal = options?.signal;
        let env = {};
        try {
          env = readStudioEnv(local.dataDir);
        } catch {}

        const listedAt = performance.now();
        let accounts, cooldowns, proxy;
        try {
          [accounts, cooldowns, proxy] = await Promise.all([
            studioAdmin(local, 'GET', '/api/accounts', null, { timeoutMs: 3000, signal }),
            // Without its cooldowns or proxy the card still says whose accounts these are.
            studioAdmin(local, 'GET', '/api/cooldowns', null, { timeoutMs: 3000, signal }).catch(() => null),
            studioProxy(local, { ...opts, env, signal, magpieAccount: magpieAccountName(auth) }).catch(() => null)
          ]);
        } catch (err) {
          if (isConnectRefused(err)) {
            return { error: t('The local AI Studio service is not running. The next request starts it.', '本地 AI Studio 服务没有在运行，下一次请求时会自动启动'), windows: [], signIn: 'kept' };
          }
          return { error: t(`Could not read the local AI Studio status: ${err.message}`, `无法读取本地 AI Studio 状态: ${err.message}`), windows: [], signIn: 'kept' };
        }
        if (!Array.isArray(accounts?.accounts)) {
          return { error: t('Could not read the local AI Studio account list. Refresh and try again.', '无法读取本地 AI Studio 账号列表，请刷新重试'), windows: [], signIn: 'kept' };
        }
        const enabled = accounts.accounts.filter(a => a && a.enabled !== false);
        const hasCooldownsData = Array.isArray(cooldowns?.cooldowns);
        const cooling = hasCooldownsData ? cooldowns.cooldowns : [];
        const id = auth.metadata.account;
        const routing = {
          routingStrategy: (env.ROUTING_STRATEGY || '').trim().toLowerCase(),
          accountOrder: env.ACCOUNT_ORDER || opts.accountOrder || '',
          modelAccounts: env.MODEL_ACCOUNTS || opts.modelAccounts || ''
        };
        const service = serviceWindows(local, proxy, routing);
        const single = typeof id === 'string' && id.length > 0;
        const ids = single ? [id] : auth.metadata.accounts;
        const members = Array.isArray(ids) ? enabled.filter(a => ids.includes(a.id)) : enabled;
        const cardKey = JSON.stringify(single ? id : (Array.isArray(ids) ? [...ids].sort() : null));
        const selected = await recheckCardAccounts(local, members, verificationChecks, cardKey, listedAt, signal);
        let card;
        if (!single) {
          card = selected.length || !Array.isArray(ids)
            ? poolUsage(selected, cooling, Date.now(), routing)
            : { error: t('Every AI Studio account from this import is disabled or gone. Sign in again.', '本次导入的 AI Studio 账号均已停用或移除，请重新登录'), windows: [] };
        } else {
          const [account] = selected;
          card = account
            ? accountUsage(account, cooling)
            : { error: t(
              `This account is no longer in the local AI Studio (${auth.metadata.email || id}). It may have been disabled or deleted.`,
              `本地 AI Studio 里已经没有这个账号（${auth.metadata.email || id}），可能被停用或删除了`
            ), windows: [] };
        }
        if (!card.error && !hasCooldownsData) {
          card.windows.push({
            name: t('Model cooldowns', '模型冷却'),
            display: t('Could not read cooldown state. Refresh and try again.', '未能读取冷却状态，请刷新重试')
          });
        }
        const daily = await dailyUsageWindows(local, selected, new Date(), { signal });
        return { ...card, windows: [...card.windows, ...daily, ...service], signIn: 'kept' };
      }
    },
    provider: {
      id: STUDIO_ID,
      async models(provider, { auth } = {}) {
        if (auth?.type !== 'api') return provider.models;
        const c = credentials(auth, opts);
        if (auth.metadata?.managed === true) {
          const local = await ensureStudio({ ...opts, proxy: opts.proxy, magpieAccount: magpieAccountName(auth) });
          if (!sameBackend(c, local)) throw managedMismatch();
          // Every account is disabled: generation was left stopped. Listing models
          // against that service fails, and Magpie would log the failure on each refresh.
          if (studioAccountsDisabled(local)) return keptModelList(provider.models);
        }
        try {
          return await listStudioModels(c, opts, modelCost);
        } catch (err) {
          if (!err.unreachable || !auth.metadata?.managed) throw err;
          const local = await ensureStudio({ ...opts, proxy: opts.proxy, magpieAccount: magpieAccountName(auth) });
          if (studioAccountsDisabled(local)) return keptModelList(provider.models);
          return listStudioModels(c, opts, modelCost);
        }
      }
    }
  };
  for (const method of plugin.auth.methods) {
    if (method.type !== 'oauth') continue;
    const authorize = method.authorize;
    method.authorize = async function (...args) {
      const release = await acquireStudioUse(opts);
      const expiry = setTimeout(release, SIGN_IN_BUDGET_MS);
      expiry.unref?.();
      const finish = () => { clearTimeout(expiry); release(); };
      try {
        const flow = await authorize.apply(this, args);
        if (typeof flow?.callback !== 'function') { finish(); return flow; }
        const callback = flow.callback;
        return { ...flow, callback: async (...args) => {
          try { return await callback.apply(flow, args); } finally { finish(); }
        } };
      } catch (err) { finish(); throw err; }
    };
  }
  return plugin;
};

export default AIStudioPlugin;
