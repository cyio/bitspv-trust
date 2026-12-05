/**
 * 设立人管理文件的 golden vectors（src/core/manager.ts）。
 *
 * 锁定四件事：
 *  1. build → serialize → parse → unseal 往返还原 VMK；
 *  2. 错误口令 / 被篡改的密文 → null（失败关闭，且不区分原因）；
 *  3. 序列化产物中找不到 VMK 的任何明文痕迹（零知识）；
 *  4. parse 对缺字段 / 坏格式 / 缺源交易严格失败。
 */

import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { withDigest } from '../src/core/digest.ts'
import { sealShare } from '../src/core/keys.ts'
import {
  buildManagerFile, parseManagerFile, serializeManagerFile, unsealManagerVmk, MANAGER_FORMAT
} from '../src/core/manager.ts'
import type { EncryptedShare, Slot } from '../src/core/types.ts'

const PASS = 'correct horse battery staple'

function fakeSlot (): Slot {
  return {
    slotId: 'slot-trust_test',
    label: '主安排',
    holdingAddress: 'moccvy3DjPnGTmdF1Yg56RNBfSw2bsxrzA',
    beneficiaryAddress: 'n2eMqTT929pb1RDNuqEnxdaLau1rxy3noi',
    satoshis: 500_000,
    lockTime: 1_900_000_000,
    sequence: 1,
    timelockTx: {
      sourceTxid: 'a'.repeat(64),
      sourceVout: 0,
      rawTxHex: '0100000001' + 'b'.repeat(180),
      txid: 'c'.repeat(64)
    },
    beneficiaryPubKey: '02' + 'd'.repeat(62),
    sharePubKeys: []
  }
}

function fakeInput () {
  const slot = fakeSlot()
  return {
    vmk: new Uint8Array(randomBytes(32)),
    managerPassphrase: PASS,
    trustId: 'trust_test',
    title: '测试安排',
    createdAt: 1_760_000_000,
    scheme: { kind: '2-of-3' as const, threshold: 2, totalShares: 3 },
    slots: [slot],
    sourceTxs: { [slot.slotId]: '0100000001' + 'e'.repeat(180) },
    encryptedShares: [{ kdf: 'pbkdf2-sha256' as const, iterations: 1000, salt: 'aa', iv: 'bb', ciphertext: 'cc' }]
  }
}

describe('管理文件往返', () => {
  it('build → serialize → parse → unseal 还原 VMK；源交易随文件走', async () => {
    const input = fakeInput()
    const file = await buildManagerFile(input)
    const text = serializeManagerFile(file)
    const parsed = await parseManagerFile(text)

    expect(parsed.format).toBe(MANAGER_FORMAT)
    expect(parsed.slots[0]!.slotId).toBe(input.slots[0]!.slotId)
    expect(parsed.sourceTxs[input.slots[0]!.slotId]).toBe(input.sourceTxs[input.slots[0]!.slotId])

    const vmk = await unsealManagerVmk(parsed, PASS)
    expect(vmk).not.toBeNull()
    expect(Array.from(vmk!)).toEqual(Array.from(input.vmk))
  })

  it('序列化产物里找不到 VMK 明文（零知识）', async () => {
    const input = fakeInput()
    const text = serializeManagerFile(await buildManagerFile(input))
    const hex = Array.from(input.vmk, b => b.toString(16).padStart(2, '0')).join('')
    expect(text).not.toContain(hex)
    expect(text).not.toContain(hex.slice(0, 16))
  })

  it('v1 · encryptedShares 随文件往返，逐字节保留', async () => {
    const encryptedShares: EncryptedShare[] = await Promise.all([
      sealShare('share-1', PASS),
      sealShare('share-2', PASS),
      sealShare('share-3', PASS)
    ])
    const input = { ...fakeInput(), encryptedShares }
    const file = await buildManagerFile(input)
    const parsed = await parseManagerFile(serializeManagerFile(file))
    expect(parsed.encryptedShares).toHaveLength(3)
    expect(parsed.encryptedShares).toEqual(encryptedShares)
    // 零知识：分片密文里不应出现明文
    for (const sealed of parsed.encryptedShares!) expect(sealed.ciphertext).not.toContain('share-')
  })

  it('缺少 encryptedShares 的管理文件被拒绝', async () => {
    const file = await buildManagerFile(fakeInput())
    const { encryptedShares: _unused, ...without } = file
    const tampered = await withDigest(without)
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow(/encryptedShares/)
  })
})

