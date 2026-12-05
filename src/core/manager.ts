/**
 * 设立人管理文件（manager file）——文件即产品的另一半。
 *
 * 受益人的主权副本一直是 capsule（自包含，平台消失仍可验真/拼合/领取）；
 * 设立人的主权副本必须自包含：VMK 的封条只放在本文件里（口令封装），
 * 平台消失后仍可凭它离线打开保管地址。本文件补上它：
 *
 *   - managerSeal = PBKDF2 口令封装的 hex(VMK)——离线解封即可派生 holding key，
 *     从此撤回/改期不依赖任何服务器；
 *   - slots + sourceTxs = 重建撤回交易所需的全部公开数据（源交易原文随文件走，
 *     buildCancelTx 无需网络）。
 *
 * 口令规则：管理文件口令只属于设立人，必须不同于发给受益人的凭证口令
 * （受益人手里有凭证文件，若两口令相同且管理文件外泄，可提前撤回）。
 * Worker 永远看不到本文件——它只在客户端生成、下载、使用。
 */

import { digestErrorOf, withDigest } from './digest.ts'
import { sealShare, unsealShare } from './keys.ts'
import type { EncryptedShare, Scheme, SchemeKind, Slot } from './types.ts'

export const MANAGER_FORMAT = 'bitspv-trust-manager/v1'

export interface ManagerScheme {
  kind: SchemeKind
  threshold: number
  totalShares: number
}

export interface ManagerFile {
  format: typeof MANAGER_FORMAT
  trustId: string
  title: string
  createdAt: number
  scheme: ManagerScheme
  /** 与 capsule 相同的槽位数据（含已签名 TX_lock，可离线验真）。 */
  slots: Slot[]
  /** 口令封装的 hex(VMK)。 */
  managerSeal: EncryptedShare
  /** slotId → 当前入金交易的原文 hex。撤回交易的输入脚本由此本地重建。 */
  sourceTxs: Record<string, string>
  /** 创建时各份凭证的 encryptedShare 副本，供离线改期后重出凭证。
   *  与对应 capsule 的 keyMaterial.encryptedShare 逐字节相同。 */
  encryptedShares: EncryptedShare[]
  /** v1 必填：`sha256:<hex>`，定义见 src/core/digest.ts；parseManagerFile 拒绝缺失。 */
  digest: string
}

export interface BuildManagerInput {
  vmk: Uint8Array
  managerPassphrase: string
  trustId: string
  title: string
  createdAt: number
  scheme: Omit<Scheme, 'shareIndex'>
  slots: Slot[]
  sourceTxs: Record<string, string>
  /** 与 slots 对应的 sealed 分片副本，离线改期重出凭证必需。 */
  encryptedShares: EncryptedShare[]
}

/* --------------------------------------------------------------- bytes ---- */

function toHex (bytes: Uint8Array): string {
  return Array.from(bytes).map(byte => byte.toString(16).padStart(2, '0')).join('')
}

function fromHex (hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2 !== 0) return null
  const bytes = new Uint8Array(hex.length / 2)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

/* ---------------------------------------------------------------- seal ---- */

export async function buildManagerFile (input: BuildManagerInput): Promise<ManagerFile> {
  const managerSeal = await sealShare(toHex(input.vmk), input.managerPassphrase)
  const file: Omit<ManagerFile, 'digest'> = {
    format: MANAGER_FORMAT,
    trustId: input.trustId,
    title: input.title,
    createdAt: input.createdAt,
    scheme: {
      kind: input.scheme.kind,
      threshold: input.scheme.threshold,
      totalShares: input.scheme.totalShares
    },
    slots: input.slots,
    managerSeal,
    sourceTxs: { ...input.sourceTxs },
    encryptedShares: [...input.encryptedShares]
  }
  return withDigest(file)
}

export function serializeManagerFile (file: ManagerFile): string {
  return JSON.stringify(file)
}

/* -------------------------------------------------------------- verify ---- */

function fail (reason: string): never {
  throw new Error(`管理文件无效：${reason}`)
}

function checkEncryptedShare (sealed: unknown, where: string): asserts sealed is EncryptedShare {
  const s = sealed as Record<string, unknown>
  if (typeof s !== 'object' || s == null) fail(`${where} 不是对象`)
  if (s.kdf !== 'pbkdf2-sha256') fail(`${where}.kdf 不受支持`)
  if (!Number.isSafeInteger(s.iterations) || (s.iterations as number) < 1 || (s.iterations as number) > 8_000_000) {
    fail(`${where}.iterations 超出范围`)
  }
  for (const key of ['salt', 'iv', 'ciphertext']) {
    if (typeof s[key] !== 'string' || (s[key] as string) === '') fail(`${where}.${key} 缺失`)
  }
}

