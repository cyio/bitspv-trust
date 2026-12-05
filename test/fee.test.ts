/**
 * 二分费率手续费回归测试：
 *  - 即播（撤回 TX_cancel / 领取 TX_spend）默认 = 动态估算 ceil(bytes*rate/1000)；
 *  - 远期（创建 TX_lock / 改期新 TX_lock）默认 = max(500, 动态估算)；
 *  - 省略 fee 时三类交易的产物与现状逐项一致（500 sats，向后兼容）；
 *  - buildReschedule 拆两个费：cancel 与 lock 可不同；
 *  - 尺寸公式、粉尘下限与 validateFeeSats（线上/离线共用）。
 */

import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import { CAPSULE_FORMAT, withCapsuleDigest } from '../src/core/capsule.ts'
import { deriveHoldingKey, sealShare, splitBeneficiaryKey } from '../src/core/keys.ts'
import { buildManagerFile } from '../src/core/manager.ts'
import { buildTimelockTx, inspectTx } from '../src/core/transactions.ts'
import type { Capsule, Slot } from '../src/core/types.ts'
import {
  estimateTxFeeSats, longHorizonFeeSats,
  FALLBACK_RATE_SATS_PER_KB, LONG_HORIZAN_FLOOR_SATS
} from '../src/shared/fee-rate.ts'
import {
  buildClaim, buildReschedule, buildWithdraw,
  DEFAULT_FEE_SATS, P2PKH_DUST_SATS, validateFeeSats
} from '../src/shared/manage.ts'

const MANAGER_PASS = 'manager passphrase'
const CRED_PASS = 'beneficiary passphrase'
const LOCK_TIME = 1_900_000_000
const NEW_LOCK_TIME = 1_950_000_000

function makeSource (address: string, sats: number): string {
  const tx = new Transaction()
  tx.addOutput({ lockingScript: new P2PKH().lock(address), satoshis: sats })
  return tx.toHex()
}

async function fixture (sats = 100_000) {
  const vmk = new Uint8Array(randomBytes(32))
  const slotId = 'slot-fee'
  const holdingKey = await deriveHoldingKey(vmk, slotId)
  const holdingAddress = holdingKey.toAddress('testnet')
  const { privateKey: benKey, shares } = splitBeneficiaryKey('1-of-1')
  const beneficiaryAddress = benKey.toAddress('testnet')
  const source = makeSource(holdingAddress, sats)

  const lock = await buildTimelockTx({
    holdingKey,
    sourceTxHex: source,
    sourceVout: 0,
    satoshis: sats,
    beneficiaryAddress,
    lockTime: LOCK_TIME,
    sequence: 1
  })
  const locked = inspectTx(lock.toHex())
  const available = locked.outputs[0]!.satoshis
  const encryptedShares = await Promise.all(shares.map(share => sealShare(share, CRED_PASS)))

  const slot: Slot = {
    slotId,
    label: '主安排',
    holdingAddress,
    beneficiaryAddress,
    satoshis: sats,
    lockTime: LOCK_TIME,
    sequence: 1,
    timelockTx: {
      sourceTxid: Transaction.fromHex(source).id('hex'),
      sourceVout: 0,
      rawTxHex: lock.toHex(),
      txid: locked.txid
    },
    beneficiaryPubKey: benKey.toPublicKey().toString(),
    sharePubKeys: []
  }
  // fixture 必须是带 digest 的合法 v1 文件（不能手搓无 digest 的对象）。
  const capsule: Capsule = await withCapsuleDigest({
    format: CAPSULE_FORMAT,
    trustId: 'trust_fee',
    title: '手续费测试',
    createdAt: 1_760_000_000,
    scheme: { kind: '1-of-1', threshold: 1, totalShares: 1, shareIndex: 1 },
    slots: [slot],
    keyMaterial: { encryptedShare: encryptedShares[0]! }
  })
  const file = await buildManagerFile({
    vmk,
    managerPassphrase: MANAGER_PASS,
    trustId: 'trust_fee',
    title: '手续费测试',
    createdAt: 1_760_000_000,
    scheme: { kind: '1-of-1', threshold: 1, totalShares: 1 },
    slots: [slot],
    sourceTxs: { [slotId]: source },
    encryptedShares
  })
  return { slot, capsule, file, sats, available }
}

