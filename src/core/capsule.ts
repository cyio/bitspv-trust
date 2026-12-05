/**
 * 信托凭证的验真、合流与序列化。
 *
 * 验真完全离线：只比对 capsule 元数据与已签 rawTxHex 的字段，不需要链上查询。
 * 合流需要 k 份凭证 + 各自口令，解密后在内存里还原受益人私钥。
 */

import { P2PKH, PublicKey, type PrivateKey } from '@bsv/sdk'
import { digestErrorOf, withDigest } from './digest.ts'
import { combineShares, unsealShare } from './keys.ts'
import { networkOfAddress } from './network.ts'
import { FINAL_SEQUENCE, inspectTx } from './transactions.ts'
import type { Capsule, CapsuleCheck, SchemeKind } from './types.ts'

export const CAPSULE_FORMAT = 'bitspv-trust-capsule/v1' as const

/**
 * 文件「输入」形状：构造/验真阶段 digest 尚未写入，返回值才是带 digest 的 Capsule。
 * Capsule.digest 已是 v1 必填，这里仅放宽入参类型，不改动任何逻辑。
 */
type CapsuleInput = Omit<Capsule, 'digest'>

/** 写入 v1 必填的 digest 字段；落盘凭证一律经此函数构造。 */
export function withCapsuleDigest (capsule: CapsuleInput): Promise<Capsule> {
  return withDigest(capsule)
}

export function parseCapsule (json: string): Capsule {
  const value: unknown = JSON.parse(json)
  if (typeof value !== 'object' || value == null) throw new Error('凭证不是对象')
  const c = value as Capsule
  if (c.format !== CAPSULE_FORMAT) throw new Error(`凭证格式不支持: ${String(c.format)}`)
  return c
}

export function serializeCapsule (capsule: Capsule): string {
  return JSON.stringify(capsule, null, 2)
}

/**
 * 离线验真入口：先验 digest，不一致/缺失即「文件已损坏」并短路其余检查。
 * digest 用 core 统一实现；调用方打开文件时必须 await。
 */
export async function verifyCapsule (capsule: CapsuleInput): Promise<CapsuleCheck> {
  const digestError = await digestErrorOf(capsule)
  if (digestError != null) return { ok: false, errors: [digestError] }
  return verifyCapsuleShape(capsule)
}

