/**
 * src/shared/manage.ts —— 文件驱动管理逻辑的回归测试。
 *
 * 覆盖：openFile 分派、digest 防损坏、readOnChain 各状态（注入假 ChainReader）、
 * buildWithdraw / buildReschedule / buildClaim 三档位全流程、2-of-3 任意两份拼合、
 * 1-of-1 端到端、重复分片、多期拒绝。
 *
 * fixture 参数化 scheme ∈ {1-of-1, 2-of-2, 2-of-3}；手搓文件一律用 core 导出的
 * withCapsuleDigest / buildManagerFile 生成合法 digest，不在这里重写 sha256。
 */

import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  CAPSULE_FORMAT, verifyCapsule, verifyCapsuleSet, withCapsuleDigest
} from '../src/core/capsule.ts'
import { withDigest } from '../src/core/digest.ts'
import { combineShares, deriveHoldingKey, sealShare, splitBeneficiaryKey, unsealShare } from '../src/core/keys.ts'
import { buildManagerFile, parseManagerFile, serializeManagerFile, unsealManagerVmk } from '../src/core/manager.ts'
import { buildTimelockTx, inspectTx } from '../src/core/transactions.ts'
import { schemeOf, type Capsule, type SchemeKind, type Slot } from '../src/core/types.ts'
import type { ChainReader } from '../src/shared/chain-reader.ts'
import {
  buildClaim, buildReschedule, buildWithdraw, openFile, readOnChain, verifyManagerPassphrase
} from '../src/shared/manage.ts'

const MANAGER_PASS = 'manager passphrase'
const CRED_PASS = 'beneficiary passphrase'
const OLD_LOCK = 1_900_000_000 // 2030 → 未到期
const PAST_LOCK = 1_000_000_000 // 2001 → 已到期
const NEW_LOCK = 1_950_000_000
const SCHEMES: SchemeKind[] = ['1-of-1', '2-of-2', '2-of-3']

function makeSource (address: string, sats: number, sourceVout = 0): string {
  const tx = new Transaction()
  // 真实入金可能把我们的 UTXO 放在非 0 的位置；前面的输出只是别处的找零。
  for (let i = 0; i < sourceVout; i++) {
    tx.addOutput({ lockingScript: new P2PKH().lock(address), satoshis: 1000 })
  }
  tx.addOutput({ lockingScript: new P2PKH().lock(address), satoshis: sats })
  return tx.toHex()
}

async function fixture (scheme: SchemeKind = '2-of-2', sats = 100_000, sourceVout = 0) {
  const vmk = new Uint8Array(randomBytes(32))
  const slotId = 'slot-test'
  const holdingKey = await deriveHoldingKey(vmk, slotId)
  const holdingAddress = holdingKey.toAddress('testnet')
  const { privateKey: benKey, shares } = splitBeneficiaryKey(scheme)
  const beneficiaryAddress = benKey.toAddress('testnet')
  const source = makeSource(holdingAddress, sats, sourceVout)
  const lock = await buildTimelockTx({
    holdingKey,
    sourceTxHex: source,
    sourceVout,
    satoshis: sats,
    beneficiaryAddress,
    lockTime: OLD_LOCK,
    sequence: 1
  })
  const locked = inspectTx(lock.toHex())
  const encryptedShares = await Promise.all(shares.map(s => sealShare(s, CRED_PASS)))

  const slot: Slot = {
    slotId,
    label: '主安排',
    holdingAddress,
    beneficiaryAddress,
    satoshis: sats,
    lockTime: OLD_LOCK,
    sequence: 1,
    timelockTx: {
      sourceTxid: Transaction.fromHex(source).id('hex'),
      sourceVout,
      rawTxHex: lock.toHex(),
      txid: locked.txid
    },
    beneficiaryPubKey: benKey.toPublicKey().toString(),
    sharePubKeys: []
  }
  const capsules = await Promise.all(shares.map((_, index) => withCapsuleDigest({
    format: CAPSULE_FORMAT,
    trustId: 'trust_test',
    title: '测试安排',
    createdAt: 1_760_000_000,
    scheme: { ...schemeOf(scheme), shareIndex: index + 1 },
    slots: [slot],
    keyMaterial: { encryptedShare: encryptedShares[index]! }
  })))
  const file = await buildManagerFile({
    vmk,
    managerPassphrase: MANAGER_PASS,
    trustId: 'trust_test',
    title: '测试安排',
    createdAt: 1_760_000_000,
    scheme: schemeOf(scheme),
    slots: [slot],
    sourceTxs: { [slotId]: source },
    encryptedShares
  })
  const available = locked.outputs[0]!.satoshis
  return {
    scheme, vmk, slotId, holdingAddress, benKey, source, slot, capsules, file,
    encryptedShares, shares, available, sats
  }
}

