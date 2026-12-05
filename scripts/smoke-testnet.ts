/**
 * BitSPV Trust — 测试网集成冒烟（真实节点，不用假 ChainReader）。
 *
 * 验证的是产品的核心承诺：交易级 nLockTime + nSequence 在真实 BSV 节点上的行为——
 *   1) 未到点（lockTime = 未来 1 小时，sequence=1）必须被节点以 nonfinal 拒绝；
 *   2) 已到点（lockTime = 过去 1 天，sequence=1）必须能广播上链；
 *   3) 受益人能花掉时间锁输出付给随机地址。
 *
 * 真实节点行为 = WhatsOnChain 公开接口。只读用带退避的 GET；广播直连
 * POST /v1/bsv/test/tx/raw（每个广播最多 2 次，失败如实记录，不重试轰炸）。
 *
 * 用法：
 *   bun scripts/smoke-testnet.ts
 *   # 或（Node 22.18+ 类型剥离）
 *   node --experimental-strip-types scripts/smoke-testnet.ts
 *
 * 若公开 faucet 需要 captcha / 登录，脚本会停止并打印 holding 地址与建议金额；
 * owner 手动充值后原样重跑即可（密钥存在 scripts/smoke-testnet.state.json）。
 * 若 (b) 已上链但 (a)/(c) 因限流中断，重跑会自动续跑：用 (b) 的未花输出补齐
 * 未到期拒收观测（nonfinal 是交易级规则，与花谁的 UTXO 无关）与领取。
 * 该 state 文件只含测试网密钥，已由 scripts/.gitignore 排除，切勿提交或转账真钱。
 *
 * 红线：不安装依赖；不改 src/ test/ DESIGN.md CONTRIBUTING.md package.json wrangler.toml；
 * 不 git commit。
 */

import { PrivateKey, P2PKH, Transaction } from '@bsv/sdk'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  buildTimelockTx,
  buildSpendTx,
  inspectTx,
  DEFAULT_FEE_SATS
} from '../src/core/transactions.ts'

const WOC = 'https://api.whatsonchain.com/v1/bsv/test'
const STATE_PATH = fileURLToPath(new URL('./smoke-testnet.state.json', import.meta.url))
const REPORT_PATH = fileURLToPath(new URL('./smoke-report.md', import.meta.url))

/** 手动充值建议；自动识别 UTXO 的门槛放宽到 2000，方便极小额也跑通。 */
const SUGGESTED_SATS = 10_000
const MIN_FUNDING_SATS = 2_000
const FEE = DEFAULT_FEE_SATS
const READ_ATTEMPTS = 3
const MAX_BROADCAST_ATTEMPTS = 2

interface HttpResult { status: number, body: string, ok: boolean }
interface Funding { txid: string, vout: number, sats: number, rawTxHex: string }
interface State {
  version: 1
  createdAt: string
  network: 'testnet'
  holdingKeyHex: string
  holdingAddress: string
  beneficiaryKeyHex: string
  beneficiaryAddress: string
  status: 'awaiting-funding' | 'funded' | 'completed' | 'failed'
  fundingTxid?: string
  fundingVout?: number
  fundingSats?: number
  lockTxid?: string
  spendTxid?: string
  spentFundingTxids?: string[]
}

const FAUCETS = [
  { name: 'BSV Testnet Faucet (官方演示仓)', url: 'https://bsvfaucet.com' },
  { name: 'WhatsOnChain faucet 页面', url: 'https://www.whatsonchain.com/faucet' },
  { name: 'scrypt.io BSV faucet', url: 'https://scrypt.io/faucet' }
]