const claimAddr = (): string => PrivateKey.fromRandom().toAddress('testnet')

describe('estimateTxFeeSats 尺寸公式（照 sweep：inputs*148 + outputs*34 + 10）', () => {
  it('1 入 1 出：bytes = 148+34+10 = 192', () => {
    expect(estimateTxFeeSats(1000, { inputs: 1, outputs: 1 })).toBe(192)
  })

  it('多入多出：bytes = 2*148 + 3*34 + 10 = 408', () => {
    expect(estimateTxFeeSats(1000, { inputs: 2, outputs: 3 })).toBe(408)
  })

  it('向上取整；回退费率下 1 入 1 出得 1 sat', () => {
    expect(FALLBACK_RATE_SATS_PER_KB).toBe(1.0011)
    expect(estimateTxFeeSats(1.0011, { inputs: 1, outputs: 1 })).toBe(1)
    expect(estimateTxFeeSats(1500, { inputs: 1, outputs: 1 })).toBe(288)
  })
})

describe('远期默认费 = max(500, 动态估算)', () => {
  it('低费率取十年余量下限 500', () => {
    expect(LONG_HORIZAN_FLOOR_SATS).toBe(500)
    expect(longHorizonFeeSats(1.0011, { inputs: 1, outputs: 1 })).toBe(500)
    expect(longHorizonFeeSats(1000, { inputs: 1, outputs: 1 })).toBe(500) // 动态 192
  })

  it('当前费率高于下限时跟随上调', () => {
    // 192 * 5000 / 1000 = 960
    expect(longHorizonFeeSats(5000, { inputs: 1, outputs: 1 })).toBe(960)
  })
})

describe('默认手续费 500：省略 fee 时行为与现状一致（向后兼容）', () => {
  it('共享默认常量仍是 500', () => {
    expect(DEFAULT_FEE_SATS).toBe(500)
  })

  it('buildWithdraw 省略 fee → 输出 = satoshis - 500', async () => {
    const { file, sats } = await fixture()
    const built = await buildWithdraw(file, MANAGER_PASS, claimAddr(), 'testnet')
    expect(inspectTx(built.rawHex).outputs[0]!.satoshis).toBe(sats - 500)
  })

  it('buildClaim 省略 fee → 输出总额 = available - 500', async () => {
    const { capsule, available } = await fixture()
    const built = await buildClaim([capsule], [CRED_PASS], [claimAddr()], 'testnet')
    const outputs = inspectTx(built.rawHex).outputs
    expect(outputs.reduce((sum, output) => sum + output.satoshis, 0)).toBe(available - 500)
  })

  it('buildReschedule 省略两费 → cancel 扣 500，新 lock 再扣 500', async () => {
    const { file, sats } = await fixture()
    const result = await buildReschedule(file, MANAGER_PASS, NEW_LOCK_TIME, 'testnet')
    expect(inspectTx(result.cancel.rawHex).outputs[0]!.satoshis).toBe(sats - 500)
    expect(inspectTx(result.lock.rawHex).outputs[0]!.satoshis).toBe(sats - 2 * 500)
  })
})

describe('改期 = 两笔交易两个费率（cancel 与 lock 可不同）', () => {
  it('cancel=300 / lock=700：两笔各扣各的', async () => {
    const { file, sats } = await fixture()
    const result = await buildReschedule(file, MANAGER_PASS, NEW_LOCK_TIME, 'testnet', 300, 700)
    expect(inspectTx(result.cancel.rawHex).outputs[0]!.satoshis).toBe(sats - 300)
    expect(inspectTx(result.lock.rawHex).outputs[0]!.satoshis).toBe(sats - 300 - 700)
  })

  it('只传 cancelFee=50，lock 用默认 500', async () => {
    const { file, sats } = await fixture()
    const result = await buildReschedule(file, MANAGER_PASS, NEW_LOCK_TIME, 'testnet', 50)
    expect(inspectTx(result.cancel.rawHex).outputs[0]!.satoshis).toBe(sats - 50)
    expect(inspectTx(result.lock.rawHex).outputs[0]!.satoshis).toBe(sats - 50 - 500)
  })
})

