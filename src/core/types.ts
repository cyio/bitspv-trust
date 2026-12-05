/**
 * Trust Core 的公共类型。线上 SPA 与单文件离线恢复器共用这一份定义。
 *
 * 安全边界：capsule 里可以有已签名的 rawTxHex（公开可广播），但私钥/分片必须
 * 经 `seal:share` 加密后才落盘。worker/R2 永远看不到解密后的 keyMaterial。
 */

export type SchemeKind = '1-of-1' | '2-of-2' | '2-of-3'

export interface Scheme {
  kind: SchemeKind
  /** 当前文件是第几份（1-based）。1-of-1 恒为 1。 */
  shareIndex: number
  /** 需要几份才能合流（1 / 2 / 2）。 */
  threshold: number
  /** 总共发出几份（1 / 2 / 3）。 */
  totalShares: number
}

export interface TimelockTxInfo {
  sourceTxid: string
  sourceVout: number
  /** 已签名的 nLockTime 交易；到期后谁都可以广播。 */
  rawTxHex: string
  txid: string
  /** v1 可选：签名时挂了 sourceTransaction 才能生成 BRC-30 扩展格式原文，优先给 ARC 广播。
   *  老文件没有此字段仍合法，验真不依赖它；缺失时回落到 rawTxHex 的 WhatsOnChain 广播。 */
  efHex?: string
}

export interface Slot {
  slotId: string
  label: string
  /** 阶一：设立人可撤回的驻留地址（标准 P2PKH）。 */
  holdingAddress: string
  /** 阶二：到期落袋、由受益人共管的地址（标准 P2PKH）。 */
  beneficiaryAddress: string
  satoshis: number
  /** nLockTime：Unix 秒（>= 500,000,000）。 */
  lockTime: number
  /** nSequence：当前修订号，必须 < 0xFFFFFFFF 才激活 lockTime。 */
  sequence: number
  timelockTx: TimelockTxInfo
  beneficiaryPubKey: string
  sharePubKeys: string[]
}

export interface EncryptedShare {
  /** WebCrypto 可用 PBKDF2-SHA256；argon2id 在离线页不可用，MVP 不用。 */
  kdf: 'pbkdf2-sha256'
  iterations: number
  salt: string
  iv: string
  ciphertext: string
}

export interface Capsule {
  format: 'bitspv-trust-capsule/v1'
  trustId: string
  title: string
  createdAt: number
  scheme: Scheme
  slots: Slot[]
  /** 1-of-1 为完整 WIF；k>=2 为 SDK 的 backup share 字符串。始终加密存放。 */
  keyMaterial: {
    encryptedShare: EncryptedShare
  }
  message?: string
  /** v1 文件必填：`sha256:<hex>`，定义见 src/core/digest.ts；verifyCapsule 拒绝缺失。 */
  digest: string
}

export interface CapsuleCheck {
  ok: boolean
  errors: string[]
}

export const isFinalSequence = (sequence: number): boolean => sequence === 0xffffffff

export const schemeOf = (kind: SchemeKind): Omit<Scheme, 'shareIndex'> => ({
  kind,
  threshold: kind === '1-of-1' ? 1 : 2,
  totalShares: kind === '1-of-1' ? 1 : kind === '2-of-2' ? 2 : 3
})