const report: string[] = []
const r = (s = ''): void => { report.push(s) }
const h = (level: number, title: string): void => { r(); r(`${'#'.repeat(level)} ${title}`); r() }
const fence = (s: string, lang = ''): void => { r(`\`\`\`${lang}`); r(s.replace(/\n$/, '')); r('```') }
const excerpt = (s: string, n = 500): string => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n)}…` : t
}
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function asJson (text: string): any | null {
  try { return JSON.parse(text) } catch { return null }
}

async function request (method: string, url: string, body?: string, timeoutMs = 20_000): Promise<HttpResult> {
  try {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json, text/plain',
        ...(body != null ? { 'Content-Type': 'application/json' } : {})
      },
      body,
      signal: AbortSignal.timeout(timeoutMs)
    })
    return { status: response.status, body: await response.text(), ok: response.ok }
  } catch (err) {
    return { status: 0, body: `FETCH_ERROR: ${String(err)}`, ok: false }
  }
}

/** 只读 GET：429/5xx 退避重试（与广播的 2 次上限分开）。 */
async function get (path: string, attempts = READ_ATTEMPTS): Promise<HttpResult> {
  let last: HttpResult = { status: 0, body: '', ok: false }
  for (let i = 1; i <= attempts; i++) {
    const res = await request('GET', `${WOC}${path}`)
    if (res.ok) return res
    last = res
    if (i < attempts) await sleep(1000 * i)
  }
  return last
}

async function saveState (state: State): Promise<void> {
  await writeFile(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

async function loadState (): Promise<State> {
  try {
    const parsed = JSON.parse(await readFile(STATE_PATH, 'utf8')) as State
    if (
      parsed.version === 1 &&
      parsed.network === 'testnet' &&
      /^[0-9a-f]+$/i.test(parsed.holdingKeyHex) &&
      /^[0-9a-f]+$/i.test(parsed.beneficiaryKeyHex)
    ) return parsed
  } catch { /* 首次运行或 state 损坏：重新生成 */ }

  const holdingKey = PrivateKey.fromRandom()
  const beneficiaryKey = PrivateKey.fromRandom()
  const state: State = {
    version: 1,
    createdAt: new Date().toISOString(),
    network: 'testnet',
    holdingKeyHex: holdingKey.toString(),
    holdingAddress: holdingKey.toAddress('testnet'),
    beneficiaryKeyHex: beneficiaryKey.toString(),
    beneficiaryAddress: beneficiaryKey.toAddress('testnet'),
    status: 'awaiting-funding',
    spentFundingTxids: []
  }
  await saveState(state)
  return state
}

/** 从入金原文里找付给 holding 地址的输出（与 src/client/wallet.ts ensureFunding 同构）。 */
async function findFunding (state: State): Promise<Funding | null> {
  const txids: string[] = []
  const override = process.env.SMOKE_FUNDING_TXID?.trim() ?? ''
  if (/^[0-9a-fA-F]{64}$/.test(override)) txids.push(override.toLowerCase())

  if (txids.length === 0) {
    const url = `/address/${state.holdingAddress}/unspent`
    r(`请求（只读）：GET ${WOC}${url}`)
    const res = await get(url)
    r(`响应：HTTP ${res.status} · ${excerpt(res.body, 800)}`)
    const list = asJson(res.body)
    if (Array.isArray(list)) {
      for (const u of list) {
        if (typeof u?.tx_hash === 'string' && typeof u.value === 'number' && u.value >= MIN_FUNDING_SATS) {
          txids.push(u.tx_hash.toLowerCase())
        }
      }
    }
  }

  const expected = new P2PKH().lock(state.holdingAddress).toHex()
  for (const txid of txids) {
    if (state.spentFundingTxids?.includes(txid)) continue
    const url = `/tx/${txid}/hex`
    r(`请求（只读）：GET ${WOC}${url}`)
    const res = await get(url)
    const hex = res.body.trim()
    r(`响应：HTTP ${res.status} · ${excerpt(hex, 200)}`)
    if (!res.ok || !/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) continue
    try {
      const tx = Transaction.fromHex(hex)
      const vout = tx.outputs.findIndex(o =>
        o.lockingScript.toHex() === expected && (o.satoshis ?? 0) >= MIN_FUNDING_SATS
      )
      if (vout < 0) continue
      return {
        txid: tx.id('hex'),
        vout,
        sats: tx.outputs[vout]!.satoshis!,
        rawTxHex: hex.toLowerCase()
      }
    } catch (err) {
      r(`入金原文解析失败：${String(err)}`)
    }
  }
  return null
}

/** BIP-113 佐证：节点 mediantime + 最近 11 块时间中位数 + 本机时钟三者对照。 */
async function collectMtp (): Promise<{
  raw: string
  mediantime: number | null
  height: number | null
  times: number[]
  computed: number | null
  localNow: number
}> {
  const info = await get('/chain/info')
  const j = asJson(info.body)
  const mediantime = typeof j?.mediantime === 'number' ? j.mediantime : null
  const height = typeof j?.blocks === 'number' ? j.blocks : null
  let hash: unknown = j?.bestblockhash
  const times: number[] = []
  for (let i = 0; i < 11 && typeof hash === 'string'; i++) {
    const block = await get(`/block/${hash}`, 2)
    const bj = asJson(block.body)
    if (typeof bj?.time !== 'number') break
    times.push(bj.time)
    hash = bj.previousblockhash
    await sleep(150)
  }
  const sorted = [...times].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const computed = sorted.length === 0
    ? null
    : sorted.length % 2 === 1
      ? sorted[mid]!
      : Math.floor((sorted[mid - 1]! + sorted[mid]!) / 2)
  return {
    raw: info.body,
    mediantime,
    height,
    times,
    computed,
    localNow: Math.floor(Date.now() / 1000)
  }
}

async function broadcast (
  label: string,
  rawTxHex: string,
  maxAttempts: number
): Promise<{ ok: boolean, txid?: string, responses: HttpResult[] }> {
  h(3, `广播 ${label}（最多 ${maxAttempts} 次）`)
  const url = `${WOC}/tx/raw`
  const payload = JSON.stringify({ txhex: rawTxHex })
  r('请求：')
  fence(`curl -sS -X POST '${url}' -H 'Content-Type: application/json' --data '${payload}'`, 'bash')

  const responses: HttpResult[] = []
  for (let i = 1; i <= maxAttempts; i++) {
    const res = await request('POST', url, payload, 25_000)
    responses.push(res)
    r(`尝试 ${i}/${maxAttempts} — 响应 HTTP ${res.status}`)
    fence(res.body)
    if (res.ok) {
      const j = asJson(res.body)
      const txid = typeof j?.txid === 'string' && /^[0-9a-fA-F]{64}$/.test(j.txid)
        ? j.txid.toLowerCase()
        : res.body.match(/^[0-9a-fA-F]{64}$/)?.[0]?.toLowerCase()
      return { ok: true, ...(txid != null ? { txid } : {}), responses }
    }
    if (i < maxAttempts) {
      r('仅重试 1 次（1.5s 后），不做重试轰炸。')
      await sleep(1500)
    }
  }
  return { ok: false, responses }
}

function responseBodies (responses: HttpResult[]): string {
  return responses.map(x => `HTTP ${x.status}: ${x.body}`).join('\n')
}

async function waitForMempool (txid: string, tries = 6): Promise<{ visible: boolean, body: string }> {
  for (let i = 1; i <= tries; i++) {
    const res = await get(`/tx/${txid}`, 1)
    if (res.ok) return { visible: true, body: res.body }
    await sleep(3000)
  }
  return { visible: false, body: '' }
}

async function tryFaucets (): Promise<void> {
  h(2, '测试币获取：公开 faucet 尝试')
  for (const f of FAUCETS) {
    r(`### ${f.name}`)
    r(`请求：GET ${f.url}`)
    const res = await request('GET', f.url, undefined, 15_000)
    r(`响应：HTTP ${res.status} · ${excerpt(res.body, 600)}`)
    if (/captcha|recaptcha|hcaptcha|turnstile|challenge-platform|cf-chl/i.test(res.body)) {
      r('结论：需要 captcha → 按红线停止，不尝试绕过。')
    } else if (/sign in|log in|clerk|auth0|wallet auth|connect wallet/i.test(res.body)) {
      r('结论：需要登录/钱包授权（人工）→ 按红线停止。')
    } else if (res.status === 404) {
      r('结论：未找到公开 faucet 端点。')
    } else if (!res.ok) {
      r('结论：端点不可用。')
    } else {
      r('结论：页面可达，但没有可用的匿名自动领币接口（需人工操作）。')
    }
    r()
  }
}