function checkSlot (slot: unknown): asserts slot is Slot {
  const s = slot as Record<string, unknown>
  if (typeof s !== 'object' || s == null) fail('槽位不是对象')
  for (const key of ['slotId', 'holdingAddress', 'beneficiaryAddress', 'beneficiaryPubKey']) {
    if (typeof s[key] !== 'string' || (s[key] as string) === '') fail(`槽位缺少 ${key}`)
  }
  if (!Number.isFinite(s.satoshis) || (s.satoshis as number) <= 0) fail('槽位 satoshis 无效')
  if (!Number.isFinite(s.lockTime) || (s.lockTime as number) < 500_000_000) fail('槽位 lockTime 无效')
  if (!Number.isFinite(s.sequence)) fail('槽位 sequence 无效')
  if (!Array.isArray(s.sharePubKeys)) fail('槽位 sharePubKeys 无效')
  const tx = s.timelockTx as Record<string, unknown>
  if (typeof tx !== 'object' || tx == null) fail('槽位缺少 timelockTx')
  if (typeof tx.rawTxHex !== 'string' || !/^[0-9a-fA-F]+$/.test(tx.rawTxHex as string)) fail('timelockTx.rawTxHex 无效')
  if (typeof tx.sourceTxid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(tx.sourceTxid as string)) fail('timelockTx.sourceTxid 无效')
  if (!Number.isInteger(tx.sourceVout) || (tx.sourceVout as number) < 0) fail('timelockTx.sourceVout 无效')
}

/** 解析管理文件：先验 digest（损坏即短路），再做结构与字段校验。调用方必须 await。 */
export async function parseManagerFile (text: string): Promise<ManagerFile> {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    fail('不是合法 JSON')
  }
  const file = raw as Record<string, unknown>
  if (typeof file !== 'object' || file == null) fail('不是对象')
  const digestError = await digestErrorOf(file)
  if (digestError != null) fail(digestError)
  if (file.format !== MANAGER_FORMAT) fail('格式标识不匹配')
  if (typeof file.trustId !== 'string' || file.trustId === '') fail('缺少 trustId')
  if (typeof file.title !== 'string') fail('缺少 title')
  if (!Number.isFinite(file.createdAt)) fail('createdAt 无效')
  const scheme = file.scheme as Record<string, unknown>
  if (typeof scheme !== 'object' || scheme == null) fail('缺少 scheme')
  if (scheme.kind !== '1-of-1' && scheme.kind !== '2-of-2' && scheme.kind !== '2-of-3') fail('scheme.kind 无效')
  if (!Number.isInteger(scheme.threshold) || !Number.isInteger(scheme.totalShares)) fail('scheme 份数无效')
  if (!Array.isArray(file.slots) || file.slots.length === 0) fail('缺少槽位')
  if (file.slots.length > 1) fail('v1 只支持单期：slots 长度不能超过 1')
  for (const slot of file.slots) checkSlot(slot)
  checkEncryptedShare(file.managerSeal, 'managerSeal')
  const sourceTxs = file.sourceTxs as Record<string, unknown>
  if (typeof sourceTxs !== 'object' || sourceTxs == null) fail('缺少 sourceTxs')
  for (const slot of file.slots as Slot[]) {
    const hex = sourceTxs[slot.slotId]
    if (typeof hex !== 'string' || !/^[0-9a-fA-F]+$/.test(hex) || hex.length < 40) {
      fail(`缺少槽位 ${slot.slotId} 的入金交易原文`)
    }
  }
  if (!Array.isArray(file.encryptedShares) || file.encryptedShares.length === 0) fail('encryptedShares 缺失或为空')
  for (const share of file.encryptedShares) checkEncryptedShare(share, 'encryptedShares[]')
  return file as unknown as ManagerFile
}

/**
 * 解出 VMK。口令错误、密文被篡改或文件损坏都返回 null——错误信息不区分，
 * 避免给攻击者提供口令爆破的旁路信号。
 */
export async function unsealManagerVmk (file: ManagerFile, passphrase: string): Promise<Uint8Array | null> {
  let hex: string
  try {
    hex = await unsealShare(file.managerSeal, passphrase)
  } catch {
    return null
  }
  const vmk = fromHex(hex)
  if (vmk == null || vmk.length !== 32) return null
  return vmk
}
