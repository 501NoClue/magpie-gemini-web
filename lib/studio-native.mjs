export {
  DEFAULT_STUDIO_PORT,
  studioDataDir,
  computeFileHash,
  studioCommand,
  pickStudioPort
} from './studio/fs-util.mjs';

export {
  readStudioConfig,
  binaryPath,
  validateStudioBinary,
  validateProxy,
  pluginProxy,
  downloadProxy,
  validateConfig,
  parseAccountOrder,
  validateAccountOrder,
  parseModelAccounts,
  validateModelAccounts,
  serviceEnv,
  readStudioEnv,
  saveStudioProxy,
  ensureStudioConfig,
  localStudio,
  normalizeStudioProxy,
  PROXY_SOURCES,
  proxySourceLabel,
  redactProxy,
  studioAutoUpdates
} from './studio/config.mjs';

export {
  verifyProcessIdentity,
  studioProcessPids,
  studioListenerPids,
  studioProcessStarted
} from './studio/process.mjs';

export {
  nodeFetch,
  studioAdmin,
  studioBrowserSession,
  studioAccounts,
  studioProxy,
  isConnectRefused,
  checkStudioHealth,
  studioStatus
} from './studio/admin.mjs';

export {
  prepareStudioBrowser,
  studioLogin,
  STUDIO_REQUIRED_COOKIES,
  parseStudioCookieInput,
  studioImportCookie,
  camoufoxState
} from './studio/accounts-api.mjs';

export {
  setupStep,
  downloadProgress,
  installStudio,
  useStudioBinary,
  useDefaultStudio,
  setStudioAutoUpdate,
  setStudioAssetHook
} from './studio/install.mjs';

export {
  studioAccountsDisabled,
  ensureStudio,
  stopStudio,
  withStudioUpdate,
  hasStudioAssets,
  hasStudioPersistedState,
  cleanStudio,
  purgeStudioPersistedState,
  studioConfigKind,
  registerStudioHost,
  pruneStudioHost,
  readStudioHosts,
  inspectStudioHosts
} from './studio/lifecycle.mjs';

export {
  resolveMagpieStudioProxy,
  resolveMagpieChoice,
  magpieAccountName,
  magpieStudioAccountHint,
  resolveMagpieServiceProxy,
  resolveMagpieAccountOwnProxy
} from './studio/magpie-proxy.mjs';

export {
  applyMagpieStudioProxy,
  studioCookieImportProxy,
  magpieOwnsStudioProxy,
  listStudioAccountConfigs
} from './studio/proxy-sync.mjs';