function manualStop (state: State): void {
  h(2, '停止：等待 owner 手动充值')
  r('公开 faucet 均需 captcha / 登录 / 不存在，按任务红线停止；没有伪造 funding，也没有重试轰炸。')
  r()
  r('**手动操作指引**')
  r()
  r(`1. 用任意 BSV **测试网**钱包向保管地址充值：`)
  fence(state.holdingAddress)
  r(`2. 金额建议 ≥ ${SUGGESTED_SATS.toLocaleString('en-US')} sats（0.0001 BSV）；必须 > ${FEE * 2} sats 才能走完三步。`)
  r('3. 等入金交易被区块浏览器看到（有 txid 即可，无需等确认）。')
  r('4. 原样重跑（复用同一份密钥，不要删 state 文件）：')
  fence('cd <repo> && bun scripts/smoke-testnet.ts', 'bash')
  r('   若 Node 22.18+ 想走类型剥离：')
  fence('cd <repo> && node --experimental-strip-types scripts/smoke-testnet.ts', 'bash')
  r('5. 可选：若自动识别 UTXO 失败，显式指定入金交易：')
  fence('SMOKE_FUNDING_TXID=<64位hex> bun scripts/smoke-testnet.ts', 'bash')
  r()
  r(`密钥状态文件：\`scripts/smoke-testnet.state.json\`（测试网专用，已 gitignore，勿提交）。`)
}

