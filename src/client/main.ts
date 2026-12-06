/**
 * BitSPV Trust — hosted SPA v1 (Local-First, zero server-side user data).
 *
 * DESIGN.md is the contract. Two jobs on one origin:
 *   #/new  — a 3-step setup (details → passphrases → review & pay) that ends in a
 *            completion screen holding every generated file. Confirmations are a
 *            NON-BLOCKING badge, never a gate.
 *   #/open — drop a credential (.trust.json) or the settlor manager file and get a
 *            state-driven workbench: verify, read chain state, broadcast, claim,
 *            withdraw or hard-reschedule (which re-emits fresh files offline).
 *
 * All user-facing copy lives here as bilingual {zh,en} pairs (CONTRIBUTING.md 约束 13);
 * t() resolves at render time. The language itself has no in-page control — it is
 * resolved once at load by `initLang()` (`?lang=`, stored choice, browser locale).
 * No server draft, no login, no email. Key material never leaves this page.
 */

import { h, mount, setStatus } from '../shared/dom.ts'
import { estimateTxFeeSats, longHorizonFeeSats, FALLBACK_RATE_SATS_PER_KB } from '../shared/fee-rate.ts'
import { fmtBsv, fmtLockTime, fingerprint, shortHex } from '../shared/format.ts'
import { l, t, FEE_COPY, BROADCAST_COPY, MANAGER_COPY, fileErrorMessage, type L } from '../shared/i18n.ts'
import { serializeCapsule, verifyCapsuleSet, withCapsuleDigest } from '../core/capsule.ts'
import { buildManagerFile, serializeManagerFile, type ManagerFile } from '../core/manager.ts'
import { deriveHoldingKey, splitBeneficiaryKey, sealShare } from '../core/keys.ts'
import { buildTimelockTx } from '../core/transactions.ts'
import { networkFromHealth, networkOfAddress, type BsvNetwork } from '../core/network.ts'
import { DEFAULT_AMOUNT_BSV, DEFAULT_NETWORK, TESTNET_UNLOCK_MINUTES } from '../shared/config.ts'
import { schemeOf, type Capsule, type Slot, type SchemeKind } from '../core/types.ts'
import {
  openFile, readOnChain, buildWithdraw, buildReschedule, buildClaim, verifyManagerPassphrase,
  DEFAULT_FEE_SATS, validateFeeSats
} from '../shared/manage.ts'
import { createOnlineChainReader } from './chain-reader.ts'
import { health, chainTx, broadcast, sourceTx, fetchFeeRateSatsPerKb, chainMTP, guardBroadcastByMtp, type FeeRateResult } from './api.ts'
import { payToAddress, ensureFunding, type FundingResult } from './wallet.ts'
import { addressQrDataUrl } from './qr.ts'

/* ------------------------------------------------------------------ copy ---- */
/* Every string the user can see is an {zh,en} pair; resolved via t()/tf() at
 * render time so a language switch is a single re-render. */

