/**
 * 直连公开区块链接口（本实例没有自己的 Worker）。
 *
 * 链上只读走公开 provider 回退（BananaBlocks → WhatsOnChain）。
 * 广播先试网络对应的公开 ARC 节点（POST /tx + 轮询 GET /tx/{txid}），失败再回落
 * WhatsOnChain POST /tx/raw；最终以 chainTx 查询为唯一真相，202/200 只算「已提交」。
 * Banana 的广播路由（含 WoC 兼容的 /tx/raw）拒绝带外站 Origin 的请求（403 防滥用），
 * 纯浏览器应用每次 fetch 都带 Origin，故该跳在 app 侧不可用（见 DESIGN §5）。
 * 全部请求 credentials: 'omit'、带超时，错误统一成 ApiError。网络由部署配置
 * src/shared/config.ts 的 DEFAULT_NETWORK 决定。
 *
 * 单文件离线恢复器不得引入本模块——它是 wallet-tier，连接公开接口。
 */

import { Transaction } from '@bsv/sdk'
import type { BsvNetwork } from '../core/network.ts'
import { DEFAULT_NETWORK, broadcasterBases } from '../shared/config.ts'
import { FALLBACK_RATE_SATS_PER_KB } from '../shared/fee-rate.ts'
import { BROADCAST_COPY, l, t } from '../shared/i18n.ts'

export class ApiError extends Error {
  readonly code: string
  readonly status: number

