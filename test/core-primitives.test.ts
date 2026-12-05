/**
 * Golden vectors：锁死 nLockTime/nSequence 与分片语义。
 * 对应 docs/trust-design.md §13 测试 1 / 2a / 2b / 4。
 */

import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'
import { describe, expect, it } from 'vitest'
import { parseCapsule, serializeCapsule, verifyCapsule, withCapsuleDigest } from '../src/core/capsule.ts'
import { combineShares, splitBeneficiaryKey, sealShare, unsealShare } from '../src/core/keys.ts'
import type { Capsule } from '../src/core/types.ts'
import {
  buildCancelTx,
  buildSpendTx,
  buildTimelockTx,
  FINAL_SEQUENCE,
  inspectTx
} from '../src/core/transactions.ts'

const LOCK_TIME = 1_914_451_200 // 2030-09-01 00:00:00 UTC
const REVISION = 3

function makeSource (key: PrivateKey, sats = 100_000): string {
  const tx = new Transaction()
  tx.addOutput({ lockingScript: new P2PKH().lock(key.toAddress()), satoshis: sats })
  return tx.toHex()
}

describe('nLockTime + nSequence 原语', () => {
  it('TX_lock 写入 lockTime 与非 final sequence，离线可解析', async () => {
    const holdingKey = PrivateKey.fromRandom()
    const beneficiary = PrivateKey.fromRandom()
    const raw = makeSource(holdingKey)
    const tx = await buildTimelockTx({
      holdingKey,
      sourceTxHex: raw,
      sourceVout: 0,
      satoshis: 100_000,
      beneficiaryAddress: beneficiary.toAddress(),
      lockTime: LOCK_TIME,
      sequence: REVISION
    })
    expect(tx.lockTime).toBe(LOCK_TIME)
    expect(tx.inputs[0]!.sequence).toBe(REVISION)

    const parsed = inspectTx(tx.toHex())
    expect(parsed.lockTime).toBe(LOCK_TIME)
    expect(parsed.sequences.every(s => s === REVISION)).toBe(true)
    expect(parsed.outputs[0]!.satoshis).toBe(100_000 - 500)
    expect(parsed.outputs[0]!.lockingScript).toBe(new P2PKH().lock(beneficiary.toAddress()).toHex())
  })

  it('TX_cancel 是立即 final（lockTime=0, sequence=0xFFFFFFFF）', async () => {
    const holdingKey = PrivateKey.fromRandom()
    const tx = await buildCancelTx({
      holdingKey,
      sourceTxHex: makeSource(holdingKey),
      sourceVout: 0,
      satoshis: 100_000,
      returnAddress: holdingKey.toAddress()
    })
    expect(tx.lockTime).toBe(0)
    expect(tx.inputs[0]!.sequence).toBe(FINAL_SEQUENCE)
    const parsed = inspectTx(tx.toHex())
    expect(parsed.lockTime).toBe(0)
    expect(parsed.sequences[0]).toBe(FINAL_SEQUENCE)
  })

  it('sequence=0xFFFFFFFF 时拒绝构造 TX_lock（否则 lockTime 失效）', async () => {
    const holdingKey = PrivateKey.fromRandom()
    await expect(buildTimelockTx({
      holdingKey,
      sourceTxHex: makeSource(holdingKey),
      sourceVout: 0,
      satoshis: 100_000,
      beneficiaryAddress: PrivateKey.fromRandom().toAddress(),
      lockTime: LOCK_TIME,
      sequence: FINAL_SEQUENCE
    })).rejects.toThrow(/0xFFFFFFFF/)
  })

  it('TX_spend 按预设比例双输出分账', async () => {
    const benKey = PrivateKey.fromRandom()
    const a = PrivateKey.fromRandom().toAddress()
    const b = PrivateKey.fromRandom().toAddress()
    const tx = await buildSpendTx({
      beneficiaryKey: benKey,
      sourceTxHex: makeSource(benKey),
      sourceVout: 0,
      satoshis: 100_000,
      outputs: [{ address: a, satoshis: 49_750 }, { address: b, satoshis: 49_750 }]
    })
    const parsed = inspectTx(tx.toHex())
    expect(parsed.outputs.map(o => o.satoshis)).toEqual([49_750, 49_750])
  })
})