describe('解封失败关闭', () => {
  it('错误口令 → null', async () => {
    const file = await buildManagerFile(fakeInput())
    expect(await unsealManagerVmk(file, 'wrong passphrase entirely')).toBeNull()
  })

  it('密文被篡改 → null', async () => {
    const file = await buildManagerFile(fakeInput())
    const flipped = file.managerSeal.ciphertext[0] === 'A' ? 'B' : 'A'
    const tampered = {
      ...file,
      managerSeal: { ...file.managerSeal, ciphertext: flipped + file.managerSeal.ciphertext.slice(1) }
    }
    expect(await unsealManagerVmk(tampered, PASS)).toBeNull()
  })
})

describe('parseManagerFile 严格校验', () => {
  it('格式标识不匹配 → 抛错', async () => {
    const file = await buildManagerFile(fakeInput())
    const tampered = await withDigest({ ...file, format: 'bitspv-trust-manager/v0' as const })
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow()
  })

  it('缺少槽位对应的源交易原文 → 抛错', async () => {
    const file = await buildManagerFile(fakeInput())
    const tampered = await withDigest({ ...file, sourceTxs: {} })
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow('入金交易原文')
  })

  it('slots 为空 → 抛错', async () => {
    const file = await buildManagerFile(fakeInput())
    const tampered = await withDigest({ ...file, slots: [] })
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow()
  })

  it('坏 JSON → 抛错', async () => {
    await expect(parseManagerFile('not json')).rejects.toThrow()
  })
})

/* ------------------------------------------- v1 · digest 防损坏 + 单期 ---- */

describe('v1 · 管理文件 digest 防损坏', () => {
  it('正常往返：build 自动写入 digest，parse 通过', async () => {
    const file = await buildManagerFile(fakeInput())
    expect(file.digest).toMatch(/^sha256:[0-9a-f]{64}$/)
    const parsed = await parseManagerFile(serializeManagerFile(file))
    expect(parsed.digest).toBe(file.digest)
  })

  it('改 managerSeal 的 ciphertext 一个字节 → 拒绝', async () => {
    const file = await buildManagerFile(fakeInput())
    const ct = file.managerSeal.ciphertext
    const tampered = {
      ...file,
      managerSeal: { ...file.managerSeal, ciphertext: (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1) }
    }
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow(/digest.*文件已损坏|文件已损坏/)
  })

  it('改 slot 金额 → 拒绝', async () => {
    const file = await buildManagerFile(fakeInput())
    const tampered = { ...file, slots: [{ ...file.slots[0]!, satoshis: 500_001 }] }
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow(/digest|文件已损坏/)
  })

  it('缺 digest → 拒绝（v1 必填）', async () => {
    const file = await buildManagerFile(fakeInput())
    const { digest: _unused, ...without } = file
    await expect(parseManagerFile(JSON.stringify(without))).rejects.toThrow(/digest.*文件已损坏|文件已损坏/)
  })

  it('slots.length=2 → 拒绝（v1 单期）', async () => {
    const file = await buildManagerFile(fakeInput())
    const first = file.slots[0]!
    const tampered = await withDigest({ ...file, slots: [first, { ...first, slotId: 'slot-2' }] })
    await expect(parseManagerFile(JSON.stringify(tampered))).rejects.toThrow(/单期/)
  })
})
