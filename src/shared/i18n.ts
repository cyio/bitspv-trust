/**
 * Minimal bilingual plumbing (CONTRIBUTING.md 约束 13：中英文案成对改).
 *
 * Every user-facing string is an {zh,en} pair, resolved by `t()` at render time.
 * There is no in-page toggle (user decision, 2025-12): the language is resolved
 * once per page load by `initLang()` — `?lang=zh|en`, then the remembered choice,
 * then `navigator.language`, then zh. Users who want another language use their
 * browser's own page translation.
 *
 * Worker error codes stay English — they are the API contract and are asserted by
 * tests. `apiErrorMessage` renders them in the active language so the UI never
 * mixes languages again (review 2026-11: EN worker messages leaked into the CN UI).
 */

export type Lang = 'zh' | 'en'

export interface L { zh: string, en: string }

export function l (zh: string, en: string): L {
  return { zh, en }
}

/**
 * 手续费文案（CONTRIBUTING.md 约束 13）——线上 SPA 与单文件离线页共用这一份 {zh,en} 对，
 * 渲染时统一走 t()。二分费率：即播按当前网络费率估算，远期默认 max(500, 估算)。
 * 用户可调；扣费后输出不能低于 546 sats。
 */
export const FEE_COPY = {
  label: l('手续费（sats）', 'Fee (sats)'),
  placeholder: l('自动估算', 'Auto-estimated'),
  /** 即播交易：当场签当场播，按当前网络费率估算。 */
  instantHint: l(
    '按当前网络费率估算，可手动调整。',
    'Estimated from the current network rate — you can adjust it.'
  ),
  /** 远期交易：现在签、到期才播，费率现在定死；500 sats 是十年余量下限。 */
  longHint: l(
    '这笔交易到期后才广播，费率现在定死；默认已留十年余量，可手动调整。',
    'This transaction is broadcast only at maturity, so its fee is fixed now; the default includes a ten-year buffer and can be adjusted.'
  ),
  /** 离线页：不联网取费率，如实降级。 */
  offlineHint: l(
    '离线无法获取网络费率，已预填参考值，请自行调整。',
    'Offline cannot fetch the network rate — a reference value is prefilled; adjust it yourself.'
  ),
  /** 在线取费率失败时附在 hint 后，不谎称用了当前费率。 */
  fetchFailed: l(
    '网络费率获取失败，已用回退值，请自行确认。',
    'Could not fetch the network rate — a fallback value was used; please confirm it yourself.'
  ),
  /** 改期 = 两笔交易，两个费率各填一次。 */
  cancelLabel: l('撤回交易费（sats）', 'Withdrawal fee (sats)'),
  lockLabel: l('新时间锁费（sats）', 'New timelock fee (sats)'),
  invalid: l('手续费必须是正整数', 'Fee must be a positive whole number'),
  dust: l(
    '金额扣除手续费后不足 546 sats（粉尘下限），请调低手续费或增大金额',
    'The amount left after the fee is below 546 sats (the dust limit) — lower the fee or increase the amount'
  )
}

/**
 * 设立人管理动作的共用说明（zh/en 成对，CONTRIBUTING.md 约束 13）——在线工作台与
 * 离线恢复器展示同一对文案，避免两处措辞漂移。
 */
export const MANAGER_COPY = {
  /** 撤回与改期花的是同一笔入金 UTXO，不是两个独立操作。 */
  actionsShared: l(
    '两个动作都会动用这笔资金的链上输入，执行其一后，另一个将不可用。',
    'Both actions spend the same funding UTXO — once one of them is done, the other is no longer available.'
  ),
  /** 改期机制：撤回 + 重立，旧文件作废、新文件当场生成。 */
  rescheduleMechanic: l(
    '改期 = 撤回 + 重立：执行后旧文件作废，新凭证当场重新生成，受益人口令不变。',
    'Reschedule = withdraw + re-create: the old files become void, new ones are generated on the spot, and the beneficiary passphrase stays the same.'
  )
}

/**
 * digest 验失败（文件损坏/不完整）的统一展示文案（CONTRIBUTING.md 约束 13，zh/en 成对）。
 * core 只抛「文件已损坏」类错误串，UI 一律用这一句对外展示，不暴露实现细节。
 */
export const FILE_COPY = {
  corrupted: l(
    '文件已损坏或不完整，请重新下载原始文件',
    'This file is corrupted or incomplete — re-download the original file.'
  )
}

/**
 * 广播结果文案（zh/en 成对，CONTRIBUTING.md 约束 13）。
 * 202 / "RECEIVED" 只是「已提交」，绝不能显示成「广播成功」——最终以链上查询为准。
 */
export const BROADCAST_COPY = {
  /** 没有任何节点确认上链，只拿到提交回执。 */
  pending: l(
    '已提交给广播服务，待网络确认',
    'Submitted to broadcaster, awaiting network confirmation'
  ),
  /** ARC 显式 REJECTED。 */
  rejected: l('广播节点拒绝了这笔交易', 'The broadcaster rejected this transaction'),
  /** ARC 显式 DOUBLE_SPEND_ATTEMPTED。 */
  doubleSpend: l(
    '广播服务报告这笔交易涉嫌双花',
    'The broadcaster reported a double-spend attempt'
  ),
  /** 所有广播路径都不可用，且链上查不到。 */
  failed: l('广播失败，请稍后再试', 'Broadcast failed — please try again'),
  /** 共识时钟（MTP）还没越过 nLockTime：交易有效，稍后重试即可。 */
  notFinal: l(
    '共识时钟（MTP）还没越过解锁时刻——通常再等几分钟到两小时。交易本身有效，稍后重试即可。',
    'The consensus clock (MTP) has not passed the unlock time yet — usually a few minutes to a couple of hours. The transaction is valid; retry a bit later.'
  )
}