const T = {
  brand: 'BitSPV Trust',
  nav: {
    new: l('新建安排', 'New arrangement'),
    open: l('打开文件', 'Open a file'),
    haveFile: l('我已有文件 →', 'I already have a file →'),
    backNew: l('← 新建一份安排', '← New arrangement')
  },
  new: {
    title: l('存一笔钱，定个日子', 'Put money aside, pick a date'),
    lede: l(
      '到那天，钱按你写下的方式走。只有你能撤回或改期，平台碰不到这笔钱。付完款当场生成文件，不用等确认。',
      'On that day it goes exactly as you wrote it. Only you can withdraw or reschedule — the platform can’t touch the money. Files are generated on the spot; no confirmation wait.'
    ),
    trust: [
      l('本地生成', 'Generated locally'),
      l('文件不上传', 'Files never uploaded'),
      l('到期本人广播', 'Beneficiary broadcasts'),
      l('交易随时可查', 'Verifiable on-chain')
    ],
    steps: [
      l('内容', 'Details'),
      l('口令', 'Passphrases'),
      l('核对支付', 'Review'),
      l('完成', 'Done')
    ],

    /* step 1 */
    step1Title: l('先定下这笔安排', 'Set up the arrangement'),
    step1Hint: l('金额、解锁时间和共管方式，决定这笔钱什么时候、由谁能领。', 'Amount, unlock time and shared control decide when the money can be claimed and by whom.'),
    templateLabel: l('常见场景（只预填档位与时间）', 'Common scenario (only tier and time are filled in)'),
    templates: [
      { pair: l('给自己定期锁仓', 'Lock away for myself'), kind: '1-of-1' as SchemeKind, years: 1 },
      { pair: l('家人应急灾备', 'Family emergency fund'), kind: '2-of-3' as SchemeKind, years: 2 },
      { pair: l('双人共管金库', 'Two-person vault'), kind: '2-of-2' as SchemeKind, years: 1 }
    ],
    nameLabel: l('安排名称', 'Arrangement name'),
    namePlaceholder: l('小满的大学教育金', 'Xiaoman’s college fund'),
    amountLabel: l('金额（BSV）', 'Amount (BSV)'),
    dateLabel: l('解锁日期', 'Unlock date'),
    minutesLabel: l('解锁时间（分钟后）', 'Unlock in (minutes)'),
    minutesHint: l('测试网默认 30 分钟，方便快速走完锁定与领取流程。', 'Testnet defaults to 30 minutes so you can run the lock-and-claim flow quickly.'),
    schemeLabel: l('共管方式', 'Shared control'),
    schemes: [
      { k: '1-of-1' as SchemeKind, name: l('单人领取', 'One person'), desc: l('一份凭证就是完整钥匙', 'One credential is the whole key') },
      { k: '2-of-2' as SchemeKind, name: l('双人共管', 'Two together'), desc: l('两份都在才能领取', 'Both required to claim') },
      { k: '2-of-3' as SchemeKind, name: l('三人互备', 'Three, any two'), desc: l('任意两份可领，多一份备份', 'Any two can claim; one spare') }
    ],
    next: l('下一步：设置口令', 'Next: set passphrases'),

    /* step 2 */
    step2Title: l('设置两个口令', 'Set two passphrases'),
    step2Hint: l('凭证口令交给受益人，管理口令只属于你。两个都不要写进文件，也不要用同一个。', 'The credential passphrase goes to the beneficiary; the manager one is yours alone. Never put either inside a file, and never reuse one for both.'),
    credLabel: l('凭证口令（≥ 8 位）', 'Credential passphrase (8+ characters)'),
    credConfirmLabel: l('再输一次凭证口令', 'Repeat the credential passphrase'),
    credHint: l('领取时要用；换个渠道单独告诉受益人。', 'Needed to claim — pass it to the beneficiary through a separate channel.'),
    managerLabel: l('管理口令（≥ 8 位，且与凭证口令不同）', 'Manager passphrase (8+ chars, different)'),
    managerConfirmLabel: l('再输一次管理口令', 'Repeat the manager passphrase'),
    managerHint: l('撤回和改期都靠它，自己收好。', 'Withdrawal and rescheduling depend on it — keep it safe.'),
    noteLabel: l('附言（可选，只写进凭证文件）', 'Note (optional, written only into the credential files)'),
    notePlaceholder: l('这笔钱是留给……', 'This money is for…'),
    deliveryTitle: l('将生成这些文件', 'Files that will be created'),
    deliveryOne: l('1 份凭证（唯一一份，交给受益人）', '1 credential (the only copy — give it to the beneficiary)'),
    deliveryMulti: l('{n} 份凭证（任意 {k} 份可领，其余是备份）', '{n} credentials (any {k} can claim; the rest are spares)'),
    deliveryManager: l('1 份管理文件（只给你自己，与凭证分开存放）', '1 manager file (yours alone, stored apart from the credentials)'),
    back: l('上一步', 'Back'),
    nextReview: l('下一步：核对', 'Next: review'),

    /* step 3 */
    step3Title: l('核对后支付', 'Review, then pay'),
    step3Hint: l('支付后立即在本地生成全部文件。区块确认只是徽章，不会拦住你。', 'Every file is generated locally right after payment. Block confirmations are only a badge — they never block you.'),
    summaryTitle: l('安排摘要', 'Arrangement summary'),
    sumName: l('名称', 'Name'),
    sumAmount: l('金额', 'Amount'),
    sumUnlock: l('解锁时间', 'Unlock time'),
    sumScheme: l('共管方式', 'Shared control'),
    sumFiles: l('生成文件', 'Files'),
    filesValue: l('{n} 份凭证 + 1 份管理文件', '{n} credentials + 1 manager file'),
    warning: l('口令无法找回：文件加上口令才能领取，两边都要保管好。管理文件丢了就改不了期，也撤不回。', 'Passphrases cannot be recovered: claiming needs both the file and its passphrase. Lose the manager file and you can no longer withdraw or reschedule.'),
    payBtn: l('连接钱包并支付 {amount}', 'Connect wallet & pay {amount}'),
    manualSummary: l('没有 BRC-100 钱包？手动转账', 'No BRC-100 wallet? Send manually'),
    manualHint: l('先显示保管地址，用任意钱包转账，再把交易号贴回来。密钥仍然只在这台设备上生成。', 'Show the holding address, send from any wallet, then paste the transaction id back. Keys are still generated only on this device.'),
    showAddress: l('显示收款地址', 'Show the receiving address'),
    addressLabel: l('保管地址（转这个地址）', 'Holding address (send here)'),
    copyAddress: l('复制地址', 'Copy address'),
    txidLabel: l('转账交易号（txid）', 'Transaction id (txid)'),
    txidPlaceholder: l('64 位十六进制', '64 hex characters'),
    manualSubmit: l('我已转账，继续', 'I have sent it — continue'),
    manualNotFound: l('还查不到这笔交易，请等它广播后再试。', 'This transaction is not visible yet — wait for it to broadcast, then try again.'),

    /* step 4 */
    doneTitle: l('文件已生成', 'Files generated'),
    doneBody: l(
      '两份文件已生成。请逐个点击下载，两份都拿到之前不要关闭本页。',
      'Both files are ready. Click each one to download — keep this page open until you have both.'
    ),
    doneWait: l('先等至少 1 个确认，再把凭证交出去。', 'Wait for at least 1 confirmation before handing out credentials.'),
    doneReady: l('入金已有确认，凭证可以交出去了。', 'The funding is confirmed — the credential is safe to hand out now.'),
    confirmPrefix: l('入金确认：', 'Funding confirmations:'),
    filesTitle: l('下载文件', 'Download the files'),
    shareFile: l('第 {i} 份凭证', 'Credential {i}'),
    shareFileNoteOne: l('唯一一份，交给受益人', 'The only copy — give it to the beneficiary'),
    shareFileNote: l('交给一个人；任意 {k} 份可领', 'Give it to one person; any {k} can claim'),
    managerFile: l('管理文件', 'Manager file'),
    managerFileNote: l('只给自己，和凭证分开存放', 'For you alone — store it apart from the credentials'),
    nextTitle: l('接下来', 'What happens next'),
    next1: l('等至少 1 个确认，再把凭证交出去。', 'Wait for at least 1 confirmation before handing out credentials.'),
    next2: l('凭证口令换个渠道单独告诉对方，别和文件一起发。', 'Send each passphrase through a separate channel — never with the file.'),
    next3: l('到期后由受益人自己广播领取；本工具不代播、不提醒。', 'At maturity the beneficiary broadcasts the claim. This tool does not broadcast or remind.'),
    rescueTitle: l('自救：复制交易原文', 'Fallback: copy the raw transactions'),
    openLink: l('打开文件核验 →', 'Open a file to verify →'),
    again: l('再创建一份', 'Create another'),

    footnote: l('共管只发生在链下；链上自始至终是一笔普通转账，任何钱包都能识别。', 'Sharing happens off-chain; on-chain it is always a plain transfer any wallet can read.')
  },
  open: {
    title: l('打开文件，就是工作台', 'Drop a file, get a workbench'),
    lede: l('拖入凭证或管理文件，验真、查链上状态、领取或撤回都在这里完成。', 'Drop a credential or manager file — verification, chain status, claim and withdrawal all happen here.'),
    dropTitle: l('把 .trust.json 或 trust-manager.json 拖进来', 'Drop a .trust.json or trust-manager.json here'),
    dropHint: l('也可以点击选择文件；可一次放入多份凭证用于拼合。', 'Or click to choose files; load several credentials at once to combine them.'),
    choose: l('选择文件', 'Choose files'),
    addFile: l('添加凭证', 'Add credential'),
    replace: l('换文件', 'Replace file'),
    clear: l('清空', 'Clear'),
    emptyHelp: l('两种文件，两种用途', 'Two kinds of files, two jobs'),
    emptyCred: l('受益人凭证：验真、看链上状态、到期后领取。', 'Beneficiary credential: verify it, check chain status, claim at maturity.'),
    emptyManager: l('设立人管理文件：撤回资金，或改成新的解锁日期。', 'Settlor manager file: withdraw the funds, or move the unlock date.'),
    emptyCombine: l('多人共管时，把多份凭证一起拖进来就能拼合领取。', 'For shared control, drop several credentials together to combine and claim.'),
    loadedFiles: l('已载入', 'Loaded'),
    loadedCapsules: l('{n} 份凭证', '{n} credentials'),
    loadedManager: l('管理文件', 'Manager file'),
    enoughShares: l('{m}/{n} 份已齐', '{m}/{n} loaded'),
    verifyOk: l('验真通过', 'Verification passed'),
    verifyFail: l('验真未通过', 'Verification failed'),
    verifyBody: l('文件结构与已签交易一致。', 'The file structure and the signed transaction agree.'),
    verifyNote: l('验真、拼合、签名都在本页内存中完成，私钥不上传。', 'Verification, combining and signing happen in this page’s memory — keys are never uploaded.'),
    summary: l('安排摘要', 'Arrangement summary'),
    titleLabel: l('名称', 'Name'),
    amountLabel: l('金额', 'Amount'),
    dateLabel: l('解锁时间', 'Unlock time'),
    schemeLabel: l('共管方式', 'Shared control'),
    holdingLabel: l('保管地址', 'Holding address'),
    beneficiaryLabel: l('受益人地址', 'Beneficiary address'),
    txidLabel: l('时间锁交易号', 'Timelock txid'),
    sourceLabel: l('入金交易号', 'Funding txid'),
    advanced: l('技术信息（地址与交易号）', 'Technical details (addresses & txids)'),
    chain: {
      title: l('链上状态', 'On-chain status'),
      refresh: l('刷新状态', 'Refresh status'),
      pendingBadge: l('待确认', 'Pending'),
      lockedBadge: l('已锁定', 'Locked'),
      maturedBadge: l('可领取', 'Claimable'),
      unbroadcastBadge: l('未广播', 'Not broadcast'),
      spentBadge: l('已失效', 'Void'),
      invalidBadge: l('验真失败', 'Invalid'),
      unknownBadge: l('状态未知', 'Unknown'),
      pending: l('入金等待确认', 'Funding awaiting confirmation'),
      pendingNote: l('入金还没确认，先别把凭证交出去。', 'Funding not confirmed yet — hold off handing out the credential.'),
      locked: l('已锁定', 'Locked'),
      lockedNote: l('资金已锁定，等待解锁日。', 'Funds are locked until the unlock date.'),
      matured: l('已到期，可以领取', 'Matured — ready to claim'),
      maturedNote: l('时间锁交易已上链。把金额领取到你自己的地址即可。', 'The timelock transaction is on chain. Claim the amount to an address you control.'),
      unbroadcast: l('已到期，但还没广播', 'Matured — not broadcast yet'),
      unbroadcastNote: l('解锁时间已过，但时间锁交易还没上链，钱大概率还在保管地址。先广播这笔已签名的交易。', 'The unlock time has passed but the timelock transaction is not on chain — the funds are likely still at the holding address. Broadcast the signed transaction first.'),
      spent: l('凭证已失效', 'Credential is void'),
      spentNote: l('这笔入金已被花费（撤回或改期），凭证随之作废。', 'The funding output was spent (withdrawal or rescheduling); the credential is void.'),
      invalid: l('验真未通过', 'Verification failed'),
      invalidNote: l('文件没有通过本地验真，请勿使用。', 'The file failed local verification — do not use it.'),
      unknown: l('暂时读不到链上状态', 'Chain status unavailable'),
      unknownNote: l('可稍后刷新；文件本身仍然有效。', 'Try refreshing later — the file itself is still valid.')
    },
    action: {
      broadcast: l('广播到期转账', 'Broadcast the maturity transfer'),
      broadcastHint: l('这笔交易已签名，广播无需口令；钱先到受益人地址，最后一步是领取到你自己的地址。', 'This transaction is already signed — broadcasting needs no passphrase. The funds reach the beneficiary address first; the final step is claiming them to an address you control.'),
      claim: l('去领取', 'Go to claim'),
      refresh: l('刷新状态', 'Refresh status'),
      notYet: l('还没到期，先不用操作。', 'Not mature yet — nothing to do for now.')
    },
    broadcast: {
      label: l('广播到期转账', 'Broadcast the maturity transfer'),
      disabled: l('未到期，暂不能广播。', 'Not mature yet — broadcasting is disabled.'),
      done: l('已广播，交易号：', 'Broadcast done — txid:'),
      running: l('正在广播到期转账…', 'Broadcasting the maturity transfer…')
    },
    claim: {
      title: l('拼合领取', 'Combine & claim'),
      titleOne: l('领取', 'Claim'),
      intro: l('口令只在本页解开分片。默认全部金额付到一个地址；勾选分账才平均分配。', 'Passphrases unseal the shares on this page only. By default the full amount goes to one address; splitting is opt-in.'),
      needMore: l('需要 {n} 份凭证才能领取（当前 {m} 份）。', 'Need {n} credentials to claim (have {m}).'),
      wait: l('到期后才能领取。', 'Claiming is available only after maturity.'),
      notOnChain: l('先广播到期转账，上链后这里就能领取。', 'Broadcast the maturity transfer first — claiming unlocks here once it is on chain.'),
      confirmWait: l('时间锁交易已进入内存池，等它拿到首个确认（通常十几分钟内）后这里就能领取。', 'The timelock transaction is in the mempool — claiming unlocks once it gets its first confirmation, usually within ~15 minutes.'),
      share: l('第 {i} 份的口令', 'Passphrase for share {i}'),
      passPlaceholder: l('这份凭证的口令', 'This share’s passphrase'),
      addrLabel: l('领取地址（全部金额付到这里）', 'Claim address (the full amount goes here)'),
      addrPlaceholder: l('填一个你控制的地址', 'An address you control'),
      splitToggle: l('平均分到多个地址', 'Split evenly across addresses'),
      splitHint: l('勾选后每份凭证填一个地址，金额平均分配。', 'When checked, each credential gets its own address and the amount splits evenly.'),
      addrLabelMulti: l('第 {i} 份的领取地址', 'Address for share {i}'),
      submit: l('拼合并生成领取交易', 'Combine & build the claim'),
      submitOne: l('生成领取交易', 'Build the claim'),
      running: l('正在拼合并签名…', 'Combining and signing…'),
      done: l('领取交易已广播，交易号：', 'Claim broadcast — txid:'),
      ready: l('领取交易已生成，检查后广播或复制原文。', 'Claim ready — review, broadcast, or copy the raw transaction.'),
      rawTitle: l('领取交易原文', 'Claim raw transaction'),
      broadcast: l('广播领取交易', 'Broadcast the claim'),
      runningBroadcast: l('正在广播领取交易…', 'Broadcasting the claim…')
    },
    manager: {
      title: l('设立人管理文件', 'Settlor manager file'),
      introLead: l('关于这个文件', 'About this file'),
      intro: l('这份文件承载撤回权；平台消失也能离线撤回或改期。', 'This file carries your withdrawal rights — withdraw or reschedule offline even if the platform disappears.'),
      lockedTitle: l('先解锁管理权限', 'Unlock manager actions'),
      lockedHint: l('输入创建时设置的管理口令。口令只在本地校验，不会发送到任何地方。', 'Enter the manager passphrase you set when creating this file. It is checked locally and never sent anywhere.'),
      passLabel: l('管理口令', 'Manager passphrase'),
      unlock: l('解锁', 'Unlock'),
      unlocking: l('正在校验管理口令…', 'Checking the manager passphrase…'),
      wrongPass: l('管理口令不对，或文件已损坏。', 'Wrong manager passphrase, or the file is damaged.'),
      unlocked: l('管理权限已解锁', 'Manager actions unlocked'),
      withdrawTitle: l('撤回资金', 'Withdraw the funds'),
      actionsShared: MANAGER_COPY.actionsShared,
      withdrawDesc: l('立即把保管地址里的资金付给指定地址。撤回上链后，所有凭证作废。', 'Immediately pay the funds at the holding address to an address you choose. Once on chain, every credential is void.'),
      returnLabel: l('回款地址（留空退回保管地址）', 'Payout address (blank = back to holding address)'),
      returnPlaceholder: l('可留空', 'Can be left blank'),
      withdraw: l('生成撤回交易', 'Build withdrawal'),
      withdrawRunning: l('正在签署撤回交易…', 'Signing the withdrawal…'),
      withdrawDone: l('撤回交易已生成，检查后广播：', 'Withdrawal ready — review, then broadcast:'),
      withdrawBroadcast: l('广播撤回', 'Broadcast withdrawal'),
      withdrawReady: l('撤回交易已生成，检查后广播。', 'Withdrawal ready — review and broadcast.'),
      rescheduleTitle: l('改成新的解锁日期', 'Move the unlock date'),
      rescheduleMechanic: MANAGER_COPY.rescheduleMechanic,
      newDate: l('新解锁日期', 'New unlock date'),
      buildReschedule: l('生成改期交易', 'Build reschedule'),
      rescheduleRunning: l('正在签署撤回与新锁定交易…', 'Signing the withdrawal and the new lock…'),
      cancelTx: l('① 撤回交易', '① Withdrawal tx'),
      lockTx: l('② 新锁定交易', '② New lock tx'),
      broadcastCancel: l('广播 ①', 'Broadcast ①'),
      broadcastLock: l('广播 ②', 'Broadcast ②'),
      lockBlocked: l('请先广播 ①，再广播 ②。', 'Broadcast ① before ②.'),
      newFiles: l('新文件已生成，立即下载并重新分发', 'New files are ready — download and redistribute now'),
      managerDownload: l('下载新管理文件', 'Download new manager file'),
      shareDownload: l('下载第 {i} 份凭证', 'Download share {i}'),
      rescheduleReady: l('改期交易已生成，按 ① ② 顺序广播。', 'Reschedule ready — broadcast ① then ②.'),
      broadcasting: l('正在广播交易…', 'Broadcasting the transaction…')
    },
    remove: l('移除', 'Remove'),
    footnote: l('验真、拼合、签名都在本页内存中完成，私钥不上传。', 'Verification, combining and signing happen in this page’s memory — keys are never uploaded.')
  },
  /** 原文复制是一等功能：跨 10 年可用性的关键，广播失败时也能自救。 */
  copy: {
    button: l('复制原文', 'Copy raw tx'),
    source: l('复制入金交易原文', 'Copy funding raw tx'),
    timelock: l('复制时间锁交易原文', 'Copy timelock raw tx'),
    copied: l('已复制到剪贴板。', 'Copied to clipboard.'),
    manual: l('剪贴板不可用，请手动全选下方原文复制。', 'Clipboard unavailable — select and copy the raw text below.'),
    hint: l('可粘贴到任意区块浏览器或钱包广播。', 'Paste it into any block explorer or wallet to broadcast.')
  },
  failed: l('失败：', 'Failed: ')
}

/* --------------------------------------------------------------- helpers ---- */

type View = 'new' | 'open'