  constructor (code: string, message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

const TIMEOUT_MS = 15_000
/** ARC 提交 / 状态查询的独立上限，比只读查询更紧。 */
const BROADCAST_TIMEOUT_MS = 8_000
const STATUS_TIMEOUT_MS = 8_000
/** 最多轮询 3 次、间隔 1s；拿到 SEEN_ON_NETWORK / MINED 立即停。导出让测试从同一事实源推导。 */
export const STATUS_POLLS = 3
const STATUS_POLL_DELAY_MS = 1_000

/** WOC 的 URL 段是 test / main，不是 testnet / mainnet。导出让测试从同一事实源推导。 */
export const WOC_SEGMENT: Record<BsvNetwork, string> = { testnet: 'test', mainnet: 'main' }

/** 费率成功结果的缓存时长：表单重复打开直接命中，不再打网络。 */
const FEE_RATE_TTL_MS = 60_000
/** 按网络缓存成功费率；失败（含回退值）不入缓存，下次重试。 */
const feeRateCache = new Map<BsvNetwork, { rateSatPerKb: number, at: number }>()

/** MTP 成功结果的缓存时长：共识时钟只随新块变化，2 分钟足够且节省请求。 */
const CHAIN_MTP_TTL_MS = 120_000
/** 按网络缓存成功 MTP；失败返回 null 且不入缓存，下次重试。 */
const chainMtpCache = new Map<BsvNetwork, { mtp: number, at: number }>()

/** BananaBlocks base — 只读 provider 首源，也是费率 policy 的首候选（ARC 兼容镜像）。 */
export function bananaBlocksBase (network: BsvNetwork): string {
  return network === 'mainnet'
    ? 'https://bananablocks.com/api/v1'
    : 'https://test.bananablocks.com/api/v1'
}

/**
 * 只读 provider 回退顺序：primary 失败再试 fallback。
 * BananaBlocks 主源（Cloudflare 承载、提供 WOC 兼容镜像、无紧限流），
 * WhatsOnChain 兜底（免费层限流紧，实测会 429）。
 */
function baseUrls (network: BsvNetwork): string[] {
  return [
    bananaBlocksBase(network),
    `https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[network]}`
  ]
}

/** `/blocks` 响应可能是裸数组，也可能是 `{ blocks: [...] }` 之类的包裹；防御式取数组。 */
function blockListOf (parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed
  if (typeof parsed === 'object' && parsed !== null) {
    for (const key of ['blocks', 'data', 'result', 'items']) {
      const value = (parsed as Record<string, unknown>)[key]
      if (Array.isArray(value)) return value
    }
  }
  return []
}

/** 块条目里的秒级时间戳：`time` / `timestamp`，数字或纯数字字符串都接受。 */
function blockTimeOf (item: unknown): number | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  for (const key of ['time', 'timestamp']) {
    const value = (item as Record<string, unknown>)[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  }
  return undefined
}

/** block header 的 median-time-past：`mediantime`（WOC）等字段名。 */
function medianTimeOf (item: unknown): number | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  for (const key of ['mediantime', 'medianTime', 'median_time']) {
    const value = (item as Record<string, unknown>)[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d+$/.test(value)) return Number(value)
  }
  return undefined
}

/**
 * 共识时钟（MTP = median-time-past）：最近 11 个区块时间戳的中位数。
 *
 * MTP 是 nLockTime 共识最终性的判据——节点按它判定一笔时间锁交易是否 final。
 * 主源读 BananaBlocks `GET /blocks?limit=11`（11 个块条目，新→旧，取 `time`，
 * 排序后取中位数 index 5）；兜底读 WhatsOnChain `GET /block/headers?limit=1`
 * 的 tip 条目自带的 `mediantime`。2026-12-06 双源实测同秒一致（1796518822）。
 * 成功结果按网络缓存 CHAIN_MTP_TTL_MS（MTP 只随新块变化），失败不缓存；
 * **任何失败返回 null，绝不 throw**——调用方拿不到时回退本机时钟。
 */
export async function chainMTP (network: BsvNetwork): Promise<number | null> {
  const cached = chainMtpCache.get(network)
  if (cached != null && Date.now() - cached.at < CHAIN_MTP_TTL_MS) return cached.mtp

  // 主源：Banana 的 11 块列表 → 取排序后的中位数。
  try {
    const response = await fetchWithTimeout(`${bananaBlocksBase(network)}/blocks?limit=11`, {
      headers: { accept: 'application/json' }
    })
    if (response.ok) {
      const list = blockListOf(await response.json() as unknown)
      const times = list
        .map(blockTimeOf)
        .filter((time): time is number => time != null)
      if (times.length >= 11) {
        // 列表新→旧：取最近 11 个，排序后 index 5 即中位数。
        const median = times.slice(0, 11).sort((a, b) => a - b)[5]!
        chainMtpCache.set(network, { mtp: median, at: Date.now() })
        return median
      }
    }
  } catch { /* 主源失败，试兜底 */ }

  // 兜底：WOC block headers 的 tip 自带 mediantime。
  try {
    const response = await fetchWithTimeout(
      `https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[network]}/block/headers?limit=1`,
      { headers: { accept: 'application/json' } }
    )
    if (response.ok) {
      const parsed = await response.json() as unknown
      const tip = Array.isArray(parsed) ? parsed[0] : parsed
      const mtp = medianTimeOf(tip)
      if (mtp != null) {
        chainMtpCache.set(network, { mtp, at: Date.now() })
        return mtp
      }
    }
  } catch { /* 兜底失败 */ }

  return null
}

export interface BroadcastGuardResult {
  /** true = MTP 还没越过 nLockTime，不应发广播请求。 */
  blocked: boolean
  /** blocked 时给用户看的既有 notFinal 文案。 */
  message?: string
}

/**
 * 广播前预检：先读共识时钟（MTP），未越过 nLockTime 时不发广播请求，直接返回
 * 既有 notFinal 文案。MTP 拿不到时不预检（blocked=false），调用方照常提交，
 * 由节点拒绝文案兜底。
 */
export async function guardBroadcastByMtp (
  lockTime: number,
  network: BsvNetwork = DEFAULT_NETWORK
): Promise<BroadcastGuardResult> {
  const mtp = await chainMTP(network)
  if (mtp != null && mtp <= lockTime) return { blocked: true, message: t(BROADCAST_COPY.notFinal) }
  return { blocked: false }
}

async function fetchWithTimeout (url: string, init: RequestInit, timeoutMs: number = TIMEOUT_MS): Promise<Response> {
  // 平台原生超时信号：省掉一次性 AbortController + setTimeout 样板。
  // 注意超时会以 TimeoutError 而非 AbortError 拒绝；本模块统一按 ApiError 处理。
  return await fetch(url, { ...init, credentials: 'omit', signal: AbortSignal.timeout(timeoutMs) })
}

/** JSON 体可能是空的 / 非 JSON；一律当成空对象，不让它把广播链打断。 */
async function jsonRecord (response: Response): Promise<Record<string, unknown>> {
  try {
    const parsed = await response.json() as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* 空体 / 非 JSON */ }
  return {}
}

/** 已读成 text 的响应体：尽量还原成对象，非 JSON / 空体返回空对象。 */
function recordOf (text: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* 非 JSON */ }
  return {}
}