/** 按 txid 区分入金与时间锁交易，便于逐态注入。 */
function readerWith (
  sourceTxid: string,
  timelockTxid: string,
  source: { found: boolean, confirmations: number } | null,
  timelock: { found: boolean, confirmations: number } | null,
  utxoSpent?: boolean | null
): ChainReader {
  return {
    async health () { return { network: 'testnet' as const } },
    async tx (txid: string) {
      if (txid === sourceTxid) return source
      if (txid === timelockTxid) return timelock
      return null
    },
    ...(utxoSpent === undefined ? {} : { utxoSpent: async () => utxoSpent }),
    async broadcast () { return { ok: true } }
  }
}

/** 从被测凭证里取 txid，构造对应的假 ChainReader。 */
function readerFor (
  capsule: Capsule,
  source: { found: boolean, confirmations: number } | null,
  timelock: { found: boolean, confirmations: number } | null,
  utxoSpent?: boolean | null
): ChainReader {
  const slot = capsule.slots[0]
  return slot == null
    ? readerWith('', '', source, timelock, utxoSpent)
    : readerWith(slot.timelockTx.sourceTxid, slot.timelockTx.txid, source, timelock, utxoSpent)
}

/** EF 与原始 hex 必须是同一笔已签交易：本地重新解析后 txid 一致。 */
function expectEfMatchesRaw (built: { rawHex: string, efHex?: string }): void {
  expect(built.efHex).toBeTypeOf('string')
  expect(Transaction.fromHexEF(built.efHex!).id('hex')).toBe(
    Transaction.fromHex(built.rawHex).id('hex')
  )
}

/* ------------------------------------------------------- openFile 分派 ---- */

