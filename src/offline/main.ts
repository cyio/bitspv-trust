/**
 * BitSPV Trust — standalone, single-file credential restorer (v1 · local-first).
 *
 * Product promise: a `.trust.json` (capsule) or `trust-manager.json` (manager file)
 * plus this HTML is enough to verify, withdraw, reschedule and claim — no server,
 * no account, no network. All cryptographic / file-driven logic lives in
 * `src/shared/manage.ts`, which is shared verbatim with the online SPA; this file
 * is a thin UI that reuses the same visual system and the same flow:
 *
 *   credential → status hero → details → ① broadcast timelock ② claim
 *   manager    → unlock passphrase → withdraw card / reschedule card
 *
 *   - No `api.ts`, no Worker endpoint, no external script. Ever.
 *   - This page cannot broadcast, so every action ends in RAW TRANSACTION HEX for
 *     the user to broadcast elsewhere. We never fake success.
 *   - No chain reads: the hero says so plainly and links to a block explorer.
 */

import { h, mount, setStatus } from '../shared/dom.ts'
import { LONG_HORIZAN_FLOOR_SATS } from '../shared/fee-rate.ts'
import { fmtBsv, fmtLockTime, fingerprint, shortHex } from '../shared/format.ts'
import { l, t, FEE_COPY, MANAGER_COPY, fileErrorMessage, isDigestError, type L } from '../shared/i18n.ts'
import { networkOfAddress, type BsvNetwork } from '../core/network.ts'
import { serializeCapsule } from '../core/capsule.ts'
import { serializeManagerFile, type ManagerFile } from '../core/manager.ts'
import type { Capsule, CapsuleCheck, SchemeKind } from '../core/types.ts'
import {
  openFile, buildWithdraw, buildReschedule, buildClaim, verifyManagerPassphrase,
  DEFAULT_FEE_SATS, validateFeeSats
} from '../shared/manage.ts'

declare const __BUILD_ID__: string

/** A frame could overlay this UI and clickjack the reveal/copy/download actions. */
if (window.top !== window.self) {
  document.documentElement.innerHTML =
    '<body style="font:15px/1.6 system-ui,sans-serif;padding:40px;background:#fff;color:#3b3b3b">' +
    `${t(l('本文件必须直接打开使用，不能嵌入其它网页（防假冒）。', 'Open this file directly — it refuses to run inside another page (anti-spoofing).'))}</body>`
  throw new Error('bitspv-trust: refusing to run inside a frame')
}

/* --------------------------------------------------------------- state ---- */

let capsule: Capsule | null = null
let check: CapsuleCheck | null = null
let managerFile: ManagerFile | null = null
/** Manager unlock survives a re-render; the passphrase stays in memory. */
let managerUnlocked = false
let managerPass = ''
/** Inline (never modal) file-open failure. */
let loadError: string | null = null

const app = document.getElementById('app')
if (app == null) throw new Error('bitspv-trust: #app not found')
const root: Element = app

document.title = t(l('凭证恢复器（离线） · BitSPV Trust', 'Credential restorer (offline) · BitSPV Trust'))

/* ------------------------------------------------------------- helpers ---- */

interface TxResult { txid?: string, rawHex: string }

/** Tolerate the common tx-result shapes: {txid,rawHex}, a raw hex string, or a
 *  Transaction-like object with toHex(). */
function normalizeTx (value: unknown): TxResult {
  if (typeof value === 'string') return { rawHex: value }
  const v = (value ?? {}) as Record<string, unknown>
  let rawHex = ''
  if (typeof v.rawHex === 'string') rawHex = v.rawHex
  else if (typeof v.rawTxHex === 'string') rawHex = v.rawTxHex
  else if (typeof v.hex === 'string') rawHex = v.hex
  else if (typeof v.toHex === 'function') rawHex = (v.toHex as () => string)()
  return {
    txid: typeof v.txid === 'string' ? v.txid : undefined,
    rawHex
  }
}

function countdownText (lockTime: number): string {
  const diff = lockTime - Math.floor(Date.now() / 1000)
  if (diff <= 0) return t(l('已到解锁时间', 'Unlock time has passed'))
  const days = Math.floor(diff / 86_400)
  const hours = Math.floor((diff % 86_400) / 3_600)
  const minutes = Math.floor((diff % 3_600) / 60)
  if (days > 0) return t(l(`还剩 ${days} 天`, `${days} day${days === 1 ? '' : 's'} left`))
  if (hours > 0) return t(l(`还剩 ${hours} 小时 ${minutes} 分`, `${hours}h ${minutes}m left`))
  return t(l(`还剩 ${Math.max(1, minutes)} 分钟`, `${Math.max(1, minutes)} min left`))
}

function schemeName (kind: SchemeKind): string {
  switch (kind) {
    case '1-of-1': return t(l('单人领取', 'One person'))
    case '2-of-2': return t(l('双人共管', 'Two together'))
    default: return t(l('三人互备 · 任意两份', 'Three, any two'))
  }
}

function explorerTxUrl (network: BsvNetwork, txid: string): string {
  return network === 'testnet'
    ? `https://test.bananablocks.com/tx/${txid}`
    : `https://whatsonchain.com/tx/${txid}`
}

