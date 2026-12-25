import { isChinese, t, hintFields } from '../i18n.mjs';

export const SERVING_STATES = new Set(['ready', 'busy', 'cooldown']);

// AdminAccount.state display text. Plain text is English; zh is the Chinese wording Magpie shows
// for zh and zh-TW. Shared across Studio usage cards, account selectors, and readiness diagnostics.
export const ACCOUNT_STATE_TEXT = {
  ready: ['Ready', '账号就绪'],
  busy: ['In use', '使用中'],
  cooldown: ['Cooling down', '冷却中'],
  auth_required: ['Needs to sign in again', '需要重新登录'],
  restricted: ['Service restricted', '服务受限'],
  unavailable: ['Temporarily unavailable', '暂时不可用'],
  disabled: ['Disabled', '已停用']
};

// The backend refuses POST /api/control/start with this sentence for every ErrNoEligibleAccount,
// including a signed-in account Google will not let generate. It is only accurate when every
// account is actually turned off, and that case stays quiet instead of repeating it.
export const ENABLE_ACCOUNT_REFUSAL = '请先启用一个可用账户';

export const labelOf = account => String(account.label || account.id);

export function stateLabel(state) {
  const pair = ACCOUNT_STATE_TEXT[state];
  if (pair) return t(pair[0], pair[1]);
  return state || t('Temporarily unavailable', '暂时不可用');
}

export function accountStateText(state) {
  const pair = ACCOUNT_STATE_TEXT[state];
  if (pair) return t(pair[0], pair[1]);
  if (typeof state === 'string' && state.trim()) return state.trim();
  return t('Unknown state', '状态未知');
}

export function stateHint(state) {
  const pair = ACCOUNT_STATE_TEXT[state];
  if (!pair) {
    const text = state || '';
    return text ? { hint: text, hints: { zh: text } } : { hint: '' };
  }
  return hintFields(pair[0], pair[1]);
}

export function needsVerification(account) {
  // Before AIStudio2API v0.3.14 only the verification URL distinguished this restriction.
  return account.state === 'restricted' && (account.verification_required === true ||
    (account.verification_required === undefined && /https:\/\/aistudio\.google\.com\/verify-account(?:$|[?#\s，。）])/.test(account.message)));
}

export function verifyAccountHint() {
  return t(
    'Google requires this account to be verified before it can keep using the Gemini API. Finish account verification at https://aistudio.google.com/verify-account',
    'Google 要求先验证该账户才能继续使用 Gemini API，在官网完成账户验证（https://aistudio.google.com/verify-account）'
  );
}

export function isEnableAccountRefusal(err) {
  return typeof err?.message === 'string' && err.message.includes(ENABLE_ACCOUNT_REFUSAL);
}

export function accountTurnedOff(account) {
  return account.enabled === false || account.state === 'disabled';
}

// accountProblemBits extracts the account's own error: verification requirement, message, and
// catalog_error (e.g. unsupported exit region), deduplicated without repeating what is already said.
export function accountProblemBits(account, { verificationText } = {}) {
  const message = typeof account.message === 'string' ? account.message.trim() : '';
  const catalog = typeof account.catalog_error === 'string' ? account.catalog_error.trim() : '';
  const bits = [];
  if (account.verification_required === true && !/验证|verif/i.test(message)) {
    bits.push(verificationText
      ? verificationText()
      : t(
        'Google requires account verification before this account can use the Gemini API',
        'Google 要求先完成账户验证才能使用 Gemini API'
      ));
  }
  if (message) bits.push(message);
  if (catalog && !bits.some(bit => bit.includes(catalog))) bits.push(catalog);
  return bits;
}

export function accountProblemDetail(account) {
  return accountProblemBits(account).join(isChinese() ? '；' : '; ');
}

export function accountReasonBits(account) {
  return accountProblemBits(account, { verificationText: verifyAccountHint });
}

export function accountReasonLine(account) {
  const label = String(account.label || account.id || '').trim() || t('Unnamed account', '未命名账号');
  const state = accountStateText(account.state);
  const bits = accountReasonBits(account);
  const sep = isChinese() ? '；' : '; ';
  return bits.length ? `${label} ${state}${isChinese() ? '：' : ': '}${bits.join(sep)}` : `${label} ${state}`;
}

export function blockedAccountsMessage(accounts) {
  const lines = accounts.map(accountReasonLine).join(isChinese() ? '；' : '; ');
  return isChinese()
    ? `AI Studio 无法开始生成：${lines}`
    : `AI Studio cannot start generation: ${lines}`;
}

// needsSignIn says whether no account can serve until one signs in again: none is ready, busy
// or cooling down, and some need to sign in.
export function needsSignIn(accounts) {
  const usable = (accounts.ready ?? 0) + (accounts.busy ?? 0) + (accounts.cooldown ?? 0);
  return usable === 0 && (accounts.auth_required ?? 0) > 0;
}

// noUsableAccountCounters is the status snapshot in which ready, busy, cooldown and
// auth_required are all present and 0, while total is greater than 0. A missing counter is
// an older status, not this state. Disabled, restricted, and unavailable accounts all look
// like this; only the account list says which.
export function noUsableAccountCounters(accounts) {
  if (!accounts || !(accounts.total > 0)) return false;
  return ['ready', 'busy', 'cooldown', 'auth_required'].every(name => accounts[name] === 0);
}

// accountUsability classifies the backend account list:
//   disabled: every account is turned off
//   blocked:  at least one account is on, but none can generate
//   serving:  at least one enabled account is ready/busy/cooldown
//   unlisted: list could not be read or is empty
export function accountUsability(accounts) {
  const list = Array.isArray(accounts) ? accounts.filter(account => account && typeof account === 'object') : [];
  if (!list.length) return { kind: 'unlisted', message: '' };
  const serving = list.filter(account => !accountTurnedOff(account) && SERVING_STATES.has(account.state));
  const rest = list.filter(account => !serving.includes(account));
  if (!serving.length && rest.every(accountTurnedOff)) return { kind: 'disabled', message: '' };
  if (!serving.length) return { kind: 'blocked', message: blockedAccountsMessage(list) };
  const reasons = list.filter(account => accountReasonBits(account).length || (!accountTurnedOff(account) && !SERVING_STATES.has(account.state)));
  if (reasons.length) return { kind: 'serving', message: blockedAccountsMessage(reasons) };
  return { kind: 'serving', message: blockedAccountsMessage(serving) };
}