describe('密钥分片', () => {
  it('2a · Shamir 2-of-2 往返；少一份失败；混入不同信托的分片被拒', () => {
    const a = splitBeneficiaryKey('2-of-2')
    expect(a.shares).toHaveLength(2)
    expect(combineShares('2-of-2', a.shares).toHex()).toBe(a.privateKey.toHex())
    expect(() => combineShares('2-of-2', [a.shares[0]!])).toThrow()

    const b = splitBeneficiaryKey('2-of-2')
    expect(() => combineShares('2-of-2', [a.shares[0]!, b.shares[1]!])).toThrow(/integrity|share|differ|mismatch/i)
  })

  it('2a · Shamir 2-of-3 任意两份可还原', () => {
    const s = splitBeneficiaryKey('2-of-3')
    expect(s.shares).toHaveLength(3)
    for (const pair of [[0, 1], [0, 2], [1, 2]]) {
      const restored = combineShares('2-of-3', [s.shares[pair[0]!]!, s.shares[pair[1]!]!])
      expect(restored.toHex()).toBe(s.privateKey.toHex())
    }
  })

  it('2b · 1-of-1 直持完整私钥；SDK Shamir 拒绝 (1,1)', () => {
    const s = splitBeneficiaryKey('1-of-1')
    expect(s.shares).toHaveLength(1)
    expect(combineShares('1-of-1', s.shares).toWif()).toBe(s.privateKey.toWif())
    expect(() => s.privateKey.toBackupShares(1, 1)).toThrow(/threshold must be at least 2/)
  })
})

describe('share 加密封装', () => {
  it('seal / unseal 往返，错误口令失败', async () => {
    const share = splitBeneficiaryKey('2-of-2').shares[0]!
    const sealed = await sealShare(share, 'correct horse battery staple')
    expect(sealed.ciphertext).not.toContain(share)
    // OWASP PBKDF2-SHA256 下限：凭证是十年尺度的离线悬赏，迭代数不许低于 600k。
    expect(sealed.iterations).toBeGreaterThanOrEqual(600_000)
    expect(await unsealShare(sealed, 'correct horse battery staple')).toBe(share)
    await expect(unsealShare(sealed, 'wrong')).rejects.toThrow()
  })
})

/* ------------------------------------- v1 · verifyCapsule 一致性加固 ------ */

const SEND_SATS = 100_000

interface CapsuleOverrides {
  /** 文件里声明的受益地址（默认取自 beneficiary key）。 */
  beneficiaryAddress?: string
  /** 文件里声明的金额（默认 SEND_SATS）。 */
  satoshis?: number
  /** rawTx 实际支付到的地址（默认与声明一致；篡改用例用它制造脚本不一致）。 */
  rawBeneficiaryAddress?: string
  /** rawTx 实际锁定的 satoshis（默认与声明一致）。 */
  rawSatoshis?: number
}

async function makeCapsule (overrides: CapsuleOverrides = {}): Promise<Capsule> {
  const holdingKey = PrivateKey.fromRandom()
  const beneficiary = PrivateKey.fromRandom()
  const originalAddress = beneficiary.toAddress('testnet')
  const beneficiaryAddress = overrides.beneficiaryAddress ?? originalAddress
  const satoshis = overrides.satoshis ?? SEND_SATS
  const tx = await buildTimelockTx({
    holdingKey,
    sourceTxHex: makeSource(holdingKey),
    sourceVout: 0,
    satoshis: overrides.rawSatoshis ?? satoshis,
    beneficiaryAddress: overrides.rawBeneficiaryAddress ?? originalAddress,
    lockTime: LOCK_TIME,
    sequence: REVISION
  })
  return withCapsuleDigest({
    format: 'bitspv-trust-capsule/v1',
    trustId: 'trust_test',
    title: '测试安排',
    createdAt: 1_760_000_000,
    scheme: { kind: '1-of-1', shareIndex: 1, threshold: 1, totalShares: 1 },
    slots: [{
      slotId: 'slot-test',
      label: '主安排',
      holdingAddress: holdingKey.toAddress('testnet'),
      beneficiaryAddress,
      satoshis,
      lockTime: LOCK_TIME,
      sequence: REVISION,
      timelockTx: {
        sourceTxid: 'a'.repeat(64),
        sourceVout: 0,
        rawTxHex: tx.toHex(),
        txid: tx.id('hex')
      },
      beneficiaryPubKey: beneficiary.toPublicKey().toString(),
      sharePubKeys: []
    }],
    keyMaterial: { encryptedShare: await sealShare('wif-or-share', 'pass') }
  })
}