function downloadText (name: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = h('a', { href: url, style: 'display:none', attrs: { download: name } })
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function serializeCap (value: unknown): string {
  return typeof value === 'string' ? value : serializeCapsule(value as Capsule)
}
function serializeMgr (value: unknown): string {
  return typeof value === 'string' ? value : serializeManagerFile(value as ManagerFile)
}

function callout (lead: string, body: string, kind: 'plain' | 'warn' | 'seal' = 'plain'): HTMLElement {
  return h('div', { class: `callout${kind === 'plain' ? '' : ` ${kind}`}` },
    h('strong', { text: lead }), ` ${body}`)
}

function sumRow (label: string, value: string): HTMLElement {
  return h('div', { class: 'summary-row' },
    h('span', { class: 'k', text: label }),
    h('span', { class: 'v', text: value }))
}

/** 手续费控件的唯一校验口，复用 shared 的纯函数，不在离线页重造逻辑。 */
function feeOf (input: HTMLInputElement, satoshis?: number): number {
  const raw = Number(input.value)
  const result = validateFeeSats(raw, satoshis)
  if (result !== 'ok') throw new Error(t(result === 'dust' ? FEE_COPY.dust : FEE_COPY.invalid))
  return raw
}

/** 离线取不到费率：即播输入预填 500，远期输入预填余量下限常量（同为 500）。 */
function feeInput (prefill: number = DEFAULT_FEE_SATS): HTMLInputElement {
  return h('input', {
    type: 'number', min: '1', step: '1', value: String(prefill),
    placeholder: t(FEE_COPY.placeholder), attrs: { 'aria-label': t(FEE_COPY.label) }
  })
}

/** 离线费率字段：机制 hint + 如实降级说明（zh/en 成对，来自 FEE_COPY）。 */
function feeField (input: HTMLInputElement, label = FEE_COPY.label, kind: 'instant' | 'long' = 'instant'): HTMLElement {
  const base = t(kind === 'instant' ? FEE_COPY.instantHint : FEE_COPY.longHint)
  return h('div', { class: 'field' },
    h('label', { text: t(label) }), input,
    h('div', { class: 'hint', text: `${base} ${t(FEE_COPY.offlineHint)}` }))
}

function kv (label: string, value: string): HTMLElement {
  return h('div', { class: 'kv' },
    h('span', { class: 'label', text: label }),
    h('span', { class: 'num kv-num', text: value }))
}

/** Copy a long raw transaction; on `file://` the Clipboard API may be absent, so
 *  fall back to a selectable textarea (same contract as the hosted SPA). */
function copyRawControl (raw: string, status: HTMLElement, label: string): HTMLElement {
  const area = h('textarea', {
    class: 'copy-area num', readonly: true, rows: 4,
    attrs: { spellcheck: 'false', 'aria-label': label },
    style: 'display:none'
  })
  area.value = raw
  const button = h('button', {
    class: 'btn btn-sm', type: 'button', text: label,
    on: {
      click: () => {
        void (async () => {
          try {
            if (navigator.clipboard?.writeText == null) throw new Error('clipboard unavailable')
            await navigator.clipboard.writeText(raw)
            setStatus(status, t(l('已复制到剪贴板。', 'Copied to clipboard.')), 'ok')
          } catch {
            area.style.display = 'block'
            area.focus()
            area.select()
            setStatus(status, t(l('剪贴板不可用，请手动全选下方原文复制。', 'Clipboard unavailable — select and copy the raw text below.')), 'warn')
          }
        })()
      }
    }
  })
  return h('div', { class: 'copy-ctl' }, button, area)
}

/** A raw transaction block + copy button + the "broadcast it yourself" reminder. */
function rawTxBlock (raw: string, status: HTMLElement, label: string): HTMLElement {
  return h('div', { class: 'field' },
    h('div', { class: 'rawtx num', text: raw }),
    h('div', { class: 'row mt-sm' }, copyRawControl(raw, status, label)),
    h('p', { class: 'hint', text: t(l('可粘贴到任意区块浏览器或钱包广播。本页不会替你广播。', 'Paste it into any block explorer or wallet to broadcast. This page never broadcasts for you.')) }))
}

function pageTitle (title: string, lede: string): HTMLElement {
  return h('div', { class: 'page-head' },
    h('h1', { text: title }),
    h('p', { class: 'lede', text: lede }))
}

/* --------------------------------------------------------------- shell ---- */

const work = h('section', { class: 'work' })

const fileInput = h('input', {
  type: 'file', accept: '.json,application/json', style: 'display:none',
  on: { change: () => {
    const file = fileInput.files?.[0]
    if (file != null) void loadFile(file)
    fileInput.value = ''
  } }
})

function banner (): HTMLElement {
  return h('div', { class: 'offline-banner' },
    h('span', { class: 'dot', style: 'background:currentColor;width:6px;height:6px;border-radius:50%' }),
    t(l('离线模式 · 本页不请求任何服务器，所有运算在你的浏览器本地完成', 'Offline mode · this page talks to no server; everything runs locally in your browser')))
}

function header (): HTMLElement {
  return h('header', { class: 'top' }, h('div', { class: 'shell' },
    h('div', { class: 'brand' }, 'BitSPV ', h('span', { class: 'brand-light', text: 'Trust' })),
    h('div', { class: 'top-right' },
      h('span', { class: 'meta', text: t(l('单文件恢复器', 'Single-file restorer')) }))))
}

function footer (): HTMLElement {
  return h('footer', { class: 'footnote' },
    `${t(l('单文件离线恢复器 · 构建', 'Single-file offline restorer · build'))} ${__BUILD_ID__}`,
    h('nav', { class: 'nav' },
      h('a', { href: '/', text: t(l('返回总览', 'Back to overview')) }),
      h('span', { class: 'meta', text: t(l('本页无后端、无账号、无外部脚本', 'No backend, no account, no external scripts')) })))
}

function renderShell (): void {
  document.title = t(l('凭证恢复器（离线） · BitSPV Trust', 'Credential restorer (offline) · BitSPV Trust'))
  mount(root,
    banner(),
    header(),
    h('main', { class: 'shell' },
      pageTitle(
        t(l('凭证恢复器', 'Credential restorer')),
        t(l('哪怕 BitSPV 明天消失，受益人凭凭证文件也能核验、拼合、领取；设立人凭管理文件可以撤回、改期。把对应的 .trust.json 放进来即可。', 'Even if BitSPV vanished tomorrow, beneficiaries can verify, assemble and claim with their credential file; settlors can withdraw or reschedule with their manager file. Drop the matching .trust.json to start.'))
      ),
      work,
      footer()))
}

/* ------------------------------------------------------------- loading ---- */

async function loadFile (file: File): Promise<void> {
  let text: string
  try {
    text = await file.text()
  } catch (err) {
    loadError = t(l(`文件读取失败：${String(err)}`, `Could not read the file: ${String(err)}`))
    renderWork()
    return
  }

  let loaded: Awaited<ReturnType<typeof openFile>>
  try {
    loaded = await openFile(text)
  } catch (err) {
    loadError = isDigestError(err)
      ? fileErrorMessage(err)
      : t(l(`文件校验失败：${String(err)}`, `File failed verification: ${String(err)}`))
    renderWork()
    return
  }

  if (loaded.kind === 'manager') {
    capsule = null
    check = null
    managerFile = loaded.file
    managerUnlocked = false
    managerPass = ''
  } else {
    managerFile = null
    managerUnlocked = false
    managerPass = ''
    capsule = loaded.capsule
    check = loaded.check
  }
  loadError = null
  renderWork()
}

function clearAll (): void {
  capsule = null
  check = null
  managerFile = null
  managerUnlocked = false
  managerPass = ''
  loadError = null
  renderWork()
}

/* ------------------------------------------------------------- controls ---- */

interface ShareRow {
  capsule: Capsule | null
  passInput: HTMLInputElement
  drop: HTMLElement
}

function dropZone (): HTMLElement {
  const zone = h('div', {
    class: 'drop', attrs: { role: 'button', tabindex: '0', 'aria-label': t(l('放入凭证文件', 'Load a credential file')) },
    on: {
      click: () => fileInput.click(),
      keydown: (ev: Event) => {
        const key = (ev as KeyboardEvent).key
        if (key === 'Enter' || key === ' ') { ev.preventDefault(); fileInput.click() }
      },
      dragover: (ev: Event) => { ev.preventDefault(); zone.classList.add('over') },
      dragleave: () => zone.classList.remove('over'),
      drop: (ev: Event) => {
        ev.preventDefault()
        zone.classList.remove('over')
        const dt = (ev as DragEvent).dataTransfer
        const file = dt?.files?.[0]
        if (file != null) void loadFile(file)
      }
    }
  },
    h('span', { class: 'fname', text: t(l('把 .trust.json 或 trust-manager.json 拖进来', 'Drop a .trust.json or trust-manager.json here')) }),
    h('span', { class: 'meta', text: t(l('也可以点击选择文件 · 全程离线，不上传任何内容', 'Or click to choose a file · fully offline, nothing is uploaded')) }),
    h('span', { class: 'btn btn-sm', text: t(l('选择文件', 'Choose files')) }))
  return zone
}

function emptyState (): HTMLElement {
  const help = callout(t(l('两种文件，两种用途', 'Two kinds of files, two jobs')), '', 'plain')
  help.appendChild(h('ul', { class: 'hint-list' },
    h('li', { text: t(l('受益人凭证：验真、看安排信息、到期后复制转账与领取交易原文。', 'Beneficiary credential: verify it, read the arrangement, then copy the transfer and claim raw transactions at maturity.')) }),
    h('li', { text: t(l('设立人管理文件：构造撤回交易，或改成新的解锁日期并重出凭证。', 'Settlor manager file: build a withdrawal, or move the unlock date and re-issue credentials.')) }),
    h('li', { text: t(l('多人共管时，领取步骤里再放入其余凭证即可拼合。', 'For shared control, load the remaining credentials in the claim step to combine them.')) })))
  return h('div', null,
    dropZone(),
    h('div', { class: 'mt-lg' }, help),
    h('div', { class: 'mt-lg' }, callout(
      t(l('请留意：', 'Worth knowing:')),
      t(l('凭证里这笔已签名的交易是公开的——到点后任何人都能广播它，钱照常进受益人地址；但私钥分片用口令锁着，没有口令谁也花不走。口令请单独保管。', 'The signed transaction inside the credential is public — after the due date anyone can broadcast it and the money lands with the beneficiary exactly as arranged. The key shares, though, are locked by passphrase; without it nobody can spend. Keep the passphrase separate.')),
      'warn')))
}

/* -------------------------------------------------------------- capsule ---- */

function fileBar (label: string, count: string): HTMLElement {
  return h('div', { class: 'file-bar' },
    h('div', { class: 'fb-main' },
      h('span', { class: 'label', text: label }),
      h('span', { class: 'fb-count num', text: count })),
    h('div', { class: 'row' },
      h('button', {
        class: 'btn btn-sm', type: 'button', text: t(l('换文件', 'Replace file')),
        on: { click: () => fileInput.click() }
      }),
      h('button', {
        class: 'btn btn-sm btn-ghost', type: 'button', text: t(l('清空', 'Clear')),
        on: { click: clearAll }
      })))
}

function advancedDetails (slot: Capsule['slots'][number], network: BsvNetwork): HTMLElement {
  return h('details', { class: 'adv' },
    h('summary', { text: t(l('技术信息（地址与交易号）', 'Technical details (addresses & txids)')) }),
    h('div', { class: 'adv-body trust-grid' },
      kv(t(l('保管地址', 'Holding address')), shortHex(slot.holdingAddress, 12, 8)),
      kv(t(l('受益人地址', 'Beneficiary address')), shortHex(slot.beneficiaryAddress, 12, 8)),
      kv(t(l('时间锁交易号', 'Timelock txid')), shortHex(slot.timelockTx.txid)),
      kv(t(l('入金交易号', 'Funding txid')), shortHex(slot.timelockTx.sourceTxid))),
    h('div', { class: 'row mt-md' },
      h('a', {
        class: 'btn btn-sm', href: explorerTxUrl(network, slot.timelockTx.txid),
        attrs: { target: '_blank', rel: 'noopener noreferrer' },
        text: t(l('在区块浏览器看时间锁交易', 'View the timelock transaction'))
      }),
      h('a', {
        class: 'btn btn-sm', href: explorerTxUrl(network, slot.timelockTx.sourceTxid),
        attrs: { target: '_blank', rel: 'noopener noreferrer' },
        text: t(l('看入金交易', 'View the funding transaction'))
      })))
}

function renderCapsule (): HTMLElement {
  const cap = capsule!
  const slot = cap.slots[0]!
  const network = networkOfAddress(slot.holdingAddress)
  const passed = check?.ok === true
  const matured = Math.floor(Date.now() / 1000) >= slot.lockTime
  const one = cap.scheme.threshold === 1
  const claimStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
  const copyStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })

  const hero = h('div', {
    class: `hero${passed ? (matured ? '' : ' pending') : ' danger'}`
  },
    h('div', { class: 'hero-main' },
      h('div', { class: 'hero-top' },
        h('span', { class: `badge badge-${passed ? (matured ? 'matured' : 'pending') : 'spent'}`,
          text: passed
            ? t(matured ? l('已到期', 'Mature') : l('未到期', 'Locked'))
            : t(l('验真失败', 'Invalid')) }),
        h('h2', {
          text: passed
            ? t(matured
              ? l('已到期，可以转账或领取', 'Matured — transfer or claim')
              : l(`已锁定 · ${countdownText(slot.lockTime)}`, `Locked · ${countdownText(slot.lockTime)}`))
            : t(l('凭证未通过本地验真', 'The credential failed local verification'))
        })),
      h('p', { class: 'hero-note', text: passed
        ? t(l('本页不联网查链。广播前请自行在区块浏览器核对入金交易是否仍未花费。', 'This page does not check the chain. Before broadcasting, verify in a block explorer that the funding output is still unspent.'))
        : t(l('下面的信息仅供参考，请勿据此转钱。', 'The details below are for reference only — do not act on them.')) }),
      passed ? h('p', { class: 'hint', text: t(l(`安排：${cap.title} · ${schemeName(cap.scheme.kind)} · ${cap.scheme.threshold}-of-${cap.scheme.totalShares}`, `Arrangement: ${cap.title} · ${schemeName(cap.scheme.kind)} · ${cap.scheme.threshold}-of-${cap.scheme.totalShares}`)) }) : null),
    h('div', { class: 'hero-actions' },
      h('a', {
        class: 'btn btn-sm', href: explorerTxUrl(network, slot.timelockTx.sourceTxid),
        attrs: { target: '_blank', rel: 'noopener noreferrer' },
        text: t(l('核对入金交易', 'Check funding tx'))
      })))

  const summary = h('div', { class: 'summary' },
    sumRow(t(l('名称', 'Name')), cap.title),
    sumRow(t(l('金额', 'Amount')), fmtBsv(slot.satoshis)),
    sumRow(t(l('解锁时间', 'Unlock time')), `${fmtLockTime(slot.lockTime)} · ${countdownText(slot.lockTime)}`),
    sumRow(t(l('共管方式', 'Shared control')), `${schemeName(cap.scheme.kind)} · ${cap.scheme.threshold}-of-${cap.scheme.totalShares}`))

  const errors = !passed && check != null
    ? h('div', { class: 'callout warn mt-md' },
      h('strong', { text: t(l('验真未通过：', 'Verification failed:')) }),
      h('ul', { class: 'err-list' }, ...check.errors.map(error => h('li', { text: fileErrorMessage(error) }))))
    : null

  /* ① broadcast the signed timelock transaction */
  const broadcastCard = h('div', { class: 'action-card mt-lg' },
    h('h3', { text: t(l('① 广播时间锁交易', '① Broadcast the timelock transaction')) }),
    h('p', { class: 'meta', text: t(matured
      ? l('这笔交易已经签名。复制原文去任意钱包或区块浏览器广播；广播后钱按约定先到受益人地址，领取到你自己的地址是下方第②步——须等 ① 获得首个确认后再广播 ②。', 'This transaction is already signed. Copy it into any wallet or block explorer to broadcast; the funds first move to the beneficiary address as arranged — step ② below claims them to your own address, and ② should be broadcast only after ① has its first confirmation.')
      : l(`还没到解锁时间（${fmtLockTime(slot.lockTime)}）。到点后重开这个文件，就能复制原文去广播。`, `The unlock time (${fmtLockTime(slot.lockTime)}) has not arrived. Reopen this file after that time to copy the raw transaction and broadcast it.`)) }),
    matured
      ? h('details', { class: 'adv' },
        h('summary', { text: t(l('展开时间锁交易原文', 'Show the timelock raw transaction')) }),
        h('div', { class: 'adv-body' }, rawTxBlock(slot.timelockTx.rawTxHex, copyStatus, t(l('复制时间锁交易原文', 'Copy timelock raw tx')))))
      : null,
    copyStatus)

  /* ② combine + claim (spends the timelock output to the user's address) */
  const claimHost = h('div')
  if (passed) renderClaim(claimHost, claimStatus, matured, one, cap, network)

  return h('div', null,
    fileBar(t(l('已载入 凭证', 'Loaded credential')), `${cap.title} · #${cap.scheme.shareIndex}/${cap.scheme.totalShares}`),
    dropZoneCompact(),
    hero,
    h('div', { class: 'mt-lg' }, summary),
    advancedDetails(slot, network),
    errors,
    passed ? broadcastCard : null,
    passed ? h('div', { class: 'mt-lg' }, claimHost) : null)
}