describe('openFile 按 format 分派（三档位）', () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}：capsule → 本地验真结果；manager → 解析后的管理文件`, async () => {
      const { capsules, file } = await fixture(scheme)
      const openedCapsule = await openFile(JSON.stringify(capsules[0]))
      expect(openedCapsule.kind).toBe('capsule')
      if (openedCapsule.kind !== 'capsule') throw new Error('unreachable')
      expect(openedCapsule.check.ok).toBe(true)
      expect(openedCapsule.capsule.trustId).toBe('trust_test')
      expect(openedCapsule.capsule.digest).toMatch(/^sha256:[0-9a-f]{64}$/)

      const openedManager = await openFile(serializeManagerFile(file))
      expect(openedManager.kind).toBe('manager')
      if (openedManager.kind !== 'manager') throw new Error('unreachable')
      expect(openedManager.file.trustId).toBe('trust_test')
      expect(openedManager.file.encryptedShares).toHaveLength(schemeOf(scheme).totalShares)
    })
  }

  it('坏 JSON / 未知 format → 抛错', async () => {
    await expect(openFile('not json')).rejects.toThrow(/JSON/)
    await expect(openFile('{"format":"unknown/v9"}')).rejects.toThrow(/不支持/)
  })

  it('老文件没有 efHex（v1 可选字段）→ capsule / manager 仍验真通过', async () => {
    const { capsules, file } = await fixture('1-of-1')
    expect(capsules[0]!.slots[0]!.timelockTx.efHex).toBeUndefined()
    const opened = await openFile(JSON.stringify(capsules[0]))
    expect(opened.kind).toBe('capsule')
    if (opened.kind === 'capsule') expect(opened.check.ok).toBe(true)
    const openedManager = await openFile(serializeManagerFile(file))
    expect(openedManager.kind).toBe('manager')
  })

  it('capsule 验真失败时 check.ok=false 但仍返回 kind=capsule', async () => {
    const { capsules } = await fixture()
    const tampered = await withDigest({
      ...capsules[0]!,
      scheme: { ...capsules[0]!.scheme, threshold: 99 }
    })
    const opened = await openFile(JSON.stringify(tampered))
    expect(opened.kind).toBe('capsule')
    if (opened.kind === 'capsule') expect(opened.check.ok).toBe(false)
  })
})

/* ------------------------------------------------------ readOnChain 状态 -- */

describe('readOnChain 各状态（2-of-2 全覆盖）', () => {
  it('unknown：链上查询不可用', async () => {
    const { capsules } = await fixture()
    const state = await readOnChain(capsules[0]!, readerFor(capsules[0]!, null, null))
    expect(state.status).toBe('unknown')
    expect(state.confirmations).toBe(0)
    expect(state.note.length).toBeGreaterThan(0)
  })

  it('pending：入金未上链（0 确认）', async () => {
    const { capsules } = await fixture()
    const state = await readOnChain(capsules[0]!, readerFor(capsules[0]!, { found: false, confirmations: 0 }, null))
    expect(state.status).toBe('pending')
    expect(state.confirmations).toBe(0)
  })

  it('pending：入金在内存池（0 确认）', async () => {
    const { capsules } = await fixture()
    const state = await readOnChain(capsules[0]!, readerFor(capsules[0]!, { found: true, confirmations: 0 }, null))
    expect(state.status).toBe('pending')
    expect(state.confirmations).toBe(0)
  })

  it('locked：已确认、未到期', async () => {
    const { capsules } = await fixture()
    const state = await readOnChain(capsules[0]!, readerFor(capsules[0]!, { found: true, confirmations: 6 }, { found: false, confirmations: 0 }))
    expect(state.status).toBe('locked')
    expect(state.confirmations).toBe(6)
  })

  it('matured：已到期且时间锁交易已上链', async () => {
    const { capsules } = await fixture()
    const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
    const state = await readOnChain(past, readerFor(past, { found: true, confirmations: 3 }, { found: true, confirmations: 2 }))
    expect(state.status).toBe('matured')
    expect(state.confirmations).toBe(2)
  })

  it('matured：已到期、时间锁交易在内存池', async () => {
    const { capsules } = await fixture()
    const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
    const state = await readOnChain(past, readerFor(past, { found: true, confirmations: 3 }, { found: true, confirmations: 0 }))
    expect(state.status).toBe('matured')
    expect(state.confirmations).toBe(0)
  })

  it('spent：已到期、时间锁未上链，且入金 UTXO 确认已被花费（撤回/改期）', async () => {
    const { capsules } = await fixture()
    const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
    const state = await readOnChain(past, readerFor(past, { found: true, confirmations: 12 }, { found: false, confirmations: 0 }, true))
    expect(state.status).toBe('spent')
    expect(state.note).toContain('失效')
  })

  it('unbroadcast：已到期、时间锁未上链，但入金 UTXO 仍未花费', async () => {
    const { capsules } = await fixture()
    const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
    const state = await readOnChain(past, readerFor(past, { found: true, confirmations: 12 }, { found: false, confirmations: 0 }, false))
    expect(state.status).toBe('unbroadcast')
    expect(state.note).toContain('保管地址')
    expect(state.note).not.toContain('失效')
  })

  it('unbroadcast：UTXO 查询不可用时也不误报失效', async () => {
    const { capsules } = await fixture()
    const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
    const unavailable = readerFor(past, { found: true, confirmations: 12 }, { found: false, confirmations: 0 }, null)
    const noMethod = readerFor(past, { found: true, confirmations: 12 }, { found: false, confirmations: 0 })
    for (const reader of [unavailable, noMethod]) {
      const state = await readOnChain(past, reader)
      expect(state.status).toBe('unbroadcast')
      expect(state.note).not.toContain('失效')
    }
  })

  it('invalid：凭证没有分期', async () => {
    const { capsules } = await fixture()
    const state = await readOnChain({ ...capsules[0]!, slots: [] }, readerFor({ ...capsules[0]!, slots: [] }, null, null))
    expect(state.status).toBe('invalid')
  })
})

describe('readOnChain 注入时钟（MTP 对齐）', () => {
  it('注入的 now 未到解锁 → locked（即使本机时钟已过）', async () => {
    const { capsules } = await fixture()
    // lockTime 在 2001，本机时钟早已越过；注入更早的 now 应判为未到期。
    const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
    const state = await readOnChain(
      past,
      readerFor(past, { found: true, confirmations: 6 }, { found: false, confirmations: 0 }),
      { now: PAST_LOCK - 100 }
    )
    expect(state.status).toBe('locked')
  })

  it('注入的 now 已过解锁 → 不因本机时钟更早而提前 locked', async () => {
    const { capsules } = await fixture()
    // lockTime 在 2030，本机时钟（2026）尚未到；注入已过的 now 应进入到期判定。
    const state = await readOnChain(
      capsules[0]!,
      readerFor(capsules[0]!, { found: true, confirmations: 6 }, { found: false, confirmations: 0 }, false),
      { now: OLD_LOCK + 100 }
    )
    expect(state.status).toBe('unbroadcast')
  })
})

describe('readOnChain 代表态（1-of-1 / 2-of-3，避免用例爆炸）', () => {
  for (const scheme of ['1-of-1', '2-of-3'] as SchemeKind[]) {
    it(`${scheme}：locked 与 matured 两个代表态`, async () => {
      const { capsules } = await fixture(scheme)
      const locked = await readOnChain(capsules[0]!, readerFor(capsules[0]!, { found: true, confirmations: 6 }, { found: false, confirmations: 0 }))
      expect(locked.status).toBe('locked')
      const past = { ...capsules[0]!, slots: [{ ...capsules[0]!.slots[0]!, lockTime: PAST_LOCK }] }
      const matured = await readOnChain(past, readerFor(past, { found: true, confirmations: 3 }, { found: true, confirmations: 2 }))
      expect(matured.status).toBe('matured')
    })
  }
})

/* ------------------------------------------- verifyManagerPassphrase ----- */

describe('verifyManagerPassphrase 解锁前校验（三档位）', () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}：正确口令 true，错误口令 false`, async () => {
      const { file } = await fixture(scheme)
      await expect(verifyManagerPassphrase(file, MANAGER_PASS, 'testnet')).resolves.toBe(true)
      await expect(verifyManagerPassphrase(file, 'wrong pass', 'testnet')).resolves.toBe(false)
    })
  }
})