describe('流程级：mock 费率透传到交易输出', () => {
  it('即播撤回用动态估算（5000 sat/kB → 960 sats）', async () => {
    const { file, sats } = await fixture()
    const fee = estimateTxFeeSats(5000, { inputs: 1, outputs: 1 }) // 960
    const built = await buildWithdraw(file, MANAGER_PASS, claimAddr(), 'testnet', fee)
    expect(fee).toBe(960)
    expect(inspectTx(built.rawHex).outputs[0]!.satoshis).toBe(sats - 960)
  })

  it('远期新锁低费率取 500、高费率跟随 960', async () => {
    const { file, sats } = await fixture()
    const low = longHorizonFeeSats(1.0011, { inputs: 1, outputs: 1 }) // 500
    const lowResult = await buildReschedule(file, MANAGER_PASS, NEW_LOCK_TIME, 'testnet', 5, low)
    expect(inspectTx(lowResult.lock.rawHex).outputs[0]!.satoshis).toBe(sats - 5 - 500)

    const high = longHorizonFeeSats(5000, { inputs: 1, outputs: 1 }) // 960
    const highResult = await buildReschedule(file, MANAGER_PASS, NEW_LOCK_TIME, 'testnet', 5, high)
    expect(inspectTx(highResult.lock.rawHex).outputs[0]!.satoshis).toBe(sats - 5 - 960)
  })
})

describe('用户可调手续费', () => {
  it('fee=1000：buildClaim 输出总额 = available - 1000', async () => {
    const { capsule, available } = await fixture()
    const built = await buildClaim([capsule], [CRED_PASS], [claimAddr()], 'testnet', 1000)
    const outputs = inspectTx(built.rawHex).outputs
    expect(outputs.reduce((sum, output) => sum + output.satoshis, 0)).toBe(available - 1000)
  })

  it('fee=1000：buildWithdraw 把 fee 传到底层交易构造', async () => {
    const { file, sats } = await fixture()
    const built = await buildWithdraw(file, MANAGER_PASS, claimAddr(), 'testnet', 1000)
    expect(inspectTx(built.rawHex).outputs[0]!.satoshis).toBe(sats - 1000)
  })

  it('手续费不小于可用金额时拒绝领取（动态使用 feeSats）', async () => {
    const { capsule, available } = await fixture()
    await expect(buildClaim([capsule], [CRED_PASS], [claimAddr()], 'testnet', available))
      .rejects.toThrow(/不足以支付手续费/)
  })
})

describe('validateFeeSats 校验（线上与离线 UI 共用）', () => {
  it('手续费必须是正整数', () => {
    expect(validateFeeSats(500)).toBe('ok')
    expect(validateFeeSats(1)).toBe('ok')
    expect(validateFeeSats(0)).toBe('invalid')
    expect(validateFeeSats(-1)).toBe('invalid')
    expect(validateFeeSats(1.5)).toBe('invalid')
    expect(validateFeeSats(Number.NaN)).toBe('invalid')
  })

  it('satoshis - fee < 546 拒绝路径（P2PKH 粉尘下限）', () => {
    expect(P2PKH_DUST_SATS).toBe(546)
    expect(validateFeeSats(500, 1046)).toBe('ok') // 恰好 546，允许
    expect(validateFeeSats(500, 1045)).toBe('dust')
    expect(validateFeeSats(1000, 1000)).toBe('dust')
    expect(validateFeeSats(400, 1000)).toBe('ok') // 600，允许
  })
})