function dropZoneCompact (): HTMLElement {
  const zone = h('div', {
    class: 'drop compact', attrs: { role: 'button', tabindex: '0', 'aria-label': t(l('换一个文件', 'Load another file')) },
    on: {
      click: () => fileInput.click(),
      keydown: (ev: Event) => {
        const key = (ev as KeyboardEvent).key
        if (key === 'Enter' || key === ' ') { ev.preventDefault(); fileInput.click() }
      },
      dragover: (ev: Event) => { ev.preventDefault(); zone.classList.add('over') },
      dragleave: () => zone.classList.remove('over'),
      drop: (ev: Event) => {
        ev.preventDefault()
        zone.classList.remove('over')
        const file = (ev as DragEvent).dataTransfer?.files?.[0]
        if (file != null) void loadFile(file)
      }
    }
  }, h('span', { class: 'fname', text: t(l('换一个文件，或点此选择', 'Load another file, or click to choose')) }))
  return zone
}

function makeShareRow (index: number, fixed: Capsule | null, onChange: () => void, status: HTMLElement): ShareRow {
  const passInput = h('input', {
    type: 'password', autocomplete: 'off',
    attrs: { 'aria-label': t(l(`第 ${index + 1} 份凭证的口令`, `Passphrase for credential ${index + 1}`)) },
    placeholder: t(l('这份凭证的口令', 'This credential’s passphrase')),
    on: { input: onChange }
  })

  const row: ShareRow = { capsule: fixed, passInput, drop: h('div') }

  if (fixed != null) {
    row.drop = h('div', { class: 'file-card' },
      h('div', { class: 'fc-main' },
        h('div', { class: 'fc-title', text: t(l(`份额 #${fixed.scheme.shareIndex}`, `Share #${fixed.scheme.shareIndex}`)) }),
        h('div', { class: 'fc-meta', text: t(l('已载入，验真通过', 'Loaded and verified')) })))
    return row
  }

  const input = h('input', {
    type: 'file', accept: '.json,application/json', style: 'display:none',
    on: { change: () => {
      const file = input.files?.[0]
      if (file == null) return
      void file.text().then(async text => {
        try {
          const loaded = await openFile(text)
          if (loaded.kind !== 'capsule') throw new Error(t(l('这是管理文件，不是受益人凭证', 'This is a manager file, not a beneficiary credential')))
          if (!loaded.check.ok) throw new Error(loaded.check.errors.join('; '))
          if (capsule != null && loaded.capsule.trustId !== capsule.trustId) throw new Error(t(l('编号不一致，不是同一份安排', 'IDs don’t match — different arrangements')))
          if (capsule != null && loaded.capsule.scheme.shareIndex === capsule.scheme.shareIndex) throw new Error(t(l('这是同一份凭证，请换另一份', 'That is the same credential — load a different share')))
          row.capsule = loaded.capsule
          dropNode.classList.add('filled')
          dropNode.replaceChildren(
            h('span', { class: 'fname', text: file.name }),
            h('span', { class: 'fmeta', text: t(l(`份额 ${loaded.capsule.scheme.shareIndex} / ${loaded.capsule.scheme.totalShares} · 编号 ${fingerprint(loaded.capsule.trustId)}`, `Share ${loaded.capsule.scheme.shareIndex} of ${loaded.capsule.scheme.totalShares} · ID ${fingerprint(loaded.capsule.trustId)}`)) }))
          onChange()
        } catch (err) {
          setStatus(status, isDigestError(err)
            ? fileErrorMessage(err)
            : t(l(`凭证校验失败：${String(err)}`, `Credential failed verification: ${String(err)}`)), 'err')
        }
      })
    } }
  })
  const dropNode = h('button', {
    class: 'drop compact', type: 'button', text: t(l(`点击放入第 ${index + 1} 份凭证`, `Choose credential ${index + 1}`)),
    on: { click: () => input.click() }
  })
  row.drop = h('div', null, dropNode, input)
  return row
}