function sleep (ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function firstString (record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

function firstNumber (record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return undefined
}

const MSG_UNAVAILABLE = (): string => t(l('链上查询暂时不可用', 'Chain lookup is temporarily unavailable'))
const MSG_NOT_FOUND = (): string => t(l('链上没有这笔交易', 'Transaction not found on chain'))

/** 不发网络请求：网络是部署配置，构建时确定。 */
export interface HealthResponse {
  ok: boolean
  network: BsvNetwork
}

export function health (): Promise<HealthResponse> {
  return Promise.resolve({ ok: true, network: DEFAULT_NETWORK })
}

export interface ChainTxResponse {
  txid: string
  found: boolean
  confirmations: number
  blockhash?: string
  blocktime?: number
}

/**
 * 查确认数：依次尝试两个 provider。
 *
 * 404 是「该 provider 的视角里没有」，不是「链上没有」——广播（raw hex）走
 * WhatsOnChain，某家索引器可能先看到；只有全部 provider 都说没有才算 found:false。
 * 一家 404、另一家硬失败时抛 ERR_CHAIN_UNAVAILABLE，不做「未广播」的断言。
 */
export async function chainTx (txid: string): Promise<ChainTxResponse> {
  let sawNotFound = false
  for (const base of baseUrls(DEFAULT_NETWORK)) {
    try {
      const response = await fetchWithTimeout(`${base}/tx/${encodeURIComponent(txid)}`, {
        headers: { accept: 'application/json' }
      })
      if (response.status === 404) { sawNotFound = true; continue }
      if (!response.ok) continue
      const record = await response.json() as Record<string, unknown>
      const blockhash = firstString(record, ['blockhash', 'blockHash'])
      const blocktime = firstNumber(record, ['blocktime', 'blockTime'])
      // 没有 confirmations 字段但有 blockhash 时按 1 确认算。
      const confirmations = firstNumber(record, ['confirmations']) ?? (blockhash != null ? 1 : 0)
      return {
        txid,
        found: true,
        confirmations,
        ...(blockhash != null ? { blockhash } : {}),
        ...(blocktime != null ? { blocktime } : {})
      }
    } catch {
      // 当前 provider 失败，试下一个。
    }
  }
  if (sawNotFound) return { txid, found: false, confirmations: 0 }
  throw new ApiError('ERR_CHAIN_UNAVAILABLE', MSG_UNAVAILABLE(), 0)
}

/** 公开交易原文：纯 hex 文本，trim / 校验偶数 hex / 转小写。 */
export async function sourceTx (txid: string): Promise<{ txid: string, rawTxHex: string }> {
  let sawNotFound = false
  for (const base of baseUrls(DEFAULT_NETWORK)) {
    // WoC 风格 {base}/tx/{id}/hex；BananaBlocks 风格去掉末尾 /api/v1 再拼回。
    const paths = [
      `${base}/tx/${encodeURIComponent(txid)}/hex`,
      `${base.replace(/\/api\/v1$/, '')}/api/v1/tx/${encodeURIComponent(txid)}/hex`
    ]
    for (const url of paths) {
      try {
        const response = await fetchWithTimeout(url, { headers: { accept: 'text/plain' } })
        if (response.status === 404) { sawNotFound = true; continue }
        if (!response.ok) continue
        const text = (await response.text()).trim()
        if (!/^[0-9a-fA-F]+$/.test(text) || text.length % 2 !== 0) continue
        return { txid, rawTxHex: text.toLowerCase() }
      } catch {
        // 当前 provider / 路径失败，试下一个。
      }
    }
  }
  if (sawNotFound) throw new ApiError('ERR_TX_NOT_FOUND', MSG_NOT_FOUND(), 404)
  throw new ApiError('ERR_CHAIN_UNAVAILABLE', MSG_UNAVAILABLE(), 0)
}

/**
 * 查入金输出是否已被花费：WhatsOnChain 用地址未花费列表，BananaBlocks 用交易
 * outputs[].spent。两个 provider 都拿不到结论时返回 null —— 上层不得据此断言失效。
 */
export async function chainUtxoSpent (address: string, txid: string, vout: number): Promise<boolean | null> {
  for (const base of baseUrls(DEFAULT_NETWORK)) {
    try {
      if (base.startsWith('https://api.whatsonchain.com/')) {
        const response = await fetchWithTimeout(`${base}/address/${encodeURIComponent(address)}/unspent`, {
          headers: { accept: 'application/json' }
        })
        if (!response.ok) continue
        const list = await response.json() as Array<Record<string, unknown>>
        if (!Array.isArray(list)) continue
        const stillUnspent = list.some(u => u.tx_hash === txid && Number(u.tx_pos) === vout)
        return !stillUnspent
      }
      const response = await fetchWithTimeout(`${base}/tx/${encodeURIComponent(txid)}`, {
        headers: { accept: 'application/json' }
      })
      if (!response.ok) continue
      const record = await response.json() as { outputs?: Array<{ index?: number, spent?: boolean }> }
      if (!Array.isArray(record.outputs)) continue
      const output = record.outputs.find(o => Number(o.index) === vout)
      if (typeof output?.spent === 'boolean') return output.spent
    } catch {
      // 当前 provider 失败，试下一个。
    }
  }
  return null
}

export type BroadcastStatus = 'seen' | 'mined' | 'pending'

export interface BroadcastResponse {
  ok: boolean
  txid?: string
  /** 202/200 只代表「已提交」，不是成功；最终状态以 chainTx 为准。 */
  status?: BroadcastStatus
  /** ARC 报 MINED 时可能附带 merklePath，仅在存在时回填。 */
  merklePath?: string
}

/** @bsv/sdk 2.8.11 的签名是 id('hex')，没有 getId()。本地算不出时返回 undefined。 */
function localTxidOf (rawTxHex: string): string | undefined {
  try {
    return Transaction.fromHex(rawTxHex).id('hex')
  } catch {
    return undefined
  }
}

function arcStatus (record: Record<string, unknown>): string | undefined {
  return firstString(record, ['txStatus', 'status'])?.toUpperCase()
}

function isTerminalArcStatus (status: string): boolean {
  return status === 'REJECTED' || status === 'DOUBLE_SPEND_ATTEMPTED'
}

function terminalArcError (status: string): ApiError {
  return new ApiError(
    'ERR_TX_REJECTED',
    status === 'DOUBLE_SPEND_ATTEMPTED' ? t(BROADCAST_COPY.doubleSpend) : t(BROADCAST_COPY.rejected),
    400
  )
}

function isTerminalError (err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'ERR_TX_REJECTED' || err.code === 'ERR_TX_NOT_FINAL')
}

/**
 * 共识时钟（MTP）拒绝：本机时钟已过 nLockTime，但链的 median-time-past 还没追上来，
 * 节点报 "not final"。交易本身有效，等几分钟到两小时重试即可——按可重试错误上报。
 * 用判词子串匹配，不依赖各家 status 枚举。
 */
function notFinalError (text: string): ApiError | undefined {
  const lower = text.toLowerCase()
  if (!lower.includes('median-time-past') && !lower.includes('nlocktime is in the future')) return undefined
  return new ApiError('ERR_TX_NOT_FINAL', t(BROADCAST_COPY.notFinal), 400)
}

interface PollResult {
  seen: boolean
  merklePath?: string
}

/** ARC 状态查询：最多 3 次、1s 间隔；只在 SEEN_ON_NETWORK / MINED 停。 */
async function pollArcStatus (base: string, txid: string): Promise<PollResult> {
  for (let attempt = 0; attempt < STATUS_POLLS; attempt++) {
    if (attempt > 0) await sleep(STATUS_POLL_DELAY_MS)
    try {
      const response = await fetchWithTimeout(
        `${base}/tx/${encodeURIComponent(txid)}`,
        { headers: { accept: 'application/json' } },
        STATUS_TIMEOUT_MS
      )
      if (response.status >= 500) continue
      const record = await jsonRecord(response)
      const status = arcStatus(record)
      if (status != null && isTerminalArcStatus(status)) throw terminalArcError(status)
      if (status === 'SEEN_ON_NETWORK' || status === 'MINED') {
        const merklePath = firstString(record, ['merklePath'])
        return { seen: true, ...(merklePath != null ? { merklePath } : {}) }
      }
    } catch (err) {
      if (isTerminalError(err)) throw err
      // 网络错误 / 超时：本轮作废，继续下一次轮询。
    }
  }
  return { seen: false }
}

/**
 * 广播已签名的公开原文。顺序：网络对应的 ARC 节点（提交 + 轮询复核，只有拿到 EF 才走）
 * → WhatsOnChain `POST /tx/raw` 兜底 → chainTx 查证。
 *
 * ARC 只接受 BRC-30 扩展格式（EF），所以只有拿到 efHex 时才走 ARC 分支；
 * 没有 efHex（老文件 / 入金交易）时完全跳过 ARC，直接进 WhatsOnChain 回落。
 * 任何重试都发同一份字节，绝不从输入重建交易。本地 txid 始终由 rawTxHex 计算。
 * 202/200 只算「已提交」，ok=true 的最终 status 由链上决定。ARC 报 MTP 未越过
 * （"not final"）时抛可重试的 ERR_TX_NOT_FINAL，不当成交易无效。
 * 全链路都没拿到提交回执且链上查不到时抛 ApiError，由前端引导用户复制原文。
 */
export async function broadcast (rawTxHex: string, efHex?: string): Promise<BroadcastResponse> {
  const local = localTxidOf(rawTxHex)
  let reportedTxid: string | undefined
  let submitted = false
  let seen = false
  let merklePath: string | undefined
  let fallbackError: ApiError | undefined

  if (efHex != null && efHex !== '') {
    for (const base of broadcasterBases(DEFAULT_NETWORK)) {
      try {
        const response = await fetchWithTimeout(`${base}/tx`, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain', accept: 'application/json' },
          body: efHex
        }, BROADCAST_TIMEOUT_MS)
        const text = await response.text()
        if (!response.ok) {
          // 错误体里可能是 ARC 的判词：MTP 未越过（可重试）或显式 REJECTED。
          const rejected = notFinalError(text)
          if (rejected != null) throw rejected
          const errorStatus = arcStatus(recordOf(text))
          if (errorStatus != null && isTerminalArcStatus(errorStatus)) throw terminalArcError(errorStatus)
          continue // 其它 4xx/5xx：换下一个节点
        }
        const record = recordOf(text)
        const status = arcStatus(record)
        if (status != null && isTerminalArcStatus(status)) throw terminalArcError(status)
        const bodyTxid = firstString(record, ['txid'])
        if (bodyTxid != null) reportedTxid = bodyTxid
        submitted = true
        if (status === 'SEEN_ON_NETWORK' || status === 'MINED') {
          const mp = firstString(record, ['merklePath'])
          if (mp != null) merklePath = mp
          seen = true
          break
        }
        // RECEIVED / PENDING_RETRY 只是提交回执，必须轮询复核。
        if (local != null) {
          const polled = await pollArcStatus(base, local)
          if (polled.seen) {
            if (polled.merklePath != null) merklePath = polled.merklePath
            seen = true
            break
          }
        }
      } catch (err) {
        if (isTerminalError(err)) throw err
        // 网络错误 / 超时：换下一个 ARC 节点，原文不变。
      }
    }
  }

  // ARC 没有给出上链证据（或没有 EF 可发）：回落到 WhatsOnChain 兜底。
  if (!seen) {
    const url = `https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[DEFAULT_NETWORK]}/tx/raw`
    try {
      const response = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txhex: rawTxHex })
      })
      const body = await response.text()
      if (!response.ok) {
        // WoC 的 400 常是「已知交易 / bad-txn-update」，不是广播失败——
        // 交给最后的 chainTx 判定，不在这里报错。但 400 也可能带节点判词
        // （如 "Missing inputs"），要说给用户听，别让他开 DevTools 才知道原因。
        if (response.status !== 400) {
          fallbackError = new ApiError(
            'ERR_BROADCAST_FAILED',
            t(l(`广播失败（${response.status}）`, `Broadcast failed (${response.status})`)),
            response.status
          )
        } else {
          const detail = body.trim().replace(/\s+/g, ' ').slice(0, 200)
          if (detail !== '' && !/already|bad-txn-update|known/i.test(detail)) {
            fallbackError = new ApiError(
              'ERR_BROADCAST_FAILED',
              t(l(`广播失败（400）：${detail}`, `Broadcast failed (400): ${detail}`)),
              400
            )
          }
        }
      } else {
        submitted = true
        try {
          const parsed = JSON.parse(body) as { txid?: unknown }
          if (typeof parsed.txid === 'string' && parsed.txid !== '') reportedTxid = parsed.txid
        } catch {
          // 非 JSON 响应体：仍算已提交，只是拿不到 txid。
        }
      }
    } catch (err) {
      fallbackError = err instanceof ApiError
        ? err
        : new ApiError(
            'ERR_BROADCAST_FAILED',
            t(l(`广播失败：${String(err)}`, `Broadcast failed: ${String(err)}`)),
            0
          )
    }
  }

  // 最终真相：链上查询。本地 txid 优先，拿不到才用广播器回报的。
  const txid = local ?? reportedTxid
  let chain: ChainTxResponse | null = null
  if (txid != null) {
    try { chain = await chainTx(txid) } catch { chain = null }
  }
  if (chain?.found === true) {
    return {
      ok: true,
      txid: txid ?? chain.txid,
      status: chain.confirmations > 0 || merklePath != null ? 'mined' : 'seen',
      ...(merklePath != null ? { merklePath } : {})
    }
  }
  if (!submitted && !seen) {
    throw fallbackError ?? new ApiError('ERR_BROADCAST_FAILED', t(BROADCAST_COPY.failed), 0)
  }
  return {
    ok: true,
    ...(txid != null ? { txid } : {}),
    status: 'pending',
    ...(merklePath != null ? { merklePath } : {})
  }
}