/* ---------------------------------------------------- buildWithdraw 撤回 - */

describe('buildWithdraw 撤回（三档位）', () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}：付给指定回款地址；留空退回保管地址；口令错误失败关闭`, async () => {
      const { file, slot, sats } = await fixture(scheme)
      const returnAddress = PrivateKey.fromRandom().toAddress('testnet')
      const built = await buildWithdraw(file, MANAGER_PASS, returnAddress, 'testnet')
      const info = inspectTx(built.rawHex)
      expect(info.txid).toBe(built.txid)
      expectEfMatchesRaw(built)
      expect(info.outputs[0]!.lockingScript).toBe(new P2PKH().lock(returnAddress).toHex())
      expect(info.outputs[0]!.satoshis).toBe(sats - 500)
      await expect(buildWithdraw(file, 'wrong pass', returnAddress, 'testnet')).rejects.toThrow()

      const back = await buildWithdraw(file, MANAGER_PASS, '  ', 'testnet')
      expect(inspectTx(back.rawHex).outputs[0]!.lockingScript).toBe(new P2PKH().lock(slot.holdingAddress).toHex())
    })
  }
})

/* ----------------------------------------------- buildReschedule 硬改期 --- */

describe('buildReschedule 硬改期（三档位）', () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}：重出凭证带 digest，口令不变；新 manager 可解析`, async () => {
      const { file, slot, encryptedShares, vmk, slotId } = await fixture(scheme)
      const result = await buildReschedule(file, MANAGER_PASS, NEW_LOCK, 'testnet')

      const cancel = inspectTx(result.cancel.rawHex)
      expect(cancel.txid).toBe(result.cancel.txid)
      expect(cancel.outputs[0]!.lockingScript).toBe(new P2PKH().lock(slot.holdingAddress).toHex())
      expectEfMatchesRaw(result.cancel)

      const lock = inspectTx(result.lock.rawHex)
      expectEfMatchesRaw(result.lock)
      expect(lock.lockTime).toBe(NEW_LOCK)
      expect(lock.sequences.every(s => s === 1)).toBe(true)
      expect(lock.outputs[0]!.lockingScript).toBe(new P2PKH().lock(slot.beneficiaryAddress).toHex())

      expect(result.capsules).toHaveLength(schemeOf(scheme).totalShares)
      for (const [index, capsule] of result.capsules.entries()) {
        expect(capsule.format).toBe(CAPSULE_FORMAT)
        expect(capsule.scheme.shareIndex).toBe(index + 1)
        expect(capsule.keyMaterial.encryptedShare).toEqual(encryptedShares[index])
        expect(capsule.slots[0]!.lockTime).toBe(NEW_LOCK)
        expect(capsule.slots[0]!.sequence).toBe(1)
        expect(capsule.slots[0]!.timelockTx).toEqual({
          sourceTxid: result.cancel.txid,
          sourceVout: 0,
          rawTxHex: result.lock.rawHex,
          txid: result.lock.txid,
          efHex: result.lock.efHex
        })
        expectEfMatchesRaw({
          rawHex: capsule.slots[0]!.timelockTx.rawTxHex,
          efHex: capsule.slots[0]!.timelockTx.efHex
        })
        expect(await verifyCapsule(capsule).then(c => c.ok)).toBe(true)
      }

      const reloaded = await parseManagerFile(serializeManagerFile(result.manager))
      const unwrapped = await unsealManagerVmk(reloaded, MANAGER_PASS)
      expect(unwrapped).not.toBeNull()
      expect(Array.from(unwrapped ?? [])).toEqual(Array.from(vmk))
      expect(reloaded.encryptedShares).toEqual(encryptedShares)
      expect(reloaded.sourceTxs[slotId]).toBe(result.cancel.rawHex)
      expect(reloaded.slots[0]!.lockTime).toBe(NEW_LOCK)

      const restored = await Promise.all(result.capsules.map(c => unsealShare(c.keyMaterial.encryptedShare, CRED_PASS)))
      expect(restored[0]).toBeDefined()
    })
  }
})