function currentView (): View {
  return location.hash.replace(/^#\/?/, '') === 'open' ? 'open' : 'new'
}

/** t() with {placeholder} substitution for singular copy lines. */
function tf (pair: L, vars: Record<string, string | number>): string {
  let out = t(pair)
  for (const [key, value] of Object.entries(vars)) out = out.replaceAll(`{${key}}`, String(value))
  return out
}

function errText (err: unknown): string {
  const raw = fileErrorMessage(err)
  return raw.replace(/^ApiError:\s*/, '')
}

/** 手续费输入的唯一校验口：正整数，创建流程再给 satoshis 查粉尘下限。 */
function feeOf (input: HTMLInputElement, satoshis?: number): number {
  const raw = Number(input.value)
  const result = validateFeeSats(raw, satoshis)
  if (result !== 'ok') throw new Error(t(result === 'dust' ? FEE_COPY.dust : FEE_COPY.invalid))
  return raw
}

/* --------------------------------------------------------- fee rate (online) ---- */

/** 一次性取费率；重渲染复用同一请求结果，不重复请求。 */
let feeRatePromise: Promise<FeeRateResult> | null = null
let feeRateCache: FeeRateResult | null = null
function ensureFeeRate (): Promise<FeeRateResult> {
  if (feeRatePromise == null) {
    feeRatePromise = fetchFeeRateSatsPerKb(DEFAULT_NETWORK).then(result => {
      feeRateCache = result
      return result
    })
  }
  return feeRatePromise
}
/** 取数未回来前的占位：用回退值，hint 会在结果到达后按真实情况改写。 */
function cachedFeeRate (): FeeRateResult {
  return feeRateCache ?? { rateSatPerKb: FALLBACK_RATE_SATS_PER_KB, ok: true }
}

/** 即播交易默认费 = ceil(尺寸 × 当前费率 / 1000)。 */
function instantFeeSats (rateSatPerKb: number, outputs = 1): number {
  return estimateTxFeeSats(rateSatPerKb, { inputs: 1, outputs })
}

/** 远期交易默认费 = max(500, 动态估算)。 */
function longFeeSats (rateSatPerKb: number, outputs = 1): number {
  return longHorizonFeeSats(rateSatPerKb, { inputs: 1, outputs })
}

/** 费率提示：取数失败时附一句，不谎称用了当前费率。 */
function feeHintText (kind: 'instant' | 'long', ok: boolean): string {
  const base = t(kind === 'instant' ? FEE_COPY.instantHint : FEE_COPY.longHint)
  return ok ? base : `${base} ${t(FEE_COPY.fetchFailed)}`
}

function randomBytes (length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

function randomHex (length: number): string {
  return Array.from(randomBytes(length), byte => byte.toString(16).padStart(2, '0')).join('')
}

function dateAfterYears (years: number): string {
  const date = new Date()
  date.setFullYear(date.getFullYear() + years)
  return date.toISOString().slice(0, 10)
}

/** 测试网用「多少分钟后解锁」，主网仍用具体日期——网络取自部署配置，不在逻辑里写死。 */
const TESTNET_UNLOCK = DEFAULT_NETWORK === 'testnet'

/** 解锁输入控件的默认值：测试网返回分钟数，主网返回 YYYY-MM-DD。 */
function defaultUnlockInput (years: number): string {
  return TESTNET_UNLOCK ? String(TESTNET_UNLOCK_MINUTES * years) : dateAfterYears(years)
}

function downloadText (filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = h('a', { href: url, style: 'display:none', attrs: { download: filename } })
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

function downloadCapsule (capsule: Capsule, index: number): void {
  downloadText(`trust-share-${index}.json`, serializeCapsule(capsule))
}

/** 下载按钮冷却时长：足够让浏览器把上一次下载落盘，也保留用户真丢文件后的重下能力。 */
const DOWNLOAD_COOLDOWN_MS = 8_000

const DOWNLOAD_COPY = {
  cooling: l('已触发下载，稍候可再点', 'Download triggered — click again in a moment if you need another copy')
}

/**
 * 给下载按钮套防重冷却：点击立即禁用并换成冷却文案，`DOWNLOAD_COOLDOWN_MS` 后恢复。
 * 连点因此不会把重复文件排进浏览器的下载队列；状态只活在这个按钮的闭包里。
 */
function guardedDownload (button: HTMLButtonElement, fire: () => void): HTMLButtonElement {
  const idleLabel = button.textContent ?? ''
  button.addEventListener('click', () => {
    if (button.disabled) return
    fire()
    button.disabled = true
    button.textContent = t(DOWNLOAD_COPY.cooling)
    setTimeout(() => {
      button.disabled = false
      button.textContent = idleLabel
    }, DOWNLOAD_COOLDOWN_MS)
  })
  return button
}

function pageHead (title: string, lede: string): HTMLElement {
  return h('div', { class: 'page-head' }, h('h1', { text: title }), h('p', { class: 'lede', text: lede }))
}

function callout (lead: string, body: string, kind: 'plain' | 'warn' | 'seal' = 'plain'): HTMLElement {
  return h('div', { class: `callout${kind === 'plain' ? '' : ` ${kind}`}` },
    h('strong', { text: lead }), ` ${body}`)
}

function sectionBar (title: string, aside?: Node | null): HTMLElement {
  return h('div', { class: 'section-bar' }, h('h2', { text: title }), aside ?? null)
}

function kv (label: string, value: string, cls = 'kv-num'): HTMLElement {
  return h('div', { class: 'kv' },
    h('span', { class: 'label', text: label }),
    h('span', { class: `num ${cls}`, text: value }))
}

/** One line of a compact summary card. */
function sumRow (label: string, value: string): HTMLElement {
  return h('div', { class: 'summary-row' },
    h('span', { class: 'k', text: label }),
    h('span', { class: 'v', text: value }))
}

/**
 * First-class "copy raw transaction" control. Uses the Clipboard API when present;
 * otherwise reveals a readonly, manually-selectable <textarea> so the raw tx is
 * always recoverable — that fallback is what makes the tool usable in 10 years.
 */
function copyRawControl (raw: string, status: HTMLElement, label: L = T.copy.button): HTMLElement {
  const area = h('textarea', {
    class: 'copy-area num', readonly: true, rows: 4,
    attrs: { spellcheck: 'false', 'aria-label': t(label) },
    style: 'display:none'
  })
  area.value = raw
  const button = h('button', {
    class: 'btn btn-sm', type: 'button', text: t(label),
    on: {
      click: () => {
        void (async () => {
          try {
            if (navigator.clipboard?.writeText == null) throw new Error('clipboard unavailable')
            await navigator.clipboard.writeText(raw)
            setStatus(status, t(T.copy.copied), 'ok')
          } catch {
            area.style.display = 'block'
            area.focus()
            area.select()
            setStatus(status, t(T.copy.manual), 'warn')
          }
        })()
      }
    }
  })
  return h('div', { class: 'copy-ctl' }, button, area)
}

/** Small "copy this string" button used for addresses. */
function copyButton (text: string, label: L, status: HTMLElement): HTMLElement {
  return h('button', {
    class: 'btn btn-sm', type: 'button', text: t(label),
    on: {
      click: () => {
        void (async () => {
          try {
            if (navigator.clipboard?.writeText == null) throw new Error('clipboard unavailable')
            await navigator.clipboard.writeText(text)
            setStatus(status, t(T.copy.copied), 'ok')
          } catch {
            setStatus(status, text, 'warn')
          }
        })()
      }
    }
  })
}

/**
 * Broadcast-failure guidance with network-correct public broadcaster links.
 * WhatsOnChain allows browser CORS broadcasts; BananaBlocks refuses cross-origin
 * browser POSTs (403), so it is offered as a manual "copy & paste" destination,
 * never as an automatic fallback. The explorer URLs follow the active network.
 */
function broadcastFailureText (): string {
  const explorers = DEFAULT_NETWORK === 'testnet'
    ? 'https://test.whatsonchain.com/broadcast、https://test.bananablocks.com/tools'
    : 'https://whatsonchain.com/broadcast、https://bananablocks.com/tools'
  return t(l(
    `广播未成功，请复制原文到 ${explorers} 等区块浏览器自行广播。`,
    `Broadcast did not succeed — copy the raw transaction and broadcast it yourself at a block explorer such as ${explorers}.`
  ))
}

/**
 * Never show "done" on a 202 alone: only a chain-confirmed 'seen'/'mined' gets
 * the done text. 'pending' is an honest "submitted, awaiting confirmation".
 */
function showBroadcast (
  result: { ok?: boolean, txid?: string, status?: 'seen' | 'mined' | 'pending' } | null,
  fallbackTxid: string, status: HTMLElement, done: L
): void {
  if (result?.ok !== true) {
    setStatus(status, broadcastFailureText(), 'warn')
    return
  }
  if (result.status === 'pending') {
    setStatus(status, t(BROADCAST_COPY.pending), 'warn')
    return
  }
  setStatus(status, `${t(done)} ${result.txid ?? fallbackTxid}`, 'ok')
}

/**
 * 广播失败：把 ApiError 自带的判词（如 MTP 未越过、"Missing inputs"）原样给用户，
 * 拿不到判词时才退回通用「请复制原文自行广播」。
 */
function broadcastFailed (status: HTMLElement, err?: unknown): void {
  const detail = err instanceof Error ? err.message : ''
  setStatus(status, detail !== '' ? detail : broadcastFailureText(), 'warn')
}

function footer (text: string): HTMLElement {
  return h('footer', { class: 'footnote' }, text,
    h('nav', { class: 'nav' },
      h('a', { href: '#/new', text: t(T.nav.new) }),
      h('a', { href: '#/open', text: t(T.nav.open) }),
      h('a', { href: '/bitspv-trust-offline', text: t(l('离线恢复器', 'Offline restorer')) })))
}

function confirmBadge (confirmations: number): { pair: L, cls: string } {
  if (confirmations <= 0) return { pair: l('0 确认', '0 confirmations'), cls: 'pending' }
  if (confirmations >= 6) return { pair: l('6+ 确认', '6+ confirmations'), cls: 'confirmed' }
  return { pair: l(`${confirmations} 确认`, `${confirmations} confirmation${confirmations === 1 ? '' : 's'}`), cls: 'progress' }
}

/** "还剩 327 天" — the unlock date in human terms. `now` lets callers align to the
 *  consensus clock (MTP) so the countdown and the chain state share one time source. */
function countdownText (lockTime: number, now: number = Math.floor(Date.now() / 1000)): string {
  const diff = lockTime - now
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

/* return shapes from the shared layer (kept local so we don't depend on the
 * exact exported type names — the other agent owns those modules). */
interface TxOut { txid?: string, rawHex: string, efHex?: string }
interface RescheduleResult {
  cancel: TxOut
  lock: TxOut
  capsules: Capsule[]
  manager: string | ManagerFile
}
interface OnChainView {
  status: 'pending' | 'locked' | 'matured' | 'unbroadcast' | 'spent' | 'invalid' | 'unknown'
  confirmations?: number
  sourceTxid?: string
  timelockTxid?: string
  note?: string
}

function managerText (value: unknown): string {
  return typeof value === 'string' ? value : serializeManagerFile(value as ManagerFile)
}

/** Non-blocking confirmation polling is owned by the router: stop on view change. */
let confirmTimer: ReturnType<typeof setInterval> | null = null
function stopConfirmPolling (): void {
  if (confirmTimer != null) {
    clearInterval(confirmTimer)
    confirmTimer = null
  }
}

/* ------------------------------------------------------- Tab 1 · new flow ---- */

const FORM_KEY = 'bitspv-trust-new-form'
interface SavedForm {
  title: string
  note: string
  amount: string
  /** 测试网为分钟数，主网为 YYYY-MM-DD。 */
  unlock: string
  scheme: SchemeKind
  /** 手续费（sats），默认 DEFAULT_FEE_SATS。 */
  fee: string
}

/** Secrets stay in memory only — never sessionStorage, never a file. */
const secretDraft = { cred: '', manager: '' }

/** Wizard position survives a re-render (not a page reload). */
let createStep: 1 | 2 | 3 | 4 = 1
interface CreatedSnapshot {
  network: BsvNetwork
  title: string
  scheme: SchemeKind
  satoshis: number
  lockTime: number
  sourceTxid: string
  sourceRawHex: string
  timelockRawHex: string
  capsules: Capsule[]
  managerJson: string
}
let lastCreated: CreatedSnapshot | null = null

function loadForm (): SavedForm | null {
  try {
    const raw = sessionStorage.getItem(FORM_KEY)
    return raw != null ? JSON.parse(raw) as SavedForm : null
  } catch {
    return null
  }
}

function newView (): HTMLElement {
  const doc = T.new
  const saved = loadForm()
  let chosen: SchemeKind = saved?.scheme === '1-of-1' || saved?.scheme === '2-of-2' || saved?.scheme === '2-of-3'
    ? saved.scheme
    : '2-of-3'
  let step: 1 | 2 | 3 | 4 = createStep
  let busy = false
  let identity: Identity | null = null

  const status = h('p', { class: 'inline-status', role: 'status', hidden: true })
  const stepsHost = h('div')
  const stage = h('div', { class: 'stage' })

  const nameInput = h('input', {
    id: 'tname', type: 'text', placeholder: t(doc.namePlaceholder), value: saved?.title ?? ''
  })
  const noteInput = h('textarea', {
    id: 'tnote', rows: 2, placeholder: t(doc.notePlaceholder)
  }, saved?.note ?? '')
  const amountInput = h('input', {
    id: 'amount', type: 'number', step: '0.0001', min: '0.00000001', value: saved?.amount ?? DEFAULT_AMOUNT_BSV
  })
  const unlockInput = TESTNET_UNLOCK
    ? h('input', {
      id: 'unlock', type: 'number', min: '1', step: '1', value: saved?.unlock ?? String(TESTNET_UNLOCK_MINUTES)
    })
    : h('input', {
      id: 'unlock', type: 'date', value: saved?.unlock ?? dateAfterYears(1)
    })
  const credInput = h('input', {
    id: 'cred', type: 'password', autocomplete: 'new-password', placeholder: t(l('至少 8 位', 'At least 8 characters')),
    value: secretDraft.cred
  })
  const credConfirm = h('input', {
    id: 'cred-confirm', type: 'password', autocomplete: 'new-password', placeholder: t(l('再输一次', 'Repeat it')),
    value: secretDraft.cred
  })
  const managerInput = h('input', {
    id: 'manager', type: 'password', autocomplete: 'new-password',
    placeholder: t(l('至少 8 位，且与凭证口令不同', 'At least 8 characters, different from the credential passphrase')),
    value: secretDraft.manager
  })
  const managerConfirm = h('input', {
    id: 'manager-confirm', type: 'password', autocomplete: 'new-password', placeholder: t(l('再输一次', 'Repeat it')),
    value: secretDraft.manager
  })
  // 创建的是远期 TX_lock：默认 max(500, 动态估算)，打开流程时取一次当前费率填入。
  const createRate = cachedFeeRate()
  const feeInput = h('input', {
    id: 'fee', type: 'number', min: '1', step: '1',
    value: saved?.fee ?? String(longFeeSats(createRate.rateSatPerKb)),
    placeholder: t(FEE_COPY.placeholder),
    attrs: { 'aria-label': t(FEE_COPY.label) }
  })
  const feeHintNode = h('div', { class: 'hint', text: feeHintText('long', createRate.ok) })
  void ensureFeeRate().then(result => {
    // 回退/取数失败时 result.rateSatPerKb 已是回退值，直接照它算即可。
    if (saved?.fee == null) feeInput.value = String(longFeeSats(result.rateSatPerKb))
    feeHintNode.textContent = feeHintText('long', result.ok)
  })
  const schemeHost = h('div', { class: 'options' })

  function saveForm (): void {
    try {
      sessionStorage.setItem(FORM_KEY, JSON.stringify({
        title: nameInput.value.trim(), note: noteInput.value, amount: amountInput.value,
        unlock: unlockInput.value, scheme: chosen, fee: feeInput.value
      } satisfies SavedForm))
    } catch { /* storage may be disabled — harmless */ }
  }
  function clearForm (): void {
    try { sessionStorage.removeItem(FORM_KEY) } catch { /* harmless */ }
  }

  for (const input of [nameInput, noteInput, amountInput, unlockInput, feeInput]) {
    input.addEventListener('input', saveForm)
    input.addEventListener('change', saveForm)
  }
  for (const input of [credInput, credConfirm, managerInput, managerConfirm]) {
    input.addEventListener('input', () => {
      secretDraft.cred = credInput.value
      secretDraft.manager = managerInput.value
    })
  }

  /** Selection lives in the rows themselves — a compact radio list, not three tall cards. */
  function paintSchemes (): void {
    mount(schemeHost, ...doc.schemes.map(scheme => {
      const active = scheme.k === chosen
      return h('button', {
        class: `option${active ? ' selected' : ''}`, type: 'button',
        dataset: { scheme: scheme.k },
        attrs: { role: 'radio', 'aria-checked': active ? 'true' : 'false' },
        on: { click: () => { chosen = scheme.k; paintSchemes(); saveForm() } }
      },
        h('span', { class: 'opt-dot' }),
        h('span', { class: 'opt-name', text: t(scheme.name) }),
        h('span', { class: 'opt-meta num', text: scheme.k }),
        h('span', { class: 'opt-desc', text: t(scheme.desc) })
      )
    }))
  }

  function scenarioRow (): HTMLElement {
    return h('div', { class: 'row' }, ...doc.templates.map(item => h('button', {
      class: 'btn btn-sm', type: 'button', text: t(item.pair),
      on: {
        click: () => {
          unlockInput.value = defaultUnlockInput(item.years)
          chosen = item.kind
          paintSchemes()
          saveForm()
          if (step === 1) renderStep()
        }
      }
    })))
  }

  /* ---------------------------------------------------------- validation ---- */

  function amountSats (): number {
    const bsv = Number(amountInput.value)
    if (!Number.isFinite(bsv) || bsv <= 0) throw new Error(t(l('金额必须大于 0', 'Amount must be greater than 0')))
    const sats = Math.round(bsv * 1e8)
    if (sats < 10_000) throw new Error(t(l('金额太小，至少 0.0001 BSV', 'Amount too small — at least 0.0001 BSV')))
    return sats
  }

  function lockTimeValue (): number {
    if (TESTNET_UNLOCK) {
      const minutes = Number(unlockInput.value)
      if (!Number.isFinite(minutes) || minutes < 1) throw new Error(t(l('解锁时间至少 1 分钟', 'Unlock time must be at least 1 minute')))
      return Math.floor(Date.now() / 1000) + Math.floor(minutes * 60)
    }
    const lockMs = Date.parse(`${unlockInput.value}T00:00:00Z`)
    if (!Number.isFinite(lockMs)) throw new Error(t(l('请填写有效的解锁日期', 'Enter a valid unlock date')))
    const lockTime = Math.floor(lockMs / 1000)
    if (lockTime <= Math.floor(Date.now() / 1000) || lockTime < 500_000_000) {
      throw new Error(t(l('解锁日期必须在将来', 'The unlock date must be in the future')))
    }
    return lockTime
  }

  function validatePasses (): void {
    if (credInput.value.length < 8) throw new Error(t(l('凭证口令至少 8 位', 'Credential passphrase must be at least 8 characters')))
    if (credConfirm.value !== credInput.value) throw new Error(t(l('两次输入的凭证口令不一致', 'The two credential passphrases do not match')))
    if (managerInput.value.length < 8) throw new Error(t(l('管理口令至少 8 位', 'Manager passphrase must be at least 8 characters')))
    if (managerConfirm.value !== managerInput.value) throw new Error(t(l('两次输入的管理口令不一致', 'The two manager passphrases do not match')))
    if (managerInput.value === credInput.value) throw new Error(t(l('管理口令不能与凭证口令相同', 'The manager passphrase must differ from the credential passphrase')))
  }

  /* ---------------------------------------------------------------- steps ---- */

  function go (next: 1 | 2 | 3 | 4): void {
    step = next
    createStep = next
    identity = null
    setStatus(status, '', 'ok')
    status.hidden = true
    renderStep()
  }

  function paintSteps (): void {
    mount(stepsHost, h('div', { class: 'steps', attrs: { 'aria-label': t(l('创建步骤', 'Creation steps')) } },
      ...doc.steps.map((pair, index) => {
        const n = index + 1
        const cls = step === n ? 'step current' : step > n ? 'step done' : 'step'
        return h('div', { class: cls, attrs: { 'aria-current': step === n ? 'step' : 'false' } },
          h('span', { class: 'n', text: String(n) }),
          h('span', { text: t(pair) }))
      })))
  }

  function navRow (back?: boolean, nextLabel?: L, onNext?: () => void): HTMLElement {
    return h('div', { class: 'row mt-lg' },
      back === true ? h('button', {
        class: 'btn btn-ghost', type: 'button', text: t(doc.back),
        on: { click: () => { go((step - 1) as 1 | 2 | 3) } }
      }) : null,
      nextLabel != null ? h('button', {
        class: 'btn btn-primary', type: 'button', text: t(nextLabel),
        on: { click: () => { onNext?.() } }
      }) : null)
  }

  function stepOne (): HTMLElement {
    return h('div', null,
      h('div', { class: 'step-head' },
        h('h2', { text: t(doc.step1Title) }),
        h('p', { class: 'hint', text: t(doc.step1Hint) })),
      h('div', { class: 'field mt-lg' },
        h('label', { text: t(doc.templateLabel) }), scenarioRow()),
      h('div', { class: 'field' },
        h('label', { attrs: { for: 'tname' }, text: t(doc.nameLabel) }), nameInput),
      h('div', { class: 'input-row' },
        h('div', { class: 'field' },
          h('label', { attrs: { for: 'amount' }, text: t(doc.amountLabel) }), amountInput),
        h('div', { class: 'field' },
          h('label', { attrs: { for: 'unlock' }, text: t(TESTNET_UNLOCK ? doc.minutesLabel : doc.dateLabel) }), unlockInput,
          TESTNET_UNLOCK ? h('div', { class: 'hint', text: t(doc.minutesHint) }) : null)),
      h('div', { class: 'field' },
        h('label', { attrs: { for: 'fee' }, text: t(FEE_COPY.label) }), feeInput,
        feeHintNode),
      h('div', { class: 'field' },
        h('label', { text: t(doc.schemeLabel) }), schemeHost),
      status,
      navRow(false, doc.next, () => {
        try {
          amountSats()
          lockTimeValue()
          feeOf(feeInput, amountSats())
          go(2)
        } catch (err) {
          setStatus(status, errText(err), 'err')
        }
      }))
  }

  function stepTwo (): HTMLElement {
    const plan = schemeOf(chosen)
    return h('div', null,
      h('div', { class: 'step-head' },
        h('h2', { text: t(doc.step2Title) }),
        h('p', { class: 'hint', text: t(doc.step2Hint) })),
      h('div', { class: 'input-row mt-lg' },
        h('div', { class: 'field' },
          h('label', { attrs: { for: 'cred' }, text: t(doc.credLabel) }), credInput,
          h('div', { class: 'hint', text: t(doc.credHint) })),
        h('div', { class: 'field' },
          h('label', { attrs: { for: 'cred-confirm' }, text: t(doc.credConfirmLabel) }), credConfirm)),
      h('div', { class: 'input-row' },
        h('div', { class: 'field' },
          h('label', { attrs: { for: 'manager' }, text: t(doc.managerLabel) }), managerInput,
          h('div', { class: 'hint', text: t(doc.managerHint) })),
        h('div', { class: 'field' },
          h('label', { attrs: { for: 'manager-confirm' }, text: t(doc.managerConfirmLabel) }), managerConfirm)),
      h('div', { class: 'field' },
        h('label', { attrs: { for: 'tnote' }, text: t(doc.noteLabel) }), noteInput),
      h('div', { class: 'callout' },
        h('strong', { text: t(doc.deliveryTitle) }),
        h('ul', { class: 'hint-list' },
          h('li', {
            text: plan.totalShares === 1
              ? t(doc.deliveryOne)
              : tf(doc.deliveryMulti, { n: plan.totalShares, k: plan.threshold })
          }),
          h('li', { text: t(doc.deliveryManager) }))),
      status,
      navRow(true, doc.nextReview, () => {
        try {
          validatePasses()
          go(3)
        } catch (err) {
          setStatus(status, errText(err), 'err')
        }
      }))
  }

  function summaryCard (sats: number, lockTime: number, fee: number): HTMLElement {
    const plan = schemeOf(chosen)
    const title = nameInput.value.trim() || t(l('（未命名安排）', '(Untitled arrangement)'))
    return h('div', { class: 'summary' },
      sumRow(t(doc.sumName), title),
      sumRow(t(doc.sumAmount), fmtBsv(sats)),
      sumRow(t(doc.sumUnlock), `${fmtLockTime(lockTime)} · ${countdownText(lockTime)}`),
      sumRow(t(doc.sumScheme), `${schemeName(chosen)} · ${plan.threshold}-of-${plan.totalShares}`),
      sumRow(t(FEE_COPY.label), `${fee} sats`),
      sumRow(t(doc.sumFiles), tf(doc.filesValue, { n: plan.totalShares })))
  }

  function stepThree (): HTMLElement {
    let sats = 0
    let lockTime = 0
    let fee = DEFAULT_FEE_SATS
    try { sats = amountSats(); lockTime = lockTimeValue(); fee = feeOf(feeInput, sats) } catch { /* validated before entry */ }

    const manualBody = h('div', { class: 'manual-body' })
    let manualShown = false

    function showAddress (): void {
      void (async () => {
        try {
          const id = await ensureIdentity()
          manualShown = true
          const qr = h('img', {
            class: 'qr-img', src: addressQrDataUrl(id.holdingAddress), attrs: { alt: t(doc.addressLabel) }
          })
          const txidInput = h('input', {
            type: 'text', placeholder: t(doc.txidPlaceholder), attrs: { spellcheck: 'false', autocomplete: 'off' }
          })
          mount(manualBody,
            h('div', { class: 'field' },
              h('label', { text: t(doc.addressLabel) }),
              h('div', { class: 'addr-box' },
                h('div', { class: 'addr-main' },
                  h('span', { class: 'num', text: id.holdingAddress }),
                  h('div', { class: 'row' },
                    copyButton(id.holdingAddress, doc.copyAddress, status))),
                qr)),
            h('div', { class: 'field' },
              h('label', { text: t(doc.txidLabel) }), txidInput),
            h('div', { class: 'row' },
              h('button', {
                class: 'btn btn-primary', type: 'button', text: t(doc.manualSubmit),
                on: {
                  click: () => {
                    void (async () => {
                      try {
                        const txid = txidInput.value.trim().toLowerCase()
                        if (!/^[0-9a-f]{64}$/.test(txid)) {
                          throw new Error(t(l('交易号应为 64 位十六进制字符', 'The transaction id must be 64 hex characters')))
                        }
                        setStatus(status, t(l('正在读取入金交易…', 'Reading the funding transaction…')))
                        const source = await sourceTx(txid)
                        await fundAndFinish(id, source.rawTxHex)
                      } catch (err) {
                        setStatus(status, t(l(`无法继续：${errText(err)}`, `Could not continue: ${errText(err)}`)), 'err')
                      }
                    })()
                  }
                }
              })))
          setStatus(status, t(l('地址已生成。转账后把交易号贴回来即可。', 'Address ready — send the funds, then paste the transaction id.')), 'ok')
        } catch (err) {
          setStatus(status, errText(err), 'err')
        }
      })()
    }

    const manual = h('details', { class: 'manual' },
      h('summary', { text: t(doc.manualSummary) }),
      h('p', { class: 'hint', text: t(doc.manualHint) }),
      h('div', { class: 'row mt-sm' },
        h('button', {
          class: 'btn btn-sm', type: 'button', text: t(doc.showAddress),
          on: { click: () => { if (!manualShown) showAddress() } }
        })),
      manualBody)

    return h('div', null,
      h('div', { class: 'step-head' },
        h('h2', { text: t(doc.step3Title) }),
        h('p', { class: 'hint', text: t(doc.step3Hint) })),
      h('div', { class: 'mt-lg' }, summaryCard(sats, lockTime, fee)),
      h('div', { class: 'callout warn mt-md' }, t(doc.warning)),
      h('div', { class: 'row mt-lg' },
        h('button', {
          class: 'btn btn-primary btn-lg', type: 'button',
          text: tf(doc.payBtn, { amount: fmtBsv(sats) }),
          on: {
            click: () => {
              void (async () => {
                if (busy) return
                busy = true
                try {
                  const id = await ensureIdentity()
                  setStatus(status, t(l('正在连接钱包支付…请在钱包里确认。', 'Connecting your wallet — confirm the payment in it.')))
                  const payHex = await payToAddress(id.holdingAddress, id.requestedSats, id.network)
                  await fundAndFinish(id, payHex)
                } catch (err) {
                  setStatus(status, t(l(`支付未完成：${errText(err)}`, `Payment did not complete: ${errText(err)}`)), 'err')
                } finally {
                  busy = false
                }
              })()
            }
          }
        })),
      manual,
      status,
      h('div', { class: 'row mt-lg' },
        h('button', {
          class: 'btn btn-ghost', type: 'button', text: t(doc.back),
          on: { click: () => { go(2) } }
        })))
  }

  /* ------------------------------------------------------------- identity ---- */

  interface Identity {
    network: BsvNetwork
    trustId: string
    slotId: string
    vmk: Uint8Array
    holdingKey: Awaited<ReturnType<typeof deriveHoldingKey>>
    holdingAddress: string
    requestedSats: number
    lockTime: number
    feeSats: number
  }

  async function ensureIdentity (): Promise<Identity> {
    if (identity != null) return identity
    amountSats()
    lockTimeValue()
    const fee = feeOf(feeInput, amountSats())
    validatePasses()
    setStatus(status, t(l('正在读取网络…', 'Reading the network…')))
    const network: BsvNetwork = networkFromHealth(await health())
    setStatus(status, t(l('正在派生保管地址…', 'Deriving the holding address…')))
    const trustId = randomHex(16)
    const slotId = `slot-${randomHex(8)}`
    const vmk = randomBytes(32)
    const holdingKey = await deriveHoldingKey(vmk, slotId)
    const holdingAddress = holdingKey.toAddress(network)
    identity = {
      network,
      trustId,
      slotId,
      vmk,
      holdingKey,
      holdingAddress,
      requestedSats: amountSats(),
      lockTime: lockTimeValue(),
      feeSats: fee
    }
    return identity
  }

  /** Shared tail of both funding tracks: verify the payment, then emit every file. */
  async function fundAndFinish (id: Identity, rawTxHex: string): Promise<void> {
    setStatus(status, t(l('正在核对入金交易…', 'Verifying the funding transaction…')))
    const funding: FundingResult = await ensureFunding(rawTxHex, id.holdingAddress, id.network)
    // Best-effort re-broadcast: a wallet may not have pushed the tx itself.
    try { await broadcast(funding.rawTxHex) } catch { /* ignore — the chain will tell us */ }
    await finalize(id, funding)
  }

  async function finalize (id: Identity, funding: FundingResult): Promise<void> {
    setStatus(status, t(l('正在生成钥匙与分片…', 'Generating keys and shares…')))
    const { privateKey: beneficiaryKey, shares } = splitBeneficiaryKey(chosen)
    const sealed = await Promise.all(shares.map(share => sealShare(share, secretDraft.cred)))
    const beneficiaryAddress = beneficiaryKey.toAddress(id.network)

    setStatus(status, t(l('正在签署时间锁交易…', 'Signing the timelock transaction…')))
    const tx = await buildTimelockTx({
      holdingKey: id.holdingKey,
      sourceTxHex: funding.rawTxHex,
      sourceVout: funding.sourceVout,
      satoshis: funding.sats,
      beneficiaryAddress,
      lockTime: id.lockTime,
      sequence: 1,
      fee: id.feeSats
    })
    const rawTxHex = tx.toHex()
    // 签名时输入已挂 sourceTransaction，可生成 BRC-30 EF 供 ARC 优先广播；
    // 老文件没有这个字段也照常验真，broadcast 会回落到 rawTxHex。
    const efHex = tx.toHexEF()
    const timelockTxid = tx.id('hex')
    const createdAt = Math.floor(Date.now() / 1000)
    const scheme = schemeOf(chosen)
    const slot: Slot = {
      slotId: id.slotId,
      label: t(l('主安排', 'Primary')),
      holdingAddress: id.holdingAddress,
      beneficiaryAddress,
      satoshis: funding.sats,
      lockTime: id.lockTime,
      sequence: 1,
      timelockTx: {
        sourceTxid: funding.txid,
        sourceVout: funding.sourceVout,
        rawTxHex,
        txid: timelockTxid,
        efHex
      },
      beneficiaryPubKey: beneficiaryKey.toPublicKey().toString(),
      sharePubKeys: []
    }
    const title = nameInput.value.trim() || t(l('（未命名安排）', '(Untitled arrangement)'))
    const note = noteInput.value.trim()
    const capsules: Capsule[] = await Promise.all(shares.map((_, index) => withCapsuleDigest({
      format: 'bitspv-trust-capsule/v1',
      trustId: id.trustId,
      title,
      createdAt,
      scheme: { ...scheme, shareIndex: index + 1 },
      slots: [slot],
      keyMaterial: { encryptedShare: sealed[index]! },
      message: note === '' ? undefined : note
    })))

    setStatus(status, t(l('正在生成设立人管理文件…', 'Generating the settlor manager file…')))
    const managerJson = serializeManagerFile(await buildManagerFile({
      vmk: id.vmk,
      managerPassphrase: secretDraft.manager,
      trustId: id.trustId,
      title,
      createdAt,
      scheme,
      slots: [slot],
      sourceTxs: { [id.slotId]: funding.rawTxHex },
      encryptedShares: sealed
    }))

    lastCreated = {
      network: id.network,
      title,
      scheme: chosen,
      satoshis: funding.sats,
      lockTime: id.lockTime,
      sourceTxid: funding.txid,
      sourceRawHex: funding.rawTxHex,
      timelockRawHex: rawTxHex,
      capsules,
      managerJson
    }
    clearForm()
    secretDraft.cred = ''
    secretDraft.manager = ''
    createStep = 4
    step = 4

    // Downloads are explicit: the delivery list below is the only hand-off, one click per file.
    renderStep()
  }

  /* --------------------------------------------------------------- done ---- */

  function startPolling (sourceTxid: string, badge: HTMLElement, waitNote: HTMLElement): void {
    let flipped = false
    const poll = async (): Promise<void> => {
      try {
        const info = await chainTx(sourceTxid) as unknown as { confirmations?: number } | null
        const count = typeof info?.confirmations === 'number' ? info.confirmations : 0
        const badgeInfo = confirmBadge(count)
        badge.textContent = t(badgeInfo.pair)
        badge.className = `badge badge-${badgeInfo.cls}`
        // The advisory loop closes once: the wait instruction visibly ends when the
        // first confirmation arrives. Later polls only keep the badge fresh.
        if (!flipped && count >= 1) {
          flipped = true
          waitNote.textContent = t(doc.doneReady)
        }
      } catch { /* keep the last known state */ }
    }
    stopConfirmPolling()
    void poll()
    confirmTimer = setInterval(() => {
      if (badge.isConnected !== true) { stopConfirmPolling(); return }
      void poll()
    }, 10_000)
  }

  function stepFour (): HTMLElement {
    const snapshot = lastCreated
    if (snapshot == null) {
      step = 1
      createStep = 1
      return stepOne()
    }
    const plan = schemeOf(snapshot.scheme)
    const badge = h('span', { class: 'badge badge-pending', text: t(confirmBadge(0).pair) })
    /** The wait instruction is its own node so the poll can end it with a green light. */
    const waitNote = h('span', { text: t(doc.doneWait) })

    const files = h('div', { class: 'file-list' },
      ...snapshot.capsules.map((capsule, index) => h('div', { class: 'file-card' },
        h('div', { class: 'fc-main' },
          h('div', { class: 'fc-title', text: tf(doc.shareFile, { i: index + 1 }) }),
          h('div', { class: 'fc-meta', text: plan.totalShares === 1 ? t(doc.shareFileNoteOne) : tf(doc.shareFileNote, { k: plan.threshold }) })),
        guardedDownload(
          h('button', { class: 'btn btn-sm', type: 'button', text: t(l('下载', 'Download')) }),
          () => downloadCapsule(capsule, index + 1)))),
      h('div', { class: 'file-card primary' },
        h('div', { class: 'fc-main' },
          h('div', { class: 'fc-title', text: t(doc.managerFile) }),
          h('div', { class: 'fc-meta', text: t(doc.managerFileNote) })),
        guardedDownload(
          h('button', { class: 'btn btn-sm btn-primary', type: 'button', text: t(l('下载', 'Download')) }),
          () => downloadText('trust-manager.json', snapshot.managerJson))))

    const body = h('div', null,
      h('div', { class: 'callout seal' },
        h('strong', { text: t(doc.doneTitle) }), ` ${t(doc.doneBody)} `, waitNote),
      h('div', { class: 'row mt-md' },
        h('span', { class: 'label', text: t(doc.confirmPrefix) }), badge),
      h('div', { class: 'mt-lg' }, sectionBar(t(doc.filesTitle)), files),
      h('div', { class: 'mt-lg' }, sectionBar(t(doc.nextTitle)),
        h('ol', { class: 'steps-list' },
          h('li', { text: t(doc.next1) }),
          h('li', { text: t(doc.next2) }),
          h('li', { text: t(doc.next3) }))),
      h('details', { class: 'adv mt-lg' },
        h('summary', { text: t(doc.rescueTitle) }),
        h('div', { class: 'adv-body' },
          h('div', { class: 'row' },
            copyRawControl(snapshot.sourceRawHex, status, T.copy.source),
            copyRawControl(snapshot.timelockRawHex, status, T.copy.timelock)),
          h('p', { class: 'hint mt-sm', text: t(T.copy.hint) }))),
      h('div', { class: 'row mt-lg' },
        h('a', { class: 'btn btn-primary', href: '#/open', text: t(doc.openLink) }),
        h('button', {
          class: 'btn', type: 'button', text: t(doc.again),
          on: {
            click: () => {
              lastCreated = null
              createStep = 1
              step = 1
              renderStep()
            }
          }
        })))

    startPolling(snapshot.sourceTxid, badge, waitNote)
    return body
  }

  const headHost = h('div')

  /** The pitch lives on step 1 only; once the user starts, the wizard owns the screen. */
  function heroBlock (): HTMLElement {
    return h('div', { class: 'page-head hero-head' },
      h('h1', { text: t(doc.title) }),
      h('p', { class: 'lede', text: t(doc.lede) }),
      h('div', { class: 'trust-strip' }, ...doc.trust.map(pair => h('span', { text: t(pair) }))),
      h('div', null, h('a', { class: 'view-switch', href: '#/open', text: t(T.nav.haveFile) })))
  }

  function renderHead (): void {
    if (step === 1) mount(headHost, heroBlock())
    else mount(headHost)
  }

  function renderStep (): void {
    paintSteps()
    renderHead()
    if (step === 1) mount(stage, stepOne())
    else if (step === 2) mount(stage, stepTwo())
    else if (step === 3) mount(stage, stepThree())
    else mount(stage, stepFour())
  }

  paintSchemes()
  renderStep()

  return h('div', null,
    headHost,
    stepsHost,
    stage,
    footer(t(doc.footnote))
  )
}

/* ------------------------------------------------------- Tab 2 · open flow ---- */

interface LoadedCapsule {
  name: string
  capsule: Capsule
  check: ReturnType<typeof verifyCapsuleSet>
}
let loadedCapsules: LoadedCapsule[] = []
let loadedManager: { name: string, file: ManagerFile } | null = null
let openError: string | null = null
/** Manager unlock survives a language-toggle re-render; cleared with the file. */
let managerUnlocked = false
let managerPass = ''

type ChainState = OnChainView

/** Short badge text — the headline below it carries the full sentence. */
function chainBadge (state: ChainState): { pair: L, cls: string } {
  switch (state.status) {
    case 'pending': return { pair: T.open.chain.pendingBadge, cls: 'pending' }
    case 'locked': return { pair: T.open.chain.lockedBadge, cls: 'locked' }
    case 'matured': return { pair: T.open.chain.maturedBadge, cls: 'matured' }
    case 'unbroadcast': return { pair: T.open.chain.unbroadcastBadge, cls: 'pending' }
    case 'spent': return { pair: T.open.chain.spentBadge, cls: 'spent' }
    case 'invalid': return { pair: T.open.chain.invalidBadge, cls: 'spent' }
    default: return { pair: T.open.chain.unknownBadge, cls: 'unknown' }
  }
}

function chainHeadline (state: ChainState): L {
  switch (state.status) {
    case 'pending': return T.open.chain.pending
    case 'locked': return T.open.chain.locked
    case 'matured': return T.open.chain.matured
    case 'unbroadcast': return T.open.chain.unbroadcast
    case 'spent': return T.open.chain.spent
    case 'invalid': return T.open.chain.invalid
    default: return T.open.chain.unknown
  }
}

function chainNote (state: ChainState): L {
  switch (state.status) {
    case 'pending': return T.open.chain.pendingNote
    case 'locked': return T.open.chain.lockedNote
    case 'matured': return T.open.chain.maturedNote
    case 'unbroadcast': return T.open.chain.unbroadcastNote
    case 'spent': return T.open.chain.spentNote
    case 'invalid': return T.open.chain.invalidNote
    default: return T.open.chain.unknownNote
  }
}

function openView (): HTMLElement {
  const doc = T.open
  const reader = createOnlineChainReader()
  const work = h('section', { class: 'work' })

  const fileInput = h('input', {
    type: 'file', accept: '.json,application/json', multiple: true, style: 'display:none',
    on: {
      change: () => {
        if (fileInput.files != null) ingest(fileInput.files)
        fileInput.value = ''
      }
    }
  })

  function ingest (files: FileList | File[]): void {
    void (async () => {
      for (const file of Array.from(files)) {
        try {
          const text = await file.text()
          const opened = await openFile(text)
          if (opened.kind === 'capsule') {
            loadedManager = null
            managerUnlocked = false
            const key = `${opened.capsule.trustId}#${opened.capsule.scheme.shareIndex}`
            const at = loadedCapsules.findIndex(c => `${c.capsule.trustId}#${c.capsule.scheme.shareIndex}` === key)
            const entry: LoadedCapsule = { name: file.name, capsule: opened.capsule, check: opened.check }
            if (at >= 0) loadedCapsules[at] = entry
            else loadedCapsules.push(entry)
          } else {
            loadedCapsules = []
            loadedManager = { name: file.name, file: opened.file }
            managerUnlocked = false
            managerPass = ''
          }
          openError = null
        } catch (err) {
          openError = errText(err)
        }
      }
      renderWork()
    })()
  }

  function resetAll (): void {
    loadedCapsules = []
    loadedManager = null
    managerUnlocked = false
    managerPass = ''
    openError = null
    renderWork()
  }

  /** A drop target that is also keyboard-operable (role=button, never a nested button). */
  function dropZone (compact: boolean, compactLabel?: L): HTMLElement {
    const zone = h('div', {
      class: `drop${compact ? ' compact' : ''}`, attrs: { role: 'button', tabindex: '0', 'aria-label': t(doc.choose) },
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
          if (dt != null && dt.files.length > 0) ingest(dt.files)
        }
      }
    },
      h('span', {
        class: 'fname',
        text: t(compact
          ? compactLabel ?? l('拖入更多凭证，或点此选择', 'Drop more credentials here, or click to choose')
          : doc.dropTitle)
      }),
      compact ? null : h('span', { class: 'meta', text: t(doc.dropHint) }),
      compact ? null : h('span', { class: 'btn btn-sm', text: t(doc.choose) })
    )
    return zone
  }

  function fileBar (label: string, count: string, addLabel: L = doc.addFile): HTMLElement {
    return h('div', { class: 'file-bar' },
      h('div', { class: 'fb-main' },
        h('span', { class: 'label', text: label }),
        h('span', { class: 'fb-count num', text: count })),
      h('div', { class: 'row' },
        h('button', {
          class: 'btn btn-sm', type: 'button', text: t(addLabel),
          on: { click: () => fileInput.click() }
        }),
        h('button', {
          class: 'btn btn-sm btn-ghost', type: 'button', text: t(doc.clear),
          on: { click: resetAll }
        })))
  }

  function emptyHelp (): HTMLElement {
    return h('div', { class: 'callout mt-lg' },
      h('strong', { text: t(doc.emptyHelp) }),
      h('ul', { class: 'hint-list' },
        h('li', { text: t(doc.emptyCred) }),
        h('li', { text: t(doc.emptyManager) }),
        h('li', { text: t(doc.emptyCombine) })))
  }

  const headHost = h('div')

  /** Full title only while empty; once a file is in, the workbench starts at the top. */
  function renderHead (): void {
    if (loadedManager == null && loadedCapsules.length === 0) {
      mount(headHost, pageHead(t(doc.title), t(doc.lede)))
    } else {
      mount(headHost, h('div', { class: 'view-switch top' }, h('a', { href: '#/new', text: t(T.nav.backNew) })))
    }
  }

  function renderWork (): void {
    renderHead()
    const children: Array<Node | null> = [fileInput]
    if (openError != null) children.push(callout(t(doc.verifyFail), openError, 'warn'))
    if (loadedManager != null) children.push(renderManager(loadedManager))
    else if (loadedCapsules.length > 0) children.push(renderCapsules())
    else children.push(dropZone(false), emptyHelp())
    mount(work, ...children)
  }

  /* ------------------------------------------------------------- capsule ---- */

  function renderCapsules (): HTMLElement {
    const host = h('div')
    const first = loadedCapsules[0]!.capsule
    const slot = first.slots[0]!
    const network = networkOfAddress(slot.holdingAddress)
    const heroStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
    const claimStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
    const miscStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
    const heroHost = h('div')
    const claimHost = h('div')

    const errors = loadedCapsules.flatMap(item => item.check.errors)
    const set = verifyCapsuleSet(loadedCapsules.map(c => c.capsule))
    const enough = loadedCapsules.length >= first.scheme.threshold
    const verifyOk = errors.length === 0

    let state: ChainState = verifyOk
      ? { status: 'unknown' }
      : { status: 'invalid' }

    /** 本次链读取对齐的时钟：拿到 MTP 时状态与倒计时都用它，保证同源；否则本机时钟。 */
    let alignedNow: number | null = null
    function currentNow (): number {
      return alignedNow ?? Math.floor(Date.now() / 1000)
    }

    const files = h('div', { class: 'file-list' },
      ...loadedCapsules.map(item => h('div', { class: 'file-card' },
        h('div', { class: 'fc-main' },
          h('div', { class: 'fc-title', text: `${item.name} · #${item.capsule.scheme.shareIndex}` }),
          h('div', { class: 'fc-meta num', text: shortHex(item.capsule.trustId) })),
        h('div', { class: 'row' },
          h('span', {
            class: `badge ${item.check.ok ? 'badge-locked' : 'badge-spent'}`,
            text: t(item.check.ok ? doc.verifyOk : doc.verifyFail)
          }),
          h('button', {
            class: 'btn btn-sm btn-ghost', type: 'button', text: t(doc.remove),
            on: {
              click: () => {
                loadedCapsules = loadedCapsules.filter(c => c !== item)
                renderWork()
              }
            }
          })))))

    const dots = h('span', { class: 'share-dots' },
      ...Array.from({ length: first.scheme.totalShares }, (_, index) => h('span', {
        class: `share-dot${index < loadedCapsules.length ? ' on' : ''}`
      })))

    const summaryHost = h('div', { class: 'summary' })
    function renderSummary (): void {
      mount(summaryHost,
        sumRow(t(doc.titleLabel), first.title),
        sumRow(t(doc.amountLabel), fmtBsv(slot.satoshis)),
        sumRow(t(doc.dateLabel), `${fmtLockTime(slot.lockTime)} · ${countdownText(slot.lockTime, currentNow())}`),
        sumRow(t(doc.schemeLabel), `${schemeName(first.scheme.kind)} · ${first.scheme.threshold}-of-${first.scheme.totalShares}`))
    }

    const advanced = h('details', { class: 'adv' },
      h('summary', { text: t(doc.advanced) }),
      h('div', { class: 'adv-body trust-grid' },
        kv(t(doc.holdingLabel), shortHex(slot.holdingAddress, 12, 8)),
        kv(t(doc.beneficiaryLabel), shortHex(slot.beneficiaryAddress, 12, 8)),
        kv(t(doc.txidLabel), shortHex(slot.timelockTx.txid)),
        kv(t(doc.sourceLabel), shortHex(slot.timelockTx.sourceTxid))))

    async function refreshChain (): Promise<void> {
      // 先取共识时钟（MTP）：到期判定与倒计时都用同一 effective now，状态与数字同源。
      const mtp = await chainMTP(DEFAULT_NETWORK)
      alignedNow = mtp ?? null
      try {
        state = await readOnChain(first, reader, alignedNow != null ? { now: alignedNow } : undefined) as unknown as ChainState
      } catch {
        state = { status: 'unknown' }
      }
      renderHero()
      renderClaim()
      renderSummary()
    }

    function renderHero (): void {
      const info = chainBadge(state)
      const headline = state.status === 'locked'
        ? `${t(doc.chain.locked)} · ${countdownText(slot.lockTime, currentNow())}`
        : t(chainHeadline(state))
      const note = t(chainNote(state))
      const actions = h('div', { class: 'hero-actions' })
      const heroClass = state.status === 'spent' || state.status === 'invalid'
        ? 'hero danger'
        : state.status === 'pending' || state.status === 'unbroadcast' || state.status === 'unknown'
          ? 'hero pending'
          : 'hero'

      if (state.status === 'unbroadcast') {
        actions.appendChild(h('button', {
          class: 'btn btn-primary', type: 'button', text: t(doc.action.broadcast),
          on: {
            click: () => {
              void (async () => {
                try {
                  setStatus(heroStatus, t(doc.broadcast.running))
                  // 共识时钟（MTP）预检：还没越过解锁时刻就如实提示，不发广播请求。
                  const guard = await guardBroadcastByMtp(slot.lockTime)
                  if (guard.blocked) {
                    setStatus(heroStatus, guard.message ?? t(BROADCAST_COPY.notFinal), 'warn')
                    return
                  }
                  const result = await broadcast(slot.timelockTx.rawTxHex, slot.timelockTx.efHex)
                  showBroadcast(result, slot.timelockTx.txid, heroStatus, doc.broadcast.done)
                  if (result?.ok === true) void refreshChain()
                } catch (err) {
                  broadcastFailed(heroStatus, err)
                }
              })()
            }
          }
        }))
      } else if (state.status === 'matured') {
        actions.appendChild(h('button', {
          class: 'btn btn-primary', type: 'button', text: t(doc.action.claim),
          on: { click: () => claimHost.scrollIntoView({ behavior: 'smooth', block: 'center' }) }
        }))
      } else if (state.status !== 'spent' && state.status !== 'invalid') {
        actions.appendChild(h('button', {
          class: 'btn btn-sm', type: 'button', text: t(doc.action.refresh),
          on: { click: () => { void refreshChain() } }
        }))
      }

      mount(heroHost, h('div', { class: heroClass },
        h('div', { class: 'hero-main' },
          h('div', { class: 'hero-top' },
            h('span', { class: `badge badge-${info.cls}`, text: t(info.pair) }),
            h('h2', { text: headline })),
          h('p', { class: 'hero-note', text: note }),
          state.status === 'unbroadcast'
            ? h('p', { class: 'hint', text: t(doc.action.broadcastHint) })
            : null,
          heroStatus),
        actions))
    }

    function renderClaim (): void {
      const matured = state.status === 'matured'
      const one = first.scheme.threshold === 1
      const title = one ? t(doc.claim.titleOne) : t(doc.claim.title)

      if (state.status === 'spent' || state.status === 'invalid') {
        mount(claimHost)
        return
      }
      if (!matured && state.status !== 'unbroadcast') {
        mount(claimHost, h('div', { class: 'action-card' },
          h('h3', { text: title }),
          h('p', { class: 'meta', text: t(doc.claim.wait) })))
        return
      }
      if (!enough || !set.ok) {
        mount(claimHost, h('div', { class: 'action-card' },
          h('h3', { text: title }),
          h('p', { class: 'meta', text: tf(doc.claim.needMore, { n: first.scheme.threshold, m: loadedCapsules.length }) })))
        return
      }
      if (!matured) {
        mount(claimHost, h('div', { class: 'action-card' },
          h('h3', { text: title }),
          h('p', { class: 'meta', text: t(doc.claim.notOnChain) })))
        return
      }
      // 0 确认时不放表单：领取交易花的是时间锁交易的输出，父交易此刻可能只
      // 在个别节点的内存池里，提交会得到 "Missing inputs"。等首个确认再领。
      if ((state.confirmations ?? 0) < 1) {
        mount(claimHost, h('div', { class: 'action-card' },
          h('h3', { text: title }),
          h('p', { class: 'meta', text: t(doc.claim.confirmWait) })))
        return
      }

      const passInputs = loadedCapsules.map(item => h('input', {
        type: 'password', autocomplete: 'off', placeholder: t(doc.claim.passPlaceholder),
        attrs: { 'aria-label': tf(doc.claim.share, { i: item.capsule.scheme.shareIndex }) }
      }))
      const addrInput = h('input', {
        type: 'text', autocomplete: 'off', placeholder: t(doc.claim.addrPlaceholder), attrs: { spellcheck: 'false' }
      })
      // One address by default (the common case). Splitting is explicit: it used to
      // happen silently because each loaded share rendered its own address field.
      const splitToggle = h('input', { type: 'checkbox' })
      const splitInputs = loadedCapsules.map(item => h('input', {
        type: 'text', autocomplete: 'off', placeholder: t(doc.claim.addrPlaceholder),
        attrs: { spellcheck: 'false', 'aria-label': tf(doc.claim.addrLabelMulti, { i: item.capsule.scheme.shareIndex }) }
      }))
      const addrHost = h('div')
      const splitHint = h('p', { class: 'hint', text: t(doc.claim.splitHint), hidden: true })
      // 领取是即播交易：默认按当前费率估算；输出数随领取地址数变化，轻量重算。
      const claimRate = cachedFeeRate()
      const feeInput = h('input', {
        type: 'number', min: '1', step: '1', value: String(instantFeeSats(claimRate.rateSatPerKb)),
        placeholder: t(FEE_COPY.placeholder), attrs: { 'aria-label': t(FEE_COPY.label) }
      })
      const feeHintNode = h('div', { class: 'hint', text: feeHintText('instant', claimRate.ok) })
      function refreshClaimFee (): void {
        const outputs = splitToggle.checked ? splitInputs.length : 1
        feeInput.value = String(instantFeeSats(cachedFeeRate().rateSatPerKb, outputs))
      }
      void ensureFeeRate().then(result => {
        refreshClaimFee()
        feeHintNode.textContent = feeHintText('instant', result.ok)
      })

      function paintAddressFields (): void {
        if (splitToggle.checked) {
          mount(addrHost, ...loadedCapsules.map((item, index) => h('div', { class: 'field' },
            h('label', { text: tf(doc.claim.addrLabelMulti, { i: item.capsule.scheme.shareIndex }) }),
            splitInputs[index]!)))
        } else {
          mount(addrHost, h('div', { class: 'field' },
            h('label', { text: t(doc.claim.addrLabel) }), addrInput))
        }
        splitHint.hidden = !splitToggle.checked
        refreshClaimFee()
      }
      splitToggle.addEventListener('change', paintAddressFields)
      paintAddressFields()

      const out = h('div')

      const rows = loadedCapsules.map((item, index) => h('div', { class: 'field' },
        h('label', { text: tf(doc.claim.share, { i: item.capsule.scheme.shareIndex }) }),
        passInputs[index]!))

      mount(claimHost, h('div', { class: 'action-card' },
        h('h3', { text: title }),
        h('p', { class: 'meta', text: t(doc.claim.intro) }),
        h('div', { class: 'mt-md' }, ...rows),
        h('label', { class: 'check-inline' }, splitToggle, h('span', { text: t(doc.claim.splitToggle) })),
        splitHint,
        addrHost,
        h('div', { class: 'field' },
          h('label', { text: t(FEE_COPY.label) }), feeInput,
          feeHintNode),
        h('div', { class: 'row' },
          h('button', {
            class: 'btn btn-primary', type: 'button',
            text: t(one ? doc.claim.submitOne : doc.claim.submit),
            on: {
              click: () => {
                void (async () => {
                  try {
                    const addresses = splitToggle.checked
                      ? splitInputs.map(input => input.value.trim())
                      : [addrInput.value.trim()]
                    if (addresses.some(address => address === '')) throw new Error(t(l('请填写领取地址', 'Enter a claim address')))
                    if (passInputs.some(input => input.value === '')) throw new Error(t(l('每份凭证都要填口令', 'Every credential needs its passphrase')))
                    const feeSats = feeOf(feeInput)
                    setStatus(claimStatus, t(doc.claim.running))
                    const result = await buildClaim(
                      loadedCapsules.map(c => c.capsule), passInputs.map(input => input.value), addresses, network, feeSats
                    ) as unknown as TxOut
                    const broadcastBtn = h('button', {
                      class: 'btn btn-sm btn-primary', type: 'button', text: t(doc.claim.broadcast),
                      on: {
                        click: () => {
                          void (async () => {
                            try {
                              setStatus(claimStatus, t(doc.claim.runningBroadcast))
                              const tx = await broadcast(result.rawHex, result.efHex)
                              showBroadcast(tx, result.txid ?? '', claimStatus, doc.claim.done)
                              if (tx?.ok === true) broadcastBtn.disabled = true
                            } catch (err) {
                              broadcastFailed(claimStatus, err)
                            }
                          })()
                        }
                      }
                    })
                    mount(out,
                      h('div', { class: 'field' },
                        h('label', { text: t(doc.claim.rawTitle) }),
                        h('div', { class: 'rawtx num', text: result.rawHex }),
                        h('div', { class: 'row mt-sm' },
                          broadcastBtn, copyRawControl(result.rawHex, claimStatus),
                          result.txid != null ? h('span', { class: 'meta num', text: `txid ${result.txid}` }) : null),
                        h('p', { class: 'hint', text: t(T.copy.hint) })))
                    setStatus(claimStatus, t(doc.claim.ready), 'ok')
                  } catch (err) {
                    setStatus(claimStatus, t(l(`领取失败：${errText(err)}`, `Claim failed: ${errText(err)}`)), 'err')
                  }
                })()
              }
            }
          })),
        out,
        claimStatus))
    }

    mount(host,
      fileBar(t(doc.loadedFiles), tf(doc.loadedCapsules, { n: loadedCapsules.length })),
      dropZone(true),
      verifyOk
        ? null
        : h('div', { class: 'callout warn mt-md' },
          h('strong', { text: t(doc.verifyFail) }),
          h('ul', { class: 'err-list' }, ...errors.map(error => h('li', { text: fileErrorMessage(error) })))),
      h('div', { class: 'share-progress mt-md' },
        dots,
        h('span', {
          text: enough
            ? tf(doc.enoughShares, { m: loadedCapsules.length, n: first.scheme.totalShares })
            : tf(doc.claim.needMore, { n: first.scheme.threshold, m: loadedCapsules.length })
        })),
      heroHost,
      h('div', { class: 'mt-lg' }, summaryHost),
      files,
      h('div', { class: 'mt-lg' }, claimHost),
      advanced,
      h('details', { class: 'adv' },
        h('summary', { text: t(l('自救：复制时间锁交易原文', 'Fallback: copy the timelock raw tx')) }),
        h('div', { class: 'adv-body' },
          copyRawControl(slot.timelockTx.rawTxHex, miscStatus, T.copy.timelock),
          h('p', { class: 'hint mt-sm', text: t(T.copy.hint) }),
          miscStatus)))

    renderHero()
    renderClaim()
    renderSummary()
    void refreshChain()
    return host
  }

  /* ------------------------------------------------------------- manager ---- */

  function renderManager (loaded: { name: string, file: ManagerFile }): HTMLElement {
    const doc2 = doc.manager
    const file = loaded.file
    const slot = file.slots[0]!
    const network = networkOfAddress(slot.holdingAddress)
    const unlockStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
    const withdrawStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })
    const rescheduleStatus = h('p', { class: 'inline-status', role: 'status', hidden: true })

    const summary = h('div', { class: 'summary' },
      sumRow(t(doc.titleLabel), file.title),
      sumRow(t(doc.dateLabel), `${fmtLockTime(slot.lockTime)} · ${countdownText(slot.lockTime)}`),
      sumRow(t(doc.amountLabel), fmtBsv(slot.satoshis)),
      sumRow(t(doc.schemeLabel), `${schemeName(file.scheme.kind)} · ${file.scheme.threshold}-of-${file.scheme.totalShares}`))

    function passField (): HTMLElement {
      const input = h('input', {
        type: 'password', autocomplete: 'off', placeholder: t(l('至少 8 位', 'At least 8 characters')),
        attrs: { 'aria-label': t(doc2.passLabel) }
      })
      return h('div', { class: 'field' },
        h('label', { text: t(doc2.passLabel) }), input,
        h('div', { class: 'row mt-sm' },
          h('button', {
            class: 'btn btn-primary', type: 'button', text: t(doc2.unlock),
            on: {
              click: () => {
                void (async () => {
                  try {
                    const value = input.value
                    if (value.length < 8) throw new Error(t(l('管理口令至少 8 位', 'Manager passphrase must be at least 8 characters')))
                    setStatus(unlockStatus, t(doc2.unlocking))
                    const ok = await verifyManagerPassphrase(file, value, network)
                    if (!ok) {
                      setStatus(unlockStatus, t(doc2.wrongPass), 'err')
                      return
                    }
                    managerPass = value
                    managerUnlocked = true
                    renderWork()
                  } catch (err) {
                    setStatus(unlockStatus, errText(err), 'err')
                  }
                })()
              }
            }
          })),
        unlockStatus)
    }

    if (!managerUnlocked) {
      return h('div', null,
        fileBar(t(doc.loadedFiles), t(doc.loadedManager), doc.replace),
        dropZone(true, l('拖入另一个文件，或点此选择', 'Drop another file here, or click to choose')),
        h('div', { class: 'section-bar mt-lg' },
          h('h2', { text: t(doc2.title) }),
          h('span', { class: 'meta num', text: fingerprint(file.trustId) })),
        callout(t(doc2.introLead), t(doc2.intro), 'seal'),
        h('div', { class: 'mt-lg' }, summary),
        h('div', { class: 'action-card mt-lg' },
          h('h3', { text: t(doc2.lockedTitle) }),
          h('p', { class: 'meta', text: t(doc2.lockedHint) }),
          h('div', { class: 'mt-md' }, passField())))
    }

    const returnAddr = h('input', {
      type: 'text', autocomplete: 'off', placeholder: t(doc2.returnPlaceholder), attrs: { spellcheck: 'false' }
    })
    // 撤回是即播；改期 = 撤回（即播）+ 新时间锁（远期），两个费率各填一次。
    const mgrRate = cachedFeeRate()
    const withdrawFeeInput = h('input', {
      type: 'number', min: '1', step: '1', value: String(instantFeeSats(mgrRate.rateSatPerKb)),
      placeholder: t(FEE_COPY.placeholder), attrs: { 'aria-label': t(FEE_COPY.label) }
    })
    const withdrawFeeHint = h('div', { class: 'hint', text: feeHintText('instant', mgrRate.ok) })
    const newDate = h('input', { type: 'date', value: dateAfterYears(1) })
    const cancelFeeInput = h('input', {
      type: 'number', min: '1', step: '1', value: String(instantFeeSats(mgrRate.rateSatPerKb)),
      placeholder: t(FEE_COPY.placeholder), attrs: { 'aria-label': t(FEE_COPY.cancelLabel) }
    })
    const cancelFeeHint = h('div', { class: 'hint', text: feeHintText('instant', mgrRate.ok) })
    const lockFeeInput = h('input', {
      type: 'number', min: '1', step: '1', value: String(longFeeSats(mgrRate.rateSatPerKb)),
      placeholder: t(FEE_COPY.placeholder), attrs: { 'aria-label': t(FEE_COPY.lockLabel) }
    })
    const lockFeeHint = h('div', { class: 'hint', text: feeHintText('long', mgrRate.ok) })
    void ensureFeeRate().then(result => {
      withdrawFeeInput.value = String(instantFeeSats(result.rateSatPerKb))
      cancelFeeInput.value = String(instantFeeSats(result.rateSatPerKb))
      lockFeeInput.value = String(longFeeSats(result.rateSatPerKb))
      withdrawFeeHint.textContent = feeHintText('instant', result.ok)
      cancelFeeHint.textContent = feeHintText('instant', result.ok)
      lockFeeHint.textContent = feeHintText('long', result.ok)
    })
    const withdrawOut = h('div')
    const cancelHost = h('div')
    const rescheduleOut = h('div')

    function requireFuture (): number {
      const ms = Date.parse(`${newDate.value}T00:00:00Z`)
      if (!Number.isFinite(ms)) throw new Error(t(l('请选择新的解锁日期', 'Pick a new unlock date')))
      const lockTime = Math.floor(ms / 1000)
      if (lockTime <= Math.floor(Date.now() / 1000) || lockTime < 500_000_000) {
        throw new Error(t(l('改期日期必须在将来', 'The new date must be in the future')))
      }
      return lockTime
    }

    function showTx (label: L, tx: TxOut, host: HTMLElement, broadcastLabel: L, statusNode: HTMLElement, after?: () => void): void {
      const button = h('button', {
        class: 'btn btn-sm btn-primary', type: 'button', text: t(broadcastLabel),
        on: {
          click: () => {
            void (async () => {
              try {
                setStatus(statusNode, t(doc2.broadcasting))
                const result = await broadcast(tx.rawHex, tx.efHex)
                showBroadcast(result, tx.txid ?? '', statusNode, doc.broadcast.done)
                if (result?.ok === true) {
                  button.disabled = true
                  after?.()
                }
              } catch (err) {
                broadcastFailed(statusNode, err)
              }
            })()
          }
        }
      })
      mount(host,
        h('div', { class: 'field' },
          h('label', { text: t(label) }),
          h('div', { class: 'rawtx num', text: tx.rawHex }),
          h('div', { class: 'row mt-sm' },
            button, copyRawControl(tx.rawHex, statusNode),
            tx.txid != null ? h('span', { class: 'meta num', text: `txid ${tx.txid}` }) : null),
          h('p', { class: 'hint', text: t(T.copy.hint) })))
    }

    async function doWithdraw (): Promise<void> {
      try {
        const feeSats = feeOf(withdrawFeeInput)
        setStatus(withdrawStatus, t(doc2.withdrawRunning))
        const tx = await buildWithdraw(file, managerPass, returnAddr.value.trim(), network, feeSats) as unknown as TxOut
        showTx(doc2.withdrawDone, tx, withdrawOut, doc2.withdrawBroadcast, withdrawStatus)
      } catch (err) {
        setStatus(withdrawStatus, t(l(`撤回失败：${errText(err)}`, `Withdrawal failed: ${errText(err)}`)), 'err')
      }
    }

    async function doReschedule (): Promise<void> {
      try {
        const lockTime = requireFuture()
        const cancelFeeSats = feeOf(cancelFeeInput)
        const lockFeeSats = feeOf(lockFeeInput)
        setStatus(rescheduleStatus, t(doc2.rescheduleRunning))
        const result = await buildReschedule(file, managerPass, lockTime, network, cancelFeeSats, lockFeeSats) as unknown as RescheduleResult
        const lockButton = h('button', {
          class: 'btn btn-sm btn-primary', type: 'button',
          text: t(doc2.broadcastLock), disabled: true
        })
        showTx(doc2.cancelTx, result.cancel, cancelHost, doc2.broadcastCancel, rescheduleStatus, () => {
          lockButton.disabled = false
        })
        lockButton.addEventListener('click', () => {
          void (async () => {
            try {
              setStatus(rescheduleStatus, t(doc2.broadcasting))
              const tx = await broadcast(result.lock.rawHex, result.lock.efHex)
              showBroadcast(tx, result.lock.txid ?? '', rescheduleStatus, doc.broadcast.done)
              if (tx?.ok === true) lockButton.disabled = true
            } catch (err) {
              broadcastFailed(rescheduleStatus, err)
            }
          })()
        })
        const downloads = h('div', { class: 'row mt-sm' },
          ...result.capsules.map((capsule, index) => guardedDownload(
            h('button', {
              class: 'btn btn-sm', type: 'button',
              text: tf(doc2.shareDownload, { i: index + 1 })
            }),
            () => downloadCapsule(capsule, index + 1))),
          guardedDownload(
            h('button', {
              class: 'btn btn-sm btn-primary', type: 'button', text: t(doc2.managerDownload)
            }),
            () => downloadText('trust-manager.json', managerText(result.manager))))
        mount(rescheduleOut,
          cancelHost,
          h('div', { class: 'field' },
            h('label', { text: t(doc2.lockTx) }),
            h('div', { class: 'rawtx num', text: result.lock.rawHex }),
            h('div', { class: 'row mt-sm' },
              lockButton, copyRawControl(result.lock.rawHex, rescheduleStatus),
              h('span', { class: 'meta', text: t(doc2.lockBlocked) })),
            h('p', { class: 'hint', text: t(T.copy.hint) })),
          h('div', { class: 'callout seal mt-md' },
            h('strong', { text: t(doc2.newFiles) }), downloads))
        setStatus(rescheduleStatus, t(doc2.rescheduleReady), 'ok')
      } catch (err) {
        setStatus(rescheduleStatus, t(l(`改期失败：${errText(err)}`, `Reschedule failed: ${errText(err)}`)), 'err')
      }
    }

    // Reschedule already contains a withdrawal (both spend the same funding
    // UTXO), so two side-by-side forms read as independent operations. Show a
    // picker, one shared caption, and exactly one contextual form at a time.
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
        actionButton('withdraw', doc2.withdrawTitle),
        actionButton('reschedule', doc2.rescheduleTitle))
      mount(actionPanel, action === 'withdraw'
        ? h('div', { class: 'action-card' },
          h('h3', { text: t(doc2.withdrawTitle) }),
          h('p', { class: 'meta', text: t(doc2.withdrawDesc) }),
          h('div', { class: 'field mt-md' },
            h('label', { text: t(doc2.returnLabel) }), returnAddr),
          h('div', { class: 'field' },
            h('label', { text: t(FEE_COPY.label) }), withdrawFeeInput,
            withdrawFeeHint),
          h('button', {
            class: 'btn btn-danger', type: 'button', text: t(doc2.withdraw),
            on: { click: () => { void doWithdraw() } }
          }),
          withdrawStatus,
          withdrawOut)
        : h('div', { class: 'action-card danger' },
          h('h3', { text: t(doc2.rescheduleTitle) }),
          h('p', { class: 'meta', text: t(doc2.rescheduleMechanic) }),
          h('div', { class: 'action-row mt-md' },
            h('div', { class: 'field field-inline grow' },
              h('label', { text: t(doc2.newDate) }), newDate),
            h('button', {
              class: 'btn btn-primary', type: 'button', text: t(doc2.buildReschedule),
              on: { click: () => { void doReschedule() } }
            })),
          h('div', { class: 'field mt-md' },
            h('label', { text: t(FEE_COPY.cancelLabel) }), cancelFeeInput,
            cancelFeeHint),
          h('div', { class: 'field' },
            h('label', { text: t(FEE_COPY.lockLabel) }), lockFeeInput,
            lockFeeHint),
          rescheduleStatus,
          rescheduleOut))
    }

    renderAction()

    return h('div', null,
      fileBar(t(doc.loadedFiles), t(doc.loadedManager), doc.replace),
      dropZone(true, l('拖入另一个文件，或点此选择', 'Drop another file here, or click to choose')),
      h('div', { class: 'section-bar mt-lg' },
        h('h2', { text: t(doc2.title) }),
        h('div', { class: 'row' },
          h('span', { class: 'badge badge-locked', text: t(doc2.unlocked) }),
          h('span', { class: 'meta num', text: fingerprint(file.trustId) }))),
      callout(t(doc2.introLead), t(doc2.intro), 'seal'),
      h('div', { class: 'mt-lg' }, summary),

      h('div', { class: 'mt-lg' },
        actionBar,
        h('p', { class: 'hint mt-sm', text: t(doc2.actionsShared) }),
        actionPanel))
  }

  // renderWork() owns the drop zone + file input + result panels inside `work`.
  renderWork()
  return h('div', null,
    headHost,
    work,
    footer(t(doc.footnote))
  )
}