export interface FeeRateResult {
  /** 当前费率（sat/kB）；取数失败时是回退值。 */
  rateSatPerKb: number
  /** 是否真的从接口取到；false 表示用了回退值，UI 要如实说明。 */
  ok: boolean
}

/**
 * 当前网络费率（sat/kB）：首读 BananaBlocks 的 policy 端点（ARC 兼容镜像、低延迟），
 * 再并行级联广播第一跳（ARC 广播器）的 policy 端点，取其 miningFee 折算成 sat/kB——
 * 与广播方自身政策对齐，低费交易不会在首跳被拒。
 * `[BananaBlocks, ...broadcasterBases]` 每个 base 拼 `/policy` 并行请求，取最先解析
 * 成功的结果（Promise.any 语义）；成功结果按网络缓存 FEE_RATE_TTL_MS，失败不缓存。
 * 全部不可达 / 结构不符时回退静态兜底 FALLBACK_RATE_SATS_PER_KB。
 */
export async function fetchFeeRateSatsPerKb (network: BsvNetwork): Promise<FeeRateResult> {
  const cached = feeRateCache.get(network)
  if (cached != null && Date.now() - cached.at < FEE_RATE_TTL_MS) {
    return { rateSatPerKb: cached.rateSatPerKb, ok: true }
  }

  // Banana 的 base 已带 /api/v1，拼上 /policy 正好是验证过的 ARC 兼容端点；ARC 的拼法不变。
  // 每个 base 的拒绝都归一成 Error，Promise.any 拿到的永远是 AggregateError；
  // 被淘汰的分支也会被 any 挂上处理器，不会留下未处理的拒绝。
  const candidates = [bananaBlocksBase(network), ...broadcasterBases(network)]
  const attempts = candidates.map(async (base): Promise<number> => {
    const response = await fetchWithTimeout(`${base}/policy`, { headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`policy ${response.status}`)
    const data = await response.json() as {
      policy?: { miningFee?: { satoshis?: number, bytes?: number } }
    }
    const satoshis = data.policy?.miningFee?.satoshis
    const bytes = data.policy?.miningFee?.bytes
    if (typeof satoshis !== 'number' || typeof bytes !== 'number') throw new Error('policy shape')
    const rate = satoshis / bytes * 1000
    if (!Number.isFinite(rate) || rate <= 0) throw new Error('policy rate')
    return rate
  })

  try {
    const rate = await Promise.any(attempts)
    feeRateCache.set(network, { rateSatPerKb: rate, at: Date.now() })
    return { rateSatPerKb: rate, ok: true }
  } catch {
    return { rateSatPerKb: FALLBACK_RATE_SATS_PER_KB, ok: false }
  }
}