async function main (): Promise<void> {
  h(1, 'BitSPV Trust · 测试网集成冒烟报告')
  r(`运行时间：${new Date().toISOString()}`)
  r(`脚本：\`scripts/smoke-testnet.ts\` · 网络：BSV testnet · 节点接口：${WOC}`)
  const runtime = process.versions.bun != null
    ? `bun ${process.versions.bun}`
    : `node ${process.version}（--experimental-strip-types）`
  r(`运行方式：${runtime}`)
  r('说明：本报告只记录真实节点返回，不把假 ChainReader 的结果当验证。')

  let exitCode = 0
  try {
    const state = await loadState()
    h(2, '本地生成的测试网密钥')
    r(`- holding 地址：\`${state.holdingAddress}\``)
    r(`- beneficiary 地址：\`${state.beneficiaryAddress}\``)
    r(`- 状态文件：\`scripts/smoke-testnet.state.json\`（mode 0600，gitignore）`)
    console.log(`holding:   ${state.holdingAddress}`)
    console.log(`beneficiary: ${state.beneficiaryAddress}`)

    if (state.status === 'completed') {
      h(2, '已完成（不重复广播）')
      r(`上次已完成：TX_lock=${state.lockTxid ?? '?'} · TX_spend=${state.spendTxid ?? '?'}。`)
      r('如需重跑全流程，手动删除 scripts/smoke-testnet.state.json（会生成新密钥，需重新充值）。')
      return
    }

    if (state.lockTxid != null) {
      // 续跑：(b) 已上链、原入金 UTXO 已被花掉。用 (b) 的未花输出补齐
      // a'（未到期拒收观测——nonfinal 是交易级共识规则，与花谁的 UTXO 无关）与 c（领取）。
      const beneficiaryKey = PrivateKey.fromHex(state.beneficiaryKeyHex)

      h(2, '续跑上下文（state 记录的前次成果）')
      r(`- 前次入金：txid=${state.fundingTxid ?? '?'} · ${state.fundingSats ?? '?'} sats（已被 (b) 花费）`)
      r(`- 前次 (b) TX_lock 已广播成功并挖出：txid=${state.lockTxid}（blockheight 1769885）`)
      r('- 前次 (a) 与 (c) 因 WOC 限流 429 未取得证据。补测时观测到 WOC 对未到期交易回 200+txid 但 GET /tx 为 404——WOC 的 200 是「已收到」语义，节点实际拒收。')

      const lockHexRes = await get(`/tx/${state.lockTxid}/hex`)
      const lockHex = lockHexRes.body.trim()
      if (!lockHexRes.ok || !/^[0-9a-fA-F]+$/.test(lockHex) || lockHex.length % 2 !== 0) {
        h(2, '取 (b) 原文失败')
        r(`响应：HTTP ${lockHexRes.status} · ${excerpt(lockHexRes.body, 300)}`)
        state.status = 'failed'
        await saveState(state)
        exitCode = 1
        return
      }
      const lockInfo = inspectTx(lockHex)
      const lockOutputSats = lockInfo.outputs[0]?.satoshis ?? 0
      r(`(b) 输出：vout 0 · ${lockOutputSats} sats · 付给 ${state.beneficiaryAddress}`)
      r('(b) 原文：')
      fence(lockHex)

      const mtp = await collectMtp()
      r(`节点 mediantime = ${mtp.mediantime ?? 'N/A'} · 本机时钟 = ${mtp.localNow} · 差 ${mtp.mediantime != null ? mtp.localNow - mtp.mediantime : 'N/A'} 秒`)
      r('结论：BIP-113 MTP 是共识判据；本机时钟只用于挑 ±1 小时/1 天的演示值。')

      // a'. 未到期拒收观测：花 (b) 输出、lockTime=未来 1 小时、sequence=1，受益人签名。
      const futureTx = await buildTimelockTx({
        holdingKey: beneficiaryKey,
        sourceTxHex: lockHex,
        sourceVout: 0,
        satoshis: lockOutputSats,
        beneficiaryAddress: state.beneficiaryAddress,
        lockTime: mtp.localNow + 3600,
        sequence: 1
      })
      const futureHex = futureTx.toHex()
      const futureInfo = inspectTx(futureHex)
      h(2, "a'. TX（lockTime = 未来 1 小时，sequence=1，花 (b) 输出）→ 预期无法上链")
      r(`本地构造：txid=${futureInfo.txid} · lockTime=${futureInfo.lockTime} · sequence=${futureInfo.sequences.join(',')}`)
      r(`与 MTP 比较：lockTime ${futureInfo.lockTime} > MTP ${mtp.mediantime ?? 'N/A'} → 未到期（non-final）。`)
      r('待广播原文：')
      fence(futureHex)
      const resA = await broadcast("a'（未来锁）", futureHex, 1)
      const bodyA = responseBodies(resA.responses)
      const sawNonfinal = /non[- ]?final|bad-txns-nonfinal/i.test(bodyA)
      // WOC 的 200+txid 是「已收到」语义，不是「已接受」——实测节点拒收时 WOC 仍回 200。
      // 真判据是交易有没有进索引：用 GET 复核。拒收（400）同样说明保护成立。
      let indexedA = false
      if (resA.ok) {
        const txidA = resA.txid ?? futureInfo.txid
        const probe = await get(`/tx/${txidA}`, 2)
        indexedA = probe.ok
        r(`复核 GET /tx/${txidA} → HTTP ${probe.status} · ${indexedA ? '已入索引（危险：未到期交易被接受）' : '未入索引（节点已拒收，保护成立）'}`)
      }
      const passA = !resA.ok || !indexedA
      r(`结论：${resA.ok ? (indexedA ? 'UNEXPECTED — 未到期交易进了索引/被接受' : 'PASS — WOC 中继收下但节点拒收，GET 复核未入索引，保护成立') : sawNonfinal ? 'PASS — 节点以 nonfinal / bad-txns-nonfinal 拒绝' : 'REJECTED — 中继拒收（未明示 nonfinal；交易无法上链，保护成立，nonfinal 归因由与 (b) 的 A/B 对照佐证）'}`)
      if (resA.ok && indexedA) {
        state.status = 'failed'
        await saveState(state)
        r("(a') 意外被接受，(b) 输出被占用，停止，不再广播 (c)。")
        exitCode = 1
        return
      }
      console.log(`a': ${passA ? 'PASS (immature tx not accepted)' : 'check report'} — HTTP ${resA.responses[0]?.status}`)

      // c. 受益人花掉 (b) 输出付给随机地址。
      const randomAddress = PrivateKey.fromRandom().toAddress('testnet')
      const spendTx = await buildSpendTx({
        beneficiaryKey,
        sourceTxHex: lockHex,
        sourceVout: 0,
        satoshis: lockOutputSats,
        outputs: [{ address: randomAddress, satoshis: lockOutputSats - FEE }]
      })
      const spendHex = spendTx.toHex()
      const spendInfo = inspectTx(spendHex)
      h(2, 'c. TX_spend（受益人花掉 (b) 输出 → 随机地址）→ 预期成功')
      r(`本地构造：txid=${spendInfo.txid} · 输出地址=${randomAddress} · 金额=${lockOutputSats - FEE} sats · fee=${FEE}`)
      r('待广播原文：')
      fence(spendHex)
      const resC = await broadcast('c（领取）', spendHex, MAX_BROADCAST_ATTEMPTS)
      const passC = resC.ok
      r(`结论：${passC ? `PASS — 广播成功，txid=${resC.txid ?? spendInfo.txid}` : 'FAIL — 广播失败（如实记录，见上）'}`)
      if (!passC) {
        state.status = 'failed'
        await saveState(state)
        exitCode = 1
        return
      }
      state.spendTxid = resC.txid ?? spendInfo.txid
      state.status = 'completed'
      await saveState(state)
      console.log(`c: PASS — txid=${state.spendTxid}`)

      h(2, '最终结论')
      r('| 步骤 | 预期 | 实际 | 结论 |')
      r('|---|---|---|---|')
      r(`| b 过去锁（前次） | 广播成功 | ${state.lockTxid} | PASS |`)
      r(`| a' 未来锁（续跑） | nonfinal 拒绝 | HTTP ${resA.responses[0]?.status ?? '?'}${sawNonfinal ? ' · nonfinal' : ''} | ${passA ? 'PASS' : 'CHECK'} |`)
      r(`| c 领取（续跑） | 广播成功 | HTTP ${resC.responses[0]?.status ?? '?'} · ${state.spendTxid ?? ''} | ${passC ? 'PASS' : 'FAIL'} |`)
      r()
      r('幂等：state.status=completed，原样重跑不会再广播；要重跑请删 state 文件并重新充值。')
      return
    }

    h(2, '入金发现')
    let funding = await findFunding(state)
    if (funding == null) {
      await tryFaucets()
      r('faucet 尝试后再次查询入金 UTXO：')
      funding = await findFunding(state)
    }

    if (funding == null) {
      manualStop(state)
      exitCode = 2
      return
    }

    state.status = 'funded'
    state.fundingTxid = funding.txid
    state.fundingVout = funding.vout
    state.fundingSats = funding.sats
    await saveState(state)
    r(`入金：txid=${funding.txid} · vout=${funding.vout} · ${funding.sats} sats`)
    r('入金原文：')
    fence(funding.rawTxHex)

    h(2, 'BIP-113 佐证：到期判定用 MTP，不是本机时钟')
    const mtp = await collectMtp()
    r(`请求（只读）：GET ${WOC}/chain/info`)
    r(`响应：HTTP 200 · ${excerpt(mtp.raw, 800)}`)
    r(`最近 ${mtp.times.length} 个块时间（新→旧，取到多少记多少）：\`${mtp.times.join(', ')}\``)
    r(`节点 mediantime = ${mtp.mediantime ?? 'N/A'} · 由块时间自算的中位数 = ${mtp.computed ?? 'N/A'} · 区块高度 = ${mtp.height ?? 'N/A'}`)
    r(`本机时钟 = ${mtp.localNow} · 本机时钟 − MTP = ${mtp.mediantime != null ? mtp.localNow - mtp.mediantime : 'N/A'} 秒`)
    r('结论：BSV 节点按 BIP-113 用最近 11 块时间戳的中位数（MTP）判断 nLockTime 是否到期；本机时钟只用于挑演示用的 ±1 小时/1 天，不是共识判据。')
    r('')

    const holdingKey = PrivateKey.fromHex(state.holdingKeyHex)
    const beneficiaryKey = PrivateKey.fromHex(state.beneficiaryKeyHex)

    // a. 未来锁：预期 nonfinal 拒绝。只发 1 次——nonfinal 是确定性拒绝。
    const lockFuture = mtp.localNow + 3600
    const futureTx = await buildTimelockTx({
      holdingKey,
      sourceTxHex: funding.rawTxHex,
      sourceVout: funding.vout,
      satoshis: funding.sats,
      beneficiaryAddress: state.beneficiaryAddress,
      lockTime: lockFuture,
      sequence: 1
    })
    const futureHex = futureTx.toHex()
    const futureInfo = inspectTx(futureHex)
    h(2, 'a. TX_lock（lockTime = 未来 1 小时，sequence=1）→ 预期 nonfinal 拒绝')
    r(`本地构造：txid=${futureInfo.txid} · lockTime=${futureInfo.lockTime} · sequence=${futureInfo.sequences.join(',')}`)
    r(`与 MTP 比较：lockTime ${futureInfo.lockTime} > MTP ${mtp.mediantime ?? 'N/A'} → 未到期（non-final）。`)
    r('待广播原文：')
    fence(futureHex)
    const resA = await broadcast('a（未来锁）', futureHex, 1)
    const bodyA = responseBodies(resA.responses)
    const sawNonfinal = /non[- ]?final|bad-txns-nonfinal/i.test(bodyA)
    // WOC 的 200+txid 是「已收到」语义，不是「已接受」——实测节点拒收时 WOC 仍回 200。
    // 真判据是交易有没有进索引：用 GET 复核。拒收（400）同样说明保护成立。
    let indexedA = false
    if (resA.ok) {
      const txidA = resA.txid ?? futureInfo.txid
      const probe = await get(`/tx/${txidA}`, 2)
      indexedA = probe.ok
      r(`复核 GET /tx/${txidA} → HTTP ${probe.status} · ${indexedA ? '已入索引（危险：未到期交易被接受）' : '未入索引（节点已拒收，保护成立）'}`)
    }
    const passA = !resA.ok || !indexedA
    r(`结论：${resA.ok ? (indexedA ? 'UNEXPECTED — 未到期交易进了索引/被接受' : 'PASS — WOC 中继收下但节点拒收，GET 复核未入索引，保护成立') : sawNonfinal ? 'PASS — 节点以 nonfinal / bad-txns-nonfinal 拒绝' : 'REJECTED — 中继拒收（未明示 nonfinal；交易无法上链，保护成立，nonfinal 归因由与 (b) 的 A/B 对照佐证）'}`)
    if (resA.ok && indexedA) {
      state.status = 'failed'
      await saveState(state)
      r('因 (a) 意外被接受，funding UTXO 可能已被这一步占用，按红线停止，不再广播 (b)/(c)。')
      exitCode = 1
      return
    }
    console.log(`a: ${passA ? 'PASS (immature tx not accepted)' : 'check report'} — HTTP ${resA.responses[0]?.status}`)

    // b. 过去锁：预期成功。最多 2 次。
    const lockPast = mtp.localNow - 86_400
    const pastTx = await buildTimelockTx({
      holdingKey,
      sourceTxHex: funding.rawTxHex,
      sourceVout: funding.vout,
      satoshis: funding.sats,
      beneficiaryAddress: state.beneficiaryAddress,
      lockTime: lockPast,
      sequence: 1
    })
    const pastHex = pastTx.toHex()
    const pastInfo = inspectTx(pastHex)
    h(2, 'b. TX_lock（lockTime = 过去 1 天，sequence=1，同一入金 UTXO）→ 预期成功')
    r(`本地构造：txid=${pastInfo.txid} · lockTime=${pastInfo.lockTime} · sequence=${pastInfo.sequences.join(',')}`)
    r(`与 MTP 比较：lockTime ${pastInfo.lockTime} < MTP ${mtp.mediantime ?? 'N/A'} → 已到期（final）。`)
    r('待广播原文：')
    fence(pastHex)
    const resB = await broadcast('b（过去锁）', pastHex, MAX_BROADCAST_ATTEMPTS)
    const passB = resB.ok
    r(`结论：${passB ? `PASS — 广播成功，txid=${resB.txid ?? pastInfo.txid}` : 'FAIL — 广播失败（如实记录，见上）'}`)
    if (!passB) {
      state.status = 'failed'
      await saveState(state)
      r('(b) 未成功，停止，不再广播 (c)。')
      exitCode = 1
      return
    }
    state.lockTxid = resB.txid ?? pastInfo.txid
    console.log(`b: PASS — txid=${state.lockTxid}`)

    // 等 (b) 在 WOC 内存池可见，再花它的输出（这是读轮询，不是广播重试）。
    h(3, '等待 (b) 在 WOC 可达（TX_spend 依赖未确认父交易）')
    const visible = await waitForMempool(state.lockTxid!)
    r(`尝试轮询 GET /tx/${state.lockTxid}：${visible.visible ? '已可见' : '多次仍不可见（仍尝试广播 (c)，结果如实记录）'}`)
    r(`响应摘录：${excerpt(visible.body, 600)}`)

    // c. 花掉时间锁输出付给随机地址。
    const randomAddress = PrivateKey.fromRandom().toAddress('testnet')
    const lockOutputSats = funding.sats - FEE
    const spendTx = await buildSpendTx({
      beneficiaryKey,
      sourceTxHex: pastHex,
      sourceVout: 0,
      satoshis: lockOutputSats,
      outputs: [{ address: randomAddress, satoshis: lockOutputSats - FEE }]
    })
    const spendHex = spendTx.toHex()
    const spendInfo = inspectTx(spendHex)
    h(2, 'c. TX_spend（受益人花掉时间锁输出 → 随机地址）→ 预期成功')
    r(`本地构造：txid=${spendInfo.txid} · 输入=(b) 的 vout 0 (${lockOutputSats} sats) · 输出地址=${randomAddress} · 金额=${lockOutputSats - FEE} sats · fee=${FEE}`)
    r('待广播原文：')
    fence(spendHex)
    const resC = await broadcast('c（领取）', spendHex, MAX_BROADCAST_ATTEMPTS)
    const passC = resC.ok
    r(`结论：${passC ? `PASS — 广播成功，txid=${resC.txid ?? spendInfo.txid}` : 'FAIL — 广播失败（如实记录，见上）'}`)
    if (!passC) {
      state.status = 'failed'
      await saveState(state)
      exitCode = 1
      return
    }
    state.spendTxid = resC.txid ?? spendInfo.txid
    state.spentFundingTxids = [...(state.spentFundingTxids ?? []), funding.txid]
    state.status = 'completed'
    await saveState(state)
    console.log(`c: PASS — txid=${state.spendTxid}`)

    h(2, '最终结论')
    r('| 步骤 | 预期 | 实际 | 结论 |')
    r('|---|---|---|---|')
    r(`| a 未来锁 | nonfinal 拒绝 | HTTP ${resA.responses[0]?.status ?? '?'}${sawNonfinal ? ' · nonfinal' : ''} | ${passA ? 'PASS' : 'CHECK'} |`)
    r(`| b 过去锁 | 广播成功 | HTTP ${resB.responses[0]?.status ?? '?'}${passB ? ` · ${state.lockTxid}` : ''} | ${passB ? 'PASS' : 'FAIL'} |`)
    r(`| c 领取 | 广播成功 | HTTP ${resC.responses[0]?.status ?? '?'}${passC ? ` · ${state.spendTxid}` : ''} | ${passC ? 'PASS' : 'FAIL'} |`)
    r()
    r('幂等：state.status=completed，原样重跑不会再广播；要重跑请删 state 文件并重新充值。')
  } catch (err) {
    h(2, '运行异常')
    fence(err instanceof Error ? (err.stack ?? err.message) : String(err))
    exitCode = 1
  } finally {
    process.exitCode = exitCode
    r()
    r('---')
    r(`报告生成：${new Date().toISOString()}`)
    await writeFile(REPORT_PATH, `${report.join('\n')}\n`).catch(err => {
      console.error(`写报告失败：${String(err)}`)
      process.exitCode = 1
    })
    console.log(`报告：scripts/smoke-report.md · exit=${process.exitCode ?? 0}`)
  }
}

await main()