/** 同步结构检查（不重算 digest）；verifyCapsuleSet 复用于已验对象集合。 */
export function verifyCapsuleShape (capsule: CapsuleInput): CapsuleCheck {
  const errors: string[] = []

  if (capsule.format !== CAPSULE_FORMAT) errors.push('format 不匹配')
  if (typeof capsule.trustId !== 'string' || capsule.trustId.length === 0) errors.push('trustId 缺失')
  if (!Array.isArray(capsule.slots) || capsule.slots.length === 0) {
    errors.push('至少需要一个分期')
  } else if (capsule.slots.length > 1) {
    errors.push(`v1 只支持单期：slots 长度不能超过 1（当前 ${capsule.slots.length}）`)
  }

  const scheme = capsule.scheme
  if (scheme.kind === '1-of-1' && (scheme.threshold !== 1 || scheme.totalShares !== 1)) {
    errors.push('1-of-1 的 threshold/totalShares 必须都是 1')
  }
  if (scheme.kind !== '1-of-1' && (scheme.threshold < 2 || scheme.totalShares < scheme.threshold)) {
    errors.push(`${scheme.kind}: threshold/totalShares 不合法（SDK Shamir 要求 >= 2）`)
  }
  if (scheme.shareIndex < 1 || scheme.shareIndex > scheme.totalShares) {
    errors.push('shareIndex 超出范围')
  }

  for (const slot of capsule.slots) {
    if (slot.lockTime < 500_000_000) errors.push(`${slot.slotId}: lockTime 必须是 Unix 秒`)
    if (slot.sequence >= FINAL_SEQUENCE || slot.sequence < 1) {
      errors.push(`${slot.slotId}: sequence 必须 < 0xFFFFFFFF 且 >= 1`)
    }

    let info: ReturnType<typeof inspectTx> | null = null
    try {
      info = inspectTx(slot.timelockTx.rawTxHex)
    } catch (err) {
      errors.push(`${slot.slotId}: rawTxHex 解析失败 (${String(err)})`)
    }

    if (info != null) {
      if (info.lockTime !== slot.lockTime) {
        errors.push(`${slot.slotId}: rawTx 的 lockTime (${info.lockTime}) 与声明 (${slot.lockTime}) 不一致`)
      }
      if (!info.sequences.every(s => s === slot.sequence)) {
        errors.push(`${slot.slotId}: rawTx 的 sequence 与声明 (${slot.sequence}) 不一致`)
      }
      if (slot.timelockTx.txid !== info.txid) {
        errors.push(`${slot.slotId}: txid 与 rawTx 不一致`)
      }

      // v1 加固：已签交易的首个输出必须锁定到声明的受益地址，且金额匹配声明
      // （TX_lock 预留了手续费，允许 0..1000 sats 的差额）。
      const output = info.outputs[0]
      if (output == null) {
        errors.push(`${slot.slotId}: rawTx 没有输出`)
      } else {
        try {
          const expectedScript = new P2PKH().lock(slot.beneficiaryAddress).toHex()
          if (output.lockingScript !== expectedScript) {
            errors.push(`${slot.slotId}: 输出脚本与 beneficiaryAddress 不一致`)
          }
        } catch (err) {
          errors.push(`${slot.slotId}: beneficiaryAddress 无法构造 P2PKH (${String(err)})`)
        }
        const fee = slot.satoshis - output.satoshis
        if (fee < 0 || fee > 1000) {
          errors.push(`${slot.slotId}: 输出金额 (${output.satoshis}) 与声明 (${slot.satoshis}) 不一致（预留费须在 0..1000）`)
        }
      }
    }

    // v1 加固：压缩公钥必须能推导出声明的受益地址；网络随保管地址自适应。
    try {
      const network = networkOfAddress(slot.holdingAddress)
      const derived = PublicKey.fromString(slot.beneficiaryPubKey).toAddress(network)
      if (derived !== slot.beneficiaryAddress) {
        errors.push(`${slot.slotId}: beneficiaryPubKey 推导地址 (${derived}) 与 beneficiaryAddress (${slot.beneficiaryAddress}) 不一致`)
      }
    } catch (err) {
      errors.push(`${slot.slotId}: beneficiaryPubKey 无法推导地址 (${String(err)})`)
    }
  }

  return { ok: errors.length === 0, errors }
}

/** 多份凭证互检：必须同 trustId、同档位，且 shareIndex 不重复。 */
export function verifyCapsuleSet (capsules: Capsule[]): CapsuleCheck {
  const errors: string[] = []
  const first = capsules[0]
  if (first == null) return { ok: false, errors: ['没有凭证'] }
  for (const c of capsules) {
    // 每份凭证已在 openFile 里做过 digest 验真；这里只做集合级结构复核。
    const check = verifyCapsuleShape(c)
    errors.push(...check.errors.map(e => `${c.trustId}: ${e}`))
    if (c.trustId !== first.trustId) errors.push(`trustId 不一致: ${c.trustId}`)
    if (c.scheme.kind !== first.scheme.kind) errors.push('共管档位不一致')
  }
  const indices = capsules.map(c => c.scheme.shareIndex)
  if (new Set(indices).size !== indices.length) errors.push('shareIndex 重复（可能是同一份文件被导入两次）')
  if (capsules.length < first.scheme.threshold) {
    errors.push(`需要 ${first.scheme.threshold} 份凭证，当前只有 ${capsules.length} 份`)
  }
  return { ok: errors.length === 0, errors }
}

/**
 * 合流：解密每份凭证的 share，还原受益人私钥。
 * 1-of-1 只需一份；k>=2 需要 threshold 份且 SDK integrity 会校验。
 */
export async function combineCapsules (capsules: Capsule[], passphrases: string[]): Promise<PrivateKey> {
  const setCheck = verifyCapsuleSet(capsules)
  if (!setCheck.ok) throw new Error(`凭证校验失败: ${setCheck.errors.join('; ')}`)
  if (capsules.length !== passphrases.length) throw new Error('每份凭证需要一个口令')

  const kind: SchemeKind = capsules[0]!.scheme.kind
  const shares = await Promise.all(
    capsules.map((c, i) => unsealShare(c.keyMaterial.encryptedShare, passphrases[i]!))
  )
  return combineShares(kind, shares)
}