/* ---------------------------------------------------- buildClaim 领取 ---- */

describe('buildClaim（三档位）', () => {
  for (const scheme of SCHEMES) {
    it(`${scheme}：拼合后扣费，平分到领取地址`, async () => {
      const { capsules, available } = await fixture(scheme)
      const a = PrivateKey.fromRandom().toAddress('testnet')
      const b = PrivateKey.fromRandom().toAddress('testnet')
      const built = await buildClaim(capsules, capsules.map(() => CRED_PASS), [a, b], 'testnet')
      const info = inspectTx(built.rawHex)
      expect(info.txid).toBe(built.txid)
      expectEfMatchesRaw(built)
      const spendable = available - 500
      expect(info.outputs.map(o => o.satoshis)).toEqual([Math.floor(spendable / 2), spendable - Math.floor(spendable / 2)])
      expect(info.outputs[0]!.lockingScript).toBe(new P2PKH().lock(a).toHex())
      expect(info.outputs[1]!.lockingScript).toBe(new P2PKH().lock(b).toHex())
    })
  }

  it('2-of-3：三组任取两份（1+2、1+3、2+3）都能拼合领取', async () => {
    const { capsules, available } = await fixture('2-of-3')
    for (const [i, j] of [[0, 1], [0, 2], [1, 2]]) {
      const pair = [capsules[i!]!, capsules[j!]!]
      const built = await buildClaim(pair, [CRED_PASS, CRED_PASS], [PrivateKey.fromRandom().toAddress('testnet')], 'testnet')
      expect(inspectTx(built.rawHex).outputs[0]!.satoshis).toBe(available - 500)
    }
  })

  it('2-of-2：口令错误 / 金额不足手续费 → 抛错', async () => {
    const { capsules, available } = await fixture()
    const addr = PrivateKey.fromRandom().toAddress('testnet')
    await expect(buildClaim(capsules, [CRED_PASS, 'wrong'], [addr], 'testnet')).rejects.toThrow()
    await expect(buildClaim(capsules, [CRED_PASS, CRED_PASS], [addr], 'testnet', available)).rejects.toThrow(/手续费/)
  })

  it('入金 vout 非 0 时，领取花费的是时间锁交易的输出（vout 0）', async () => {
    const { capsules, available } = await fixture('2-of-2', 100_000, 2)
    const addr = PrivateKey.fromRandom().toAddress('testnet')
    const built = await buildClaim(capsules, [CRED_PASS, CRED_PASS], [addr], 'testnet')
    const spent = Transaction.fromHex(built.rawHex).inputs[0]!
    expect(spent.sourceOutputIndex).toBe(0)
    expect(inspectTx(built.rawHex).outputs[0]!.satoshis).toBe(available - 500)
  })

  it('同一份凭证传两次：集合层拦重复 shareIndex；SDK 层对重复分片抛错', async () => {
    const { capsules, shares } = await fixture('2-of-3')
    const set = verifyCapsuleSet([capsules[0]!, capsules[0]!])
    expect(set.ok).toBe(false)
    expect(set.errors.some(e => e.includes('shareIndex 重复'))).toBe(true)
    // 直接把同一份分片喂给 SDK：实测抛 "Duplicate share detected, each must be unique."
    expect(() => combineShares('2-of-3', [shares[0]!, shares[0]!])).toThrow(/Duplicate share/)
  })

  it('1-of-1 端到端：单凭证领取 + 撤回 + 改期', async () => {
    const f = await fixture('1-of-1')
    const addr = PrivateKey.fromRandom().toAddress('testnet')

    const claim = await buildClaim(f.capsules, [CRED_PASS], [addr], 'testnet')
    expect(inspectTx(claim.rawHex).outputs[0]!.lockingScript).toBe(new P2PKH().lock(addr).toHex())
    expect(inspectTx(claim.rawHex).outputs[0]!.satoshis).toBe(f.available - 500)

    const withdraw = await buildWithdraw(f.file, MANAGER_PASS, addr, 'testnet')
    expect(inspectTx(withdraw.rawHex).outputs[0]!.satoshis).toBe(f.sats - 500)

    const reschedule = await buildReschedule(f.file, MANAGER_PASS, NEW_LOCK, 'testnet')
    expect(reschedule.capsules).toHaveLength(1)
    const check = await verifyCapsule(reschedule.capsules[0]!)
    expect(check.ok).toBe(true)
    expect(reschedule.capsules[0]!.slots[0]!.lockTime).toBe(NEW_LOCK)
  })
})