function renderClaim (
  host: HTMLElement,
  status: HTMLElement,
  matured: boolean,
  one: boolean,
  cap: Capsule,
  network: BsvNetwork
): void {
  const title = one ? t(l('② 领取', '② Claim')) : t(l('② 拼合领取', '② Combine & claim'))

  if (!matured) {
    mount(host, h('div', { class: 'action-card' },
      h('h3', { text: title }),
      h('p', { class: 'meta', text: t(l('到期后才能领取。到那天重开这个文件，放入凭证和口令即可。', 'Claiming is available only after maturity. Reopen this file that day with the credential and its passphrase.')) })))
    return
  }

  const threshold = cap.scheme.threshold
  const rows: ShareRow[] = []
  const out = h('div')
  const addrInput = h('input', {
    type: 'text', autocomplete: 'off', placeholder: t(l('粘贴你的 BSV 地址', 'Paste your BSV address')),
    attrs: { spellcheck: 'false' },
    on: { input: () => { refresh() } }
  })
  const fee = feeInput()
  const splitToggle = h('input', { type: 'checkbox' })
  const splitInputs = Array.from({ length: threshold }, (_, index) => h('input', {
    type: 'text', autocomplete: 'off', placeholder: t(l('粘贴你的 BSV 地址', 'Paste your BSV address')),
    attrs: { spellcheck: 'false', 'aria-label': t(l(`第 ${index + 1} 份的领取地址`, `Address for share ${index + 1}`)) },
    on: { input: () => refresh() }
  }))
  const addrHost = h('div')
  const splitHint = h('p', { class: 'hint', text: t(l('勾选后每份凭证填一个地址，金额平均分配。', 'When checked, each credential gets its own address and the amount splits evenly.')), hidden: true })
  const submit = h('button', {
    class: 'btn btn-primary', type: 'button', text: t(one ? l('生成领取交易', 'Build the claim') : l('拼合领取', 'Combine & claim')),
    disabled: true,
    on: { click: () => { void claim() } }
  })

  function paintAddresses (): void {
    if (splitToggle.checked) {
      mount(addrHost, ...splitInputs.map((input, index) => h('div', { class: 'field' },
        h('label', { text: t(l(`第 ${index + 1} 份的领取地址`, `Address for share ${index + 1}`)) }), input)))
    } else {
      mount(addrHost, h('div', { class: 'field' },
        h('label', { text: t(l('领取地址（全部金额付到这里）', 'Claim address (the full amount goes here)')) }), addrInput))
    }
    splitHint.hidden = !splitToggle.checked
    refresh()
  }

  function ready (): boolean {
    if (rows.length < threshold) return false
    if (rows.some(row => row.capsule == null || row.passInput.value === '')) return false
    const addresses = splitToggle.checked ? splitInputs.map(input => input.value.trim()) : [addrInput.value.trim()]
    return addresses.every(address => address !== '')
  }

  function refresh (): void {
    submit.disabled = !ready()
  }

  async function claim (): Promise<void> {
    if (!ready()) return
    const addresses = splitToggle.checked
      ? splitInputs.map(input => input.value.trim())
      : [addrInput.value.trim()]
    try {
      const feeSats = feeOf(fee)
      const result = normalizeTx(await buildClaim(
        rows.map(row => row.capsule!),
        rows.map(row => row.passInput.value),
        addresses,
        network,
        feeSats
      ))
      mount(out, rawTxBlock(result.rawHex, status, t(l('复制领取交易原文', 'Copy claim raw tx'))))
      setStatus(status, result.txid != null
        ? t(l(`领取交易已生成 · txid ${result.txid} · 先广播 ①，再广播这笔。`, `Claim built · txid ${result.txid} · broadcast ① first, then this transaction.`))
        : t(l('领取交易已生成 · 先广播 ①，再广播这笔。', 'Claim built · broadcast ① first, then this transaction.')))
    } catch (err) {
      setStatus(status, t(l(`拼合领取失败：${String(err)}`, `Could not combine and claim: ${String(err)}`)), 'err')
    }
  }

  // The credential that opened the page is share #1; only the remaining shares are picked here.
  rows.push(makeShareRow(0, cap, refresh, status))
  for (let i = 1; i < threshold; i += 1) {
    rows.push(makeShareRow(i, null, refresh, status))
  }

  splitToggle.addEventListener('change', paintAddresses)
  paintAddresses()

  mount(host, h('div', { class: 'action-card' },
    h('h3', { text: title }),
    h('p', { class: 'meta', text: t(l('口令只在本页解开分片。默认全部金额付到一个地址；勾选分账才平均分配。', 'Passphrases unseal the shares on this page only. By default the full amount goes to one address; splitting is opt-in.')) }),
    h('div', { class: 'mt-md' }, ...rows.map((row, index) => h('div', { class: 'field' },
      h('label', {
        text: t(l(
          `第 ${row.capsule?.scheme.shareIndex ?? index + 1} 份凭证`,
          `Credential ${row.capsule?.scheme.shareIndex ?? index + 1}`
        ))
      }),
      row.drop,
      h('div', { class: 'field mt-sm' },
        h('label', { text: t(l('口令', 'Passphrase')) }), row.passInput)))),
    h('label', { class: 'check-inline' }, splitToggle, h('span', { text: t(l('平均分到多个地址', 'Split evenly across addresses')) })),
    splitHint,
    addrHost,
    feeField(fee),
    h('div', { class: 'row' }, submit),
    out,
    status))
}

