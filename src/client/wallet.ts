/**
 * 入金轨道（DESIGN §4.1）。
 *
 * 无登录、无签名 challenge、无 Session：钱包只在入金这一步用 BRC-100
 * `createAction` 向保管地址付一次款。拿到的交易原文当场在本地签出 TX_lock，
 * 不经过服务端确认闸门。PROTOCOL_ID / 身份派生常量留在这里做钱包能力协商；
 * v1 没有云端 seal，不再需要 createHmac / HMAC KEK。
 */

import { P2PKH } from '@bsv/sdk'
import {
  connectBrc100Wallet,
  WalletAccessError,
  type Brc100Wallet,
  type WalletErrorMessages
} from '@bitspv/brc100/wallet-access'
import type { BsvNetwork } from '../core/network.ts'
import { inspectTx } from '../core/transactions.ts'
import { normalizePayResult, type CreateActionResult } from '../shared/funding.ts'
import { l, t } from '../shared/i18n.ts'
import { ApiError, sourceTx } from './api.ts'

/** BRC-43 app 命名空间。一旦上线永不修改，否则会锁死既有授权。 */
const PROTOCOL_ID: readonly [number, string] = [1, 'bitspv trust']
const IDENTITY_KEY_ID = 'identity'
const AUTH_COUNTERPARTY = 'self'

/** createAction 是 WalletClient 提供的支付能力，Brc100Wallet 基础接口没有声明。 */
interface PayingWallet extends Brc100Wallet {
  createAction?: (args: {
    description: string
    outputs: Array<{ lockingScript: string, satoshis: number, outputDescription?: string }>
  }) => Promise<CreateActionResult>
}

export interface FundingResult {
  rawTxHex: string
  txid: string
  sourceVout: number
  sats: number
}

/** 钱包连接失败的逐语提示（沿用 i18n 的 l/t 对）。 */
export function walletMessages (): WalletErrorMessages {
  return {
    WALLET_NOT_FOUND: t(l(
      '没有检测到 BRC-100 钱包。请安装并打开一个 BSV 钱包（例如 BSV Desktop / bsv-browser）。',
      'No BRC-100 wallet detected. Install and open a BSV wallet (e.g. BSV Desktop / bsv-browser).'
    )),
    WALLET_IP_ORIGIN: t(l('钱包不接受 IP 地址来源，请用域名访问本站。', 'Wallets refuse IP origins — open this site via its hostname.')),
    WALLET_REJECTED: t(l('你在钱包里拒绝了授权。', 'You denied the authorization in your wallet.')),
    WALLET_PROTOCOL_DESCRIPTION_MISSING: t(l('钱包缺少协议描述。', 'The wallet is missing the protocol description.')),
    WALLET_UNAVAILABLE: t(l('钱包暂时不可用，请稍后再试。', 'The wallet is temporarily unavailable — please try again.'))
  }
}

let wallet: PayingWallet | null = null

/** 连接并授权一次；授权按 origin 记在钱包里，后续支付不再弹窗。 */
export async function connectWallet (): Promise<void> {
  const access = await connectBrc100Wallet({
    hostname: location.hostname,
    protocolID: PROTOCOL_ID,
    keyID: IDENTITY_KEY_ID,
    counterparty: AUTH_COUNTERPARTY,
    messages: walletMessages()
  })
  wallet = access.wallet as PayingWallet
}

function isDevMode (): boolean {
  if (!/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)) return false
  return new URLSearchParams(location.search).get('dev') === '1'
}

/** 开发模式的本地兜底：贴入 txid，从无状态端点取公开原文（不上传任何密钥）。 */
async function pasteFundingTxid (network: BsvNetwork): Promise<string> {
  const raw = window.prompt?.(
    t(l(
      `开发模式（${network}）：请粘贴入金交易的 txid，本地读取原文后继续。`,
      `Dev mode (${network}): paste the funding txid; the raw transaction is read locally.`
    )),
    ''
  )?.trim() ?? ''
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new ApiError('wallet_pay_result', t(l('txid 无效，应为 64 位十六进制字符。', 'Invalid txid — expected 64 hex characters.')), 400)
  }
  try {
    const source = await sourceTx(raw.toLowerCase())
    return source.rawTxHex
  } catch (err) {
    throw new ApiError('wallet_pay_result', t(l(
      `无法按 txid 读取交易原文：${String(err)}`,
      `Could not read the transaction by txid: ${String(err)}`
    )), 502)
  }
}

