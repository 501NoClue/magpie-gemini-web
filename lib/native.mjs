export { computeFileHash } from './shared/fs-utils.mjs';
export {
  BACKEND_VERSION,
  PINNED_BINARIES,
  UPSTREAM_BINARIES,
  pinnedBinary,
  backendChannel,
  getDataDir,
  binaryPath,
  localSetup,
  localBackend
} from './native-config.mjs';
export {
  installBackend,
  startBackend,
  ensureBackend,
  statusBackend,
  setBackendAssetHook,
  hasBackendAssets,
  stopBackend,
  cleanBackend
} from './native-lifecycle.mjs';