/* -------------------------------------------------------------- manager ---- */

function managerSlot (file: ManagerFile) {
  return file.slots[0]!
}

function renderManager (): HTMLElement {
  const file = managerFile!
  const slot = managerSlot(file)
  const network = networkOfAddress(slot.holdingAddress)
  const unlockStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
  const withdrawStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
  const rescheduleStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })

  const summary = h('div', { class: 'summary' },
    sumRow(t(l('名称', 'Name')), file.title),
    sumRow(t(l('金额', 'Amount')), fmtBsv(slot.satoshis)),
    sumRow(t(l('解锁时间', 'Unlock time')), `${fmtLockTime(slot.lockTime)} · ${countdownText(slot.lockTime)}`),
    sumRow(t(l('共管方式', 'Shared control')), `${schemeName(file.scheme.kind)} · ${file.scheme.threshold}-of-${file.scheme.totalShares}`))

  const head = [
    fileBar(t(l('已载入 管理文件', 'Loaded manager file')), file.title),
    dropZoneCompact(),
    h('div', { class: 'section-bar mt-lg' },
      h('h2', { text: t(l('设立人管理文件', 'Settlor manager file')) }),
      managerUnlocked
        ? h('span', { class: 'badge badge-locked', text: t(l('已解锁', 'Unlocked')) })
        : h('span', { class: 'meta num', text: fingerprint(file.trustId) })),
    callout(t(l('关于这个文件', 'About this file')), t(l('这份文件承载撤回权；平台消失也能离线撤回或改期。', 'This file carries your withdrawal rights — withdraw or reschedule offline even if the platform disappears.')), 'seal'),
    h('div', { class: 'mt-lg' }, summary),
    advancedDetails(slot, network)
  ]

  if (!managerUnlocked) {
    const input = h('input', {
      type: 'password', autocomplete: 'off', placeholder: t(l('至少 8 位', 'At least 8 characters')),
      attrs: { 'aria-label': t(l('管理口令', 'Manager passphrase')) }
    })
    return h('div', null,
      ...head,
      h('div', { class: 'action-card mt-lg' },
        h('h3', { text: t(l('先解锁管理权限', 'Unlock manager actions')) }),
        h('p', { class: 'meta', text: t(l('输入创建时设置的管理口令。口令只在本地校验，不会发送到任何地方。', 'Enter the manager passphrase you set when creating this file. It is checked locally and never sent anywhere.')) }),
        h('div', { class: 'field mt-md' },
          h('label', { text: t(l('管理口令', 'Manager passphrase')) }), input),
        h('div', { class: 'row' },
          h('button', {
            class: 'btn btn-primary', type: 'button', text: t(l('解锁', 'Unlock')),
            on: {
              click: () => {
                void (async () => {
                  try {
                    const value = input.value
                    if (value.length < 8) throw new Error(t(l('管理口令至少 8 位', 'Manager passphrase must be at least 8 characters')))
                    setStatus(unlockStatus, t(l('正在校验管理口令…', 'Checking the manager passphrase…')))
                    const ok = await verifyManagerPassphrase(file, value, network)
                    if (!ok) {
                      setStatus(unlockStatus, t(l('管理口令不对，或文件已损坏。', 'Wrong manager passphrase, or the file is damaged.')), 'err')
                      return
                    }
                    managerPass = value
                    managerUnlocked = true
                    renderWork()
                  } catch (err) {
                    setStatus(unlockStatus, String(err), 'err')
                  }
                })()
              }
            }
          })),
        unlockStatus))
  }

  const returnAddr = h('input', {
    type: 'text', autocomplete: 'off', placeholder: t(l('留空则退回保管地址', 'Blank = back to the holding address')), attrs: { spellcheck: 'false' }
  })
  const withdrawFee = feeInput()
  const newDate = h('input', { type: 'date', value: defaultDate() })
  // 改期是两笔交易：撤回（即播）与新时间锁（远期）各一个费率输入。
  const rescheduleCancelFee = feeInput()
  const rescheduleLockFee = feeInput(LONG_HORIZAN_FLOOR_SATS)
  const withdrawOut = h('div')
  const cancelHost = h('div')
  const rescheduleOut = h('div')

  async function doWithdraw (): Promise<void> {
    try {
      const feeSats = feeOf(withdrawFee)
      setStatus(withdrawStatus, t(l('正在签署撤回交易…', 'Signing the withdrawal…')))
      const tx = normalizeTx(await buildWithdraw(file, managerPass, returnAddr.value.trim(), network, feeSats))
      mount(withdrawOut, rawTxBlock(tx.rawHex, withdrawStatus, t(l('复制撤回交易原文', 'Copy withdrawal raw tx'))))
      setStatus(withdrawStatus, t(l('撤回交易已生成。广播上链后，所有凭证作废。', 'Withdrawal built. Once it is on chain, every credential is void.')))
    } catch (err) {
      setStatus(withdrawStatus, t(l(`撤回失败：${String(err)}`, `Withdrawal failed: ${String(err)}`)), 'err')
    }
  }

  async function doReschedule (): Promise<void> {
    const value = newDate.value
    const ms = Date.parse(`${value}T00:00:00Z`)
    const lockTime = Math.floor(ms / 1000)
    if (!Number.isFinite(ms) || lockTime < 500_000_000 || lockTime <= Math.floor(Date.now() / 1000)) {
      setStatus(rescheduleStatus, t(l('请选择将来的新解锁日期', 'Pick a future unlock date')), 'err')
      return
    }
    try {
      const cancelFeeSats = feeOf(rescheduleCancelFee)
      const lockFeeSats = feeOf(rescheduleLockFee)
      setStatus(rescheduleStatus, t(l('正在签署撤回与新锁定交易…', 'Signing the withdrawal and the new lock…')))
      const result = await buildReschedule(file, managerPass, lockTime, network, cancelFeeSats, lockFeeSats)
      const cancel = normalizeTx(result.cancel)
      const lock = normalizeTx(result.lock)
      const downloads = h('div', { class: 'row mt-sm' },
        ...(result.capsules ?? []).map((cap, index) => h('button', {
          class: 'btn btn-sm', type: 'button',
          text: t(l(`下载第 ${index + 1} 份新凭证`, `Download new share ${index + 1}`)),
          on: { click: () => downloadText(`trust-share-${index + 1}.json`, serializeCap(cap)) }
        })),
        h('button', {
          class: 'btn btn-sm btn-primary', type: 'button', text: t(l('下载新管理文件', 'Download new manager file')),
          on: { click: () => downloadText('trust-manager.json', serializeMgr(result.manager)) }
        }))

      mount(cancelHost, h('div', { class: 'field' },
        h('label', { text: t(l('① 撤回交易', '① Withdrawal tx')) }),
        h('div', { class: 'rawtx num', text: cancel.rawHex }),
        h('div', { class: 'row mt-sm' }, copyRawControl(cancel.rawHex, rescheduleStatus, t(l('复制 ① 原文', 'Copy ① raw tx'))))))
      mount(rescheduleOut,
        h('div', { class: 'field' },
          h('label', { text: t(l('② 新锁定交易', '② New lock tx')) }),
          h('div', { class: 'rawtx num', text: lock.rawHex }),
          h('div', { class: 'row mt-sm' }, copyRawControl(lock.rawHex, rescheduleStatus, t(l('复制 ② 原文', 'Copy ② raw tx')))),
          h('p', { class: 'hint', text: t(l('必须按顺序广播：先 ①，确认进链后再 ②。', 'Broadcast in order: ① first, then ② after it is confirmed.')) })),
        h('div', { class: 'callout seal mt-md' },
          h('strong', { text: t(l('新文件已生成，请在广播前下载。', 'New files are ready — download them before broadcasting.')) }),
          h('p', { class: 'hint', text: t(l('受益人口令不变；① 进链的瞬间，旧凭证作废。', 'The beneficiaries’ passphrases are unchanged; old credentials are void the moment ① is on chain.')) }),
          downloads))
      setStatus(rescheduleStatus, t(l('两笔交易和新文件都已生成，按 ① ② 顺序广播。', 'Both transactions and the new files are ready — broadcast ① then ②.')))
    } catch (err) {
      setStatus(rescheduleStatus, t(l(`改期失败，资金未动（口令可能不对）：${String(err)}`, `Reschedule failed, funds untouched (the passphrase may be wrong): ${String(err)}`)), 'err')
    }
  }

  // Withdrawal and reschedule spend the same funding UTXO, so two side-by-side
  // cards read as independent operations. Same picker + single contextual form
  // as the hosted workbench: one selected action at a time, shared caption.
  let action: 'withdraw' | 'reschedule' = 'withdraw'
  const actionBar = h('div', { class: 'row', attrs: { role: 'group' } })
  const actionPanel = h('div', { class: 'mt-md' })

  function actionButton (id: 'withdraw' | 'reschedule', label: L): HTMLElement {
    return h('button', {
      class: action === id ? 'btn btn-primary' : 'btn',
      type: 'button', text: t(label),
      attrs: { 'aria-pressed': action === id ? 'true' : 'false' },
      on: {
        click: () => {
          if (action === id) return
          action = id
          renderAction()
        }
      }
    })
  }

  function renderAction (): void {
    mount(actionBar,
      actionButton('withdraw', l('撤回资金', 'Withdraw the funds')),
      actionButton('reschedule', l('改成新的解锁日期', 'Move the unlock date')))
    mount(actionPanel, action === 'withdraw'
      ? h('div', { class: 'action-card' },
        h('h3', { text: t(l('撤回资金', 'Withdraw the funds')) }),
        h('p', { class: 'meta', text: t(l('立即把保管地址里的资金付给指定地址。留空则退回保管地址。撤回上链后，所有凭证作废。', 'Immediately pay the funds at the holding address to an address you choose. Leave it blank to send them back to the holding address. Once on chain, every credential is void.')) }),
        h('div', { class: 'field mt-md' },
          h('label', { text: t(l('回款地址（可留空）', 'Payout address (optional)')) }), returnAddr),
        feeField(withdrawFee),
        h('button', {
          class: 'btn btn-danger', type: 'button', text: t(l('生成撤回交易', 'Build withdrawal')),
          on: { click: () => { void doWithdraw() } }
        }),
        withdrawStatus,
        withdrawOut)
      : h('div', { class: 'action-card danger' },
        h('h3', { text: t(l('改成新的解锁日期', 'Move the unlock date')) }),
        h('p', { class: 'meta', text: t(MANAGER_COPY.rescheduleMechanic) }),
        h('div', { class: 'action-row mt-md' },
          h('div', { class: 'field field-inline grow' },
            h('label', { text: t(l('新解锁日期', 'New unlock date')) }), newDate),
          h('button', {
            class: 'btn btn-primary', type: 'button', text: t(l('生成改期交易', 'Build reschedule')),
            on: { click: () => { void doReschedule() } }
          })),
        feeField(rescheduleCancelFee, FEE_COPY.cancelLabel, 'instant'),
        feeField(rescheduleLockFee, FEE_COPY.lockLabel, 'long'),
        rescheduleStatus,
        cancelHost,
        rescheduleOut))
  }

  renderAction()

  return h('div', null,
    ...head,
    h('div', { class: 'mt-lg' },
      actionBar,
      h('p', { class: 'hint mt-sm', text: t(MANAGER_COPY.actionsShared) }),
      actionPanel))
}

function defaultDate (): string {
  const date = new Date()
  date.setFullYear(date.getFullYear() + 1)
  return date.toISOString().slice(0, 10)
}

/* -------------------------------------------------------------- router ---- */

function renderWork (): void {
  const error = loadError != null
    ? callout(t(l('无法打开这个文件：', 'Could not open this file:')), loadError, 'warn')
    : null
  if (managerFile != null) {
    mount(work, error, renderManager())
  } else if (capsule != null) {
    mount(work, error, renderCapsule())
  } else {
    mount(work, error, emptyState())
  }
}

function render (): void {
  renderShell()
  renderWork()
}

// No in-page language control: `initLang()` resolved the language before the
// first render, so this page renders once.
render()