describe('v1 · verifyCapsule 输出/地址一致性加固', () => {
  it('合法 capsule 验真通过', async () => {
    const check = await verifyCapsule(await makeCapsule())
    expect(check.errors).toEqual([])
    expect(check.ok).toBe(true)
  })

  it('输出脚本被篡改 → 验真失败', async () => {
    // 声明的 beneficiaryAddress 不变，但 rawTx 实际付给另一地址。
    const attacker = PrivateKey.fromRandom().toAddress('testnet')
    const check = await verifyCapsule(await makeCapsule({ rawBeneficiaryAddress: attacker }))
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('输出脚本'))).toBe(true)
  })

  it('beneficiaryAddress 被篡改 → 验真失败（脚本与公钥双重不一致）', async () => {
    // rawTx 仍付给原受益人，但文件里声明的地址被换掉。
    const check = await verifyCapsule(await makeCapsule({
      beneficiaryAddress: PrivateKey.fromRandom().toAddress('testnet')
    }))
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('输出脚本'))).toBe(true)
    expect(check.errors.some(e => e.includes('beneficiaryPubKey'))).toBe(true)
  })

  it('输出金额被篡改 → 验真失败', async () => {
    // 声明 SEND_SATS，rawTx 实际少锁 5000 sats（超出 0..1000 容差）。
    const check = await verifyCapsule(await makeCapsule({ rawSatoshis: SEND_SATS - 5_000 }))
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('输出金额'))).toBe(true)
  })
})

/* ------------------------------------- v1 · digest 防损坏 + 单期 --------- */

describe('v1 · capsule digest 防损坏', () => {
  it('正常往返（serialize → parse → verify）通过', async () => {
    const capsule = await makeCapsule()
    expect(capsule.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    const parsed = parseCapsule(serializeCapsule(capsule))
    const check = await verifyCapsule(parsed)
    expect(check.ok).toBe(true)
    expect(check.errors).toEqual([])
  })

  it('改 ciphertext 一个字节 → 验真失败并短路', async () => {
    const capsule = await makeCapsule()
    const flipped = capsule.keyMaterial.encryptedShare.ciphertext
    const tampered = {
      ...capsule,
      keyMaterial: { encryptedShare: { ...capsule.keyMaterial.encryptedShare, ciphertext: (flipped[0] === 'A' ? 'B' : 'A') + flipped.slice(1) } }
    }
    const check = await verifyCapsule(tampered)
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('digest'))).toBe(true)
    expect(check.errors.some(e => e.includes('文件已损坏'))).toBe(true)
  })

  it('改 slot 金额 → 验真失败并短路', async () => {
    const capsule = await makeCapsule()
    const tampered = { ...capsule, slots: [{ ...capsule.slots[0]!, satoshis: SEND_SATS + 1 }] }
    const check = await verifyCapsule(tampered)
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('digest'))).toBe(true)
    expect(check.errors.some(e => e.includes('文件已损坏'))).toBe(true)
  })

  it('缺 digest → 拒绝（v1 必填）', async () => {
    const { digest: _unused, ...without } = await makeCapsule()
    const check = await verifyCapsule(without)
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('digest') && e.includes('文件已损坏'))).toBe(true)
  })

  it('slots.length=2 → 拒绝（v1 单期）', async () => {
    const capsule = await makeCapsule()
    const first = capsule.slots[0]!
    const multi = await withCapsuleDigest({ ...capsule, slots: [first, { ...first, slotId: 'slot-2' }] })
    const check = await verifyCapsule(multi)
    expect(check.ok).toBe(false)
    expect(check.errors.some(e => e.includes('单期'))).toBe(true)
  })
})