/* --------------------------------------------------------------- router ---- */

const appEl = document.getElementById('app')
if (appEl == null) throw new Error('bitspv-trust: #app not found')
const app: Element = appEl

/** Network badge follows the deployment config, never a hardcoded string in HTML. */
function paintNetworkBadge (): void {
  const badge = document.getElementById('net-badge')
  if (badge == null) return
  badge.textContent = t(DEFAULT_NETWORK === 'testnet' ? l('测试网', 'Testnet') : l('主网', 'Mainnet'))
  badge.dataset.net = DEFAULT_NETWORK
  badge.setAttribute('title', t(DEFAULT_NETWORK === 'testnet'
    ? l('当前为测试网，金额没有真实价值', 'This deployment is on testnet — the money has no real value')
    : l('当前为主网，交易使用真实 BSV', 'This deployment is on mainnet — transactions use real BSV')))
}

function render (): void {
  stopConfirmPolling()
  document.title = t(l('BitSPV Trust · 存一笔钱，定个日子', 'BitSPV Trust · Put money aside, pick a date'))
  paintNetworkBadge()
  if (currentView() === 'open') {
    // Leaving the create flow abandons its in-memory draft; secrets never linger.
    createStep = 1
    lastCreated = null
    secretDraft.cred = ''
    secretDraft.manager = ''
    mount(app, openView())
  } else {
    // Drop any unlocked manager passphrase when leaving the workbench.
    managerUnlocked = false
    managerPass = ''
    mount(app, newView())
  }
}

window.addEventListener('hashchange', render)
render()