/* -------------------------------------- digest 防损坏 + 单期拒绝（入口） - */

describe('openFile：digest 防损坏 + 单期拒绝', () => {
  it('capsule：改 ciphertext / 改 slot 金额 / 缺 digest → 验真失败', async () => {
    const { capsules } = await fixture('2-of-2')
    const c = capsules[0]!
    const ct = c.keyMaterial.encryptedShare.ciphertext
    const badCiphertext = {
      ...c,
      keyMaterial: { encryptedShare: { ...c.keyMaterial.encryptedShare, ciphertext: (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1) } }
    }
    const badAmount = { ...c, slots: [{ ...c.slots[0]!, satoshis: c.slots[0]!.satoshis + 1 }] }
    const { digest: _unused, ...noDigest } = c
    for (const bad of [badCiphertext, badAmount, noDigest]) {
      const opened = await openFile(JSON.stringify(bad))
      expect(opened.kind).toBe('capsule')
      if (opened.kind === 'capsule') {
        expect(opened.check.ok).toBe(false)
        expect(opened.check.errors.some(e => e.includes('digest') && e.includes('文件已损坏'))).toBe(true)
      }
    }
  })

  it('manager：改密文 / 改 slot 金额 / 缺 digest → 拒绝', async () => {
    const { file } = await fixture('2-of-2')
    const ct = file.managerSeal.ciphertext
    const badSeal = {
      ...file,
      managerSeal: { ...file.managerSeal, ciphertext: (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1) }
    }
    await expect(openFile(JSON.stringify(badSeal))).rejects.toThrow(/digest/)
    const badAmount = { ...file, slots: [{ ...file.slots[0]!, satoshis: file.slots[0]!.satoshis + 1 }] }
    await expect(openFile(JSON.stringify(badAmount))).rejects.toThrow(/digest/)
    const { digest: _unused, ...noDigest } = file
    await expect(openFile(JSON.stringify(noDigest))).rejects.toThrow(/digest/)
  })

  it('手搓 slots.length=2 的 capsule 与 manager 文件 → 均被拒', async () => {
    const { capsules, file } = await fixture('2-of-2')
    const c = capsules[0]!
    const first = c.slots[0]!
    const multiCapsule = await withDigest({ ...c, slots: [first, { ...first, slotId: 'slot-2' }] })
    const opened = await openFile(JSON.stringify(multiCapsule))
    expect(opened.kind).toBe('capsule')
    if (opened.kind === 'capsule') {
      expect(opened.check.ok).toBe(false)
      expect(opened.check.errors.some(e => e.includes('单期'))).toBe(true)
    }

    const firstMgr = file.slots[0]!
    const multiManager = await withDigest({ ...file, slots: [firstMgr, { ...firstMgr, slotId: 'slot-2' }] })
    await expect(openFile(JSON.stringify(multiManager))).rejects.toThrow(/单期/)
  })

  it('四个流程对 slots.length>1 纵深防御（抛错）', async () => {
    const { capsules, file } = await fixture('2-of-2')
    const c = capsules[0]!
    const first = c.slots[0]!
    const multiCapsule = await withDigest({ ...c, slots: [first, { ...first, slotId: 'slot-2' }] })
    const addr = PrivateKey.fromRandom().toAddress('testnet')
    await expect(readOnChain(multiCapsule, readerFor(multiCapsule, null, null))).rejects.toThrow(/单期/)
    await expect(buildClaim([multiCapsule], [CRED_PASS], [addr], 'testnet')).rejects.toThrow(/单期/)

    const firstMgr = file.slots[0]!
    const multiManager = await withDigest({ ...file, slots: [firstMgr, { ...firstMgr, slotId: 'slot-2' }] })
    await expect(buildWithdraw(multiManager, MANAGER_PASS, addr, 'testnet')).rejects.toThrow(/单期/)
    await expect(buildReschedule(multiManager, MANAGER_PASS, NEW_LOCK, 'testnet')).rejects.toThrow(/单期/)
  })
})
