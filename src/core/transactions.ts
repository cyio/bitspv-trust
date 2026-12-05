/**
 * 三类交易构造。
 *
 * 关键共识规则（已核对 @bsv/sdk 与节点校验实现）：
 *   - input.sequence < 0xFFFFFFFF 才激活 tx.lockTime；=0xFFFFFFFF 时节点忽略 lockTime。
 *   - tx.lockTime >= 500,000,000 解析为 Unix 秒。
 *   - 未到点的交易是 non-final，节点拒绝入块（bad-txns-nonfinal）。
 */

import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'

export const FINAL_SEQUENCE = 0xffffffff
/** 预留手续费；长周期 UTXO 可用 CPFP 兜底。 */
export const DEFAULT_FEE_SATS = 500

interface SpendArgs {
  /** 包含待花费 UTXO 的前序交易原文。 */
  sourceTxHex: string
  sourceVout: number
  satoshis: number
  fee?: number
}

export interface LockArgs extends SpendArgs {
  holdingKey: PrivateKey
  beneficiaryAddress: string
  /** Unix 秒。 */
  lockTime: number
  /** 修订号，必须 < 0xFFFFFFFF。 */
  sequence: number
}

export interface CancelArgs extends SpendArgs {
  holdingKey: PrivateKey
  /** 撤回目标的地址（设立人自己的钱包）。 */
  returnAddress: string
}

export interface SpendOutput {
  address: string
  satoshis: number
}

export interface SpendTxArgs extends SpendArgs {
  beneficiaryKey: PrivateKey
  outputs: SpendOutput[]
}

function sourceOf (sourceTxHex: string): { sourceTXID: string, sourceTransaction: Transaction } {
  const sourceTransaction = Transaction.fromHex(sourceTxHex)
  return { sourceTXID: sourceTransaction.id('hex'), sourceTransaction }
}

function checkValue (satoshis: number, outputsTotal: number, fee: number): void {
  if (satoshis < outputsTotal + fee) {
    throw new Error(`输入 ${satoshis} sats 不足以支付输出 ${outputsTotal} + 手续费 ${fee}`)
  }
}

/** TX_lock: A_trust → A_ben, nLockTime=T, nSequence=rev（< FINAL_SEQUENCE）。 */
export async function buildTimelockTx (args: LockArgs): Promise<Transaction> {
  if (args.sequence >= FINAL_SEQUENCE) throw new Error('nSequence 必须 < 0xFFFFFFFF 才能激活 nLockTime')
  if (args.lockTime < 500_000_000) throw new Error('nLockTime 必须使用 Unix 秒（>= 500,000,000）')
  const fee = args.fee ?? DEFAULT_FEE_SATS
  const { sourceTXID, sourceTransaction } = sourceOf(args.sourceTxHex)

  const tx = new Transaction()
  tx.lockTime = args.lockTime
  tx.addInput({
    sourceTXID,
    sourceTransaction,
    sourceOutputIndex: args.sourceVout,
    unlockingScriptTemplate: new P2PKH().unlock(args.holdingKey),
    sequence: args.sequence
  })
  tx.addOutput({
    lockingScript: new P2PKH().lock(args.beneficiaryAddress),
    satoshis: args.satoshis - fee
  })
  checkValue(args.satoshis, args.satoshis - fee, fee)
  await tx.sign()
  return tx
}

/** TX_cancel: 立即花掉 A_trust 的 UTXO，使已签 TX_lock 永久作废。 */
export async function buildCancelTx (args: CancelArgs): Promise<Transaction> {
  const fee = args.fee ?? DEFAULT_FEE_SATS
  const { sourceTXID, sourceTransaction } = sourceOf(args.sourceTxHex)

  const tx = new Transaction()
  // lockTime = 0, sequence 保持默认 0xFFFFFFFF → 立即 final。
  tx.addInput({
    sourceTXID,
    sourceTransaction,
    sourceOutputIndex: args.sourceVout,
    unlockingScriptTemplate: new P2PKH().unlock(args.holdingKey)
  })
  tx.addOutput({
    lockingScript: new P2PKH().lock(args.returnAddress),
    satoshis: args.satoshis - fee
  })
  checkValue(args.satoshis, args.satoshis - fee, fee)
  await tx.sign()
  return tx
}

/** TX_spend: 从 A_ben 签名转出；2-of-2 时 outputs 按预设比例双输出分账。 */
export async function buildSpendTx (args: SpendTxArgs): Promise<Transaction> {
  const fee = args.fee ?? DEFAULT_FEE_SATS
  const { sourceTXID, sourceTransaction } = sourceOf(args.sourceTxHex)

  const tx = new Transaction()
  tx.addInput({
    sourceTXID,
    sourceTransaction,
    sourceOutputIndex: args.sourceVout,
    unlockingScriptTemplate: new P2PKH().unlock(args.beneficiaryKey)
  })
  const total = args.outputs.reduce((sum, o) => sum + o.satoshis, 0)
  for (const out of args.outputs) {
    tx.addOutput({ lockingScript: new P2PKH().lock(out.address), satoshis: out.satoshis })
  }
  checkValue(args.satoshis, total, fee)
  await tx.sign()
  return tx
}

/** 解析已签交易，供离线验真展示 lockTime / sequence / outputs。 */
export function inspectTx (rawTxHex: string): {
  txid: string
  lockTime: number
  sequences: number[]
  outputs: Array<{ satoshis: number, lockingScript: string }>
} {
  const tx = Transaction.fromHex(rawTxHex)
  return {
    txid: tx.id('hex'),
    lockTime: tx.lockTime,
    sequences: tx.inputs.map(i => i.sequence ?? FINAL_SEQUENCE),
    outputs: tx.outputs.map(o => ({ satoshis: o.satoshis ?? 0, lockingScript: o.lockingScript.toHex() }))
  }
}