/** core 的 digest 错误串统一带小写 `digest`，供 UI 识别并替换为本地化文案。 */
export function isDigestError (err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.includes('digest')
}

/** digest 错误 → 本地化文案；其他错误原样返回，由调用方加前缀。 */
export function fileErrorMessage (err: unknown): string {
  return isDigestError(err) ? t(FILE_COPY.corrupted) : (err instanceof Error ? err.message : String(err))
}

const LANG_KEY = 'bitspv-trust-lang'

function isLang (value: string | null | undefined): value is Lang {
  return value === 'zh' || value === 'en'
}

/** `?lang=` 大小写归一，非法值忽略。`file://` 下 `location.search` 同样可读。 */
function langFromUrl (): Lang | null {
  try {
    const value = new URLSearchParams(location.search).get('lang')?.trim().toLowerCase()
    return isLang(value) ? value : null
  } catch {
    return null
  }
}

/** 清掉 URL 上的 lang 参数，保留其余查询与 hash，避免地址栏留下记忆残留。 */
function stripLangFromUrl (): void {
  try {
    const params = new URLSearchParams(location.search)
    if (!params.has('lang')) return
    params.delete('lang')
    const query = params.toString()
    history.replaceState(null, '', `${location.pathname}${query === '' ? '' : `?${query}`}${location.hash}`)
  } catch { /* history is unavailable in some file:// contexts — the URL just keeps the param */ }
}

/** `navigator.language` 以 zh 开头 → 中文，否则英文；读不到时按中文兜底。 */
function browserLang (): Lang {
  let tag = ''
  try { tag = navigator.language ?? '' } catch { /* no navigator (tests, odd embedding) */ }
  if (tag === '') return 'zh'
  return tag.toLowerCase().startsWith('zh') ? 'zh' : 'en'
}

export function currentLang (): Lang {
  try {
    const stored = localStorage.getItem(LANG_KEY)
    if (isLang(stored)) return stored
  } catch { /* storage may be disabled */ }
  return browserLang()
}

export function t (pair: L): string {
  return currentLang() === 'zh' ? pair.zh : pair.en
}

export function setLang (lang: Lang): void {
  try { localStorage.setItem(LANG_KEY, lang) } catch { /* storage may be disabled */ }
}

/**
 * 语言解析入口，页面加载时执行一次（在线 SPA 与离线单文件页共用）：
 * `?lang=zh|en` → 本地记忆 → 浏览器语言 → 中文兜底。
 * URL 选择会写进 localStorage，然后从地址栏移除，链接可以照常分享。
 */
export function initLang (): void {
  const fromUrl = langFromUrl()
  if (fromUrl != null) {
    setLang(fromUrl)
    stripLangFromUrl()
  }
  document.documentElement.lang = currentLang()
}

/* -------------------------------------------------------- API error text ---- */

/** Worker 会返回的错误码（无登录/无草稿/无 Seal）。 */
const API_ERRORS: Record<string, L> = {
  ERR_INTERNAL: l('服务端内部错误', 'Internal server error'),
  ERR_NOT_FOUND: l('没有这个接口', 'No such API route'),
  ERR_RATE_LIMITED: l('请求太频繁，请稍后再试', 'Too many requests — please slow down'),
  ERR_NO_R2: l('服务端组件未配置或暂不可用', 'A server binding is missing or unavailable'),
  ERR_BAD_BODY: l('请求体不是有效的 JSON 对象', 'Body is not a valid JSON object'),
  ERR_SECRET_FIELD: l('请求中不得包含私钥材料', 'Key material must never be sent to the server'),
  ERR_FORBIDDEN_FIELD: l('含有不被允许的字段', 'Contains a field that is not allowed'),
  ERR_BAD_RAW_TX: l('交易原文格式无效', 'Invalid raw transaction'),
  ERR_BAD_DUE_AT: l('到期时间格式无效', 'Invalid due time'),
  ERR_BAD_TXID: l('交易编号无效', 'Invalid transaction id'),
  ERR_BAD_SOURCE_TXID: l('入金交易编号无效', 'Invalid funding transaction id'),
  ERR_BAD_SOURCE_VOUT: l('入金输出序号无效', 'Invalid funding output index'),
  ERR_CHAIN_UNAVAILABLE: l('链上查询暂时不可用', 'Chain lookup is temporarily unavailable'),
  ERR_TOO_EARLY: l('链上时间还没到解锁点', "The chain's clock hasn't reached the unlock time yet"),
  ERR_TX_INVALID: l('交易无效', 'Invalid transaction'),
  ERR_TX_NOT_FOUND: l('链上没有这笔交易', 'Transaction not found on chain'),
  ERR_TX_REJECTED: l('广播节点拒绝了这笔交易', 'The broadcaster rejected this transaction'),
  ERR_TX_NONFINAL: l('时间锁还没到，交易暂不能入块', 'Transaction is not final yet'),
  ERR_BROADCAST_NETWORK: l('交易与当前网络不匹配', 'Transaction does not match the active network'),
  ERR_BROADCAST_UNAVAILABLE: l('广播服务暂时不可用', 'Broadcaster is temporarily unavailable'),
  ERR_BROADCAST_UNKNOWN: l('广播失败，请稍后再试', 'Broadcast failed — please try again')
}

/** Render a Worker error in the active language; unknown codes fall back by status. */
export function apiErrorMessage (code: string, status: number): string {
  const known = API_ERRORS[code]
  if (known != null) return t(known)
  return t(l(`请求失败（${status}）`, `Request failed (${status})`))
}

// Resolve the language once at load, before the first render: ?lang= → stored
// choice → navigator.language → zh. <html lang> follows it (index.html ships a
// static lang="zh" that this always corrects).
initLang()