/**
 * 向指定地址付款，返回入金交易原文。
 * 主轨道用 createAction；钱包不支持支付或被拒时，仅 ?dev=1 + loopback 允许贴 txid 兜底。
 */
export async function payToAddress (address: string, sats: number, network: BsvNetwork): Promise<string> {
  if (!Number.isSafeInteger(sats) || sats <= 0) {
    throw new ApiError('wallet_pay_result', t(l('金额必须是正整数 satoshi。', 'Amount must be a positive integer of satoshis.')), 400)
  }
  // P2PKH().lock 会拒绝无效地址；网络参数用于开发模式提示（锁定脚本本身与网络无关）。
  const lockingScript = new P2PKH().lock(address).toHex()

  if (wallet == null && isDevMode()) return await pasteFundingTxid(network)

  const connected = wallet ?? await connectWallet().then(() => wallet!)
  if (typeof connected?.createAction !== 'function') {
    if (isDevMode()) return await pasteFundingTxid(network)
    throw new ApiError('wallet_no_pay', t(l(
      '当前钱包不支持支付。请换一个支持 BRC-100 支付的钱包（例如 BSV Desktop）。',
      'This wallet can’t pay. Use a BRC-100 wallet that supports payments (e.g. BSV Desktop).'
    )), 400)
  }

  let result: CreateActionResult
  try {
    result = await connected.createAction({
      description: t(l('BitSPV Trust · 资金安排入金', 'BitSPV Trust · arrangement funding')),
      outputs: [{
        lockingScript,
        satoshis: sats,
        outputDescription: t(l('保管地址', 'Holding address'))
      }]
    })
  } catch (err) {
    if (isDevMode()) return await pasteFundingTxid(network)
    const message = err instanceof WalletAccessError ? err.message : String(err)
    throw new ApiError('wallet_pay_failed', t(l(
      `钱包支付失败：${message}`,
      `Wallet payment failed: ${message}`
    )), 400)
  }

  try {
    // normalizePayResult 归一三形状：rawTx / AtomicBEEF / txid 回落查原文。
    return await normalizePayResult(result, async txid => (await sourceTx(txid)).rawTxHex)
  } catch {
    throw new ApiError('wallet_pay_result', t(l(
      '钱包没有返回可用的交易原文，无法继续。资金可能已经付出——请先到钱包里核对交易。',
      'The wallet did not return a usable transaction. The funds may already have moved — check your wallet before retrying.'
    )), 502)
  }
}

/** 从入金原文里找出付给保管地址的输出，供 buildTimelockTx 使用。 */
export async function ensureFunding (rawTxHex: string, holdingAddress: string, network: BsvNetwork): Promise<FundingResult> {
  const info = inspectTx(rawTxHex)
  const expected = new P2PKH().lock(holdingAddress).toHex()
  const vout = info.outputs.findIndex(o => o.lockingScript === expected)
  if (vout < 0) {
    throw new ApiError('wallet_pay_result', t(l(
      `${network} 入金交易中没有付给保管地址的输出，请核对钱包支付的交易。`,
      `No output pays the holding address in this ${network} transaction — check the payment in your wallet.`
    )), 400)
  }
  const sats = info.outputs[vout]!.satoshis
  if (!Number.isSafeInteger(sats) || sats <= 0) {
    throw new ApiError('wallet_pay_result', t(l('入金输出金额无效。', 'The funding output has an invalid amount.')), 400)
  }
  return { rawTxHex, txid: info.txid, sourceVout: vout, sats }
}
