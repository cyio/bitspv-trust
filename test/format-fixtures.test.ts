/**
 * docs/format-v1/fixtures —— 已提交字节的端到端回归（issue #5）。
 *
 * `scripts/gen-format-fixtures.ts` 生成时会自检同一组断言，但那只在有人手动跑生成器时
 * 生效。这里直接读仓库里 **已提交的文件**，走一遍工作台真实入口：
 *
 *   openFile → verifyManagerPassphrase → 解封分片 → buildClaim
 *
 * 以后如果有人改了生成器又忘了重新生成（或把 holdingAddress 又写成独立随机值），CI
 * 会在这里红，而不是等到 UI review 时才发现「文件损坏」式误判。
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { CAPSULE_FORMAT, verifyCapsule, withCapsuleDigest } from '../src/core/capsule.ts'
import { combineShares, unsealShare } from '../src/core/keys.ts'
import { parseManagerFile } from '../src/core/manager.ts'
import type { Capsule } from '../src/core/types.ts'
import { buildClaim, openFile, verifyManagerPassphrase } from '../src/shared/manage.ts'

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../docs/format-v1/fixtures')
const MANAGER_PASS = 'fixture-manager-passphrase'
const CRED_PASS = 'fixture-beneficiary-passphrase'
const NETWORK = 'testnet' as const

function read (name: string): string {
  return readFileSync(resolve(FIXTURE_DIR, name), 'utf8')
}

describe('format-v1 fixtures', () => {
  it('valid-capsule.json verifies clean', async () => {
    const opened = await openFile(read('valid-capsule.json'))
    expect(opened.kind).toBe('capsule')
    if (opened.kind !== 'capsule') return
    expect(opened.check.ok).toBe(true)
    expect(opened.check.errors).toEqual([])
  })

  it('valid-manager.json unlocks with its documented passphrase', async () => {
    const opened = await openFile(read('valid-manager.json'))
    expect(opened.kind).toBe('manager')
    if (opened.kind !== 'manager') return

    await expect(verifyManagerPassphrase(opened.file, MANAGER_PASS, NETWORK)).resolves.toBe(true)
    await expect(verifyManagerPassphrase(opened.file, 'wrong passphrase', NETWORK)).resolves.toBe(false)
  })

  it('sealed shares in the manager fixture rebuild the beneficiary address', async () => {
    const file = await parseManagerFile(read('valid-manager.json'))
    const slot = file.slots[0]
    expect(slot).toBeDefined()
    const shares = await Promise.all(
      file.encryptedShares.slice(0, file.scheme.threshold).map(s => unsealShare(s, CRED_PASS))
    )
    const key = combineShares('2-of-3', shares)
    expect(key.toAddress(NETWORK)).toBe(slot!.beneficiaryAddress)
    expect(key.toPublicKey().toString()).toBe(slot!.beneficiaryPubKey)
  })

  it('the shipped fixtures can be claimed through buildClaim', async () => {
    const file = await parseManagerFile(read('valid-manager.json'))
    const slot = file.slots[0]!
    const first = await openFile(read('valid-capsule.json'))
    if (first.kind !== 'capsule') throw new Error('valid-capsule.json must parse as a capsule')

    // The package ships one capsule; a second credential is the same slot with share #2.
    const second: Capsule = await withCapsuleDigest({
      ...first.capsule,
      format: CAPSULE_FORMAT,
      scheme: { ...first.capsule.scheme, shareIndex: 2 },
      keyMaterial: { encryptedShare: file.encryptedShares[1]! }
    })
    for (const capsule of [first.capsule, second]) {
      const check = await verifyCapsule(capsule)
      expect(check.ok).toBe(true)
    }

    const claim = await buildClaim(
      [first.capsule, second],
      [CRED_PASS, CRED_PASS],
      [slot.beneficiaryAddress],
      NETWORK
    )
    expect(claim.txid).toMatch(/^[0-9a-f]{64}$/)
    expect(claim.rawHex).toMatch(/^[0-9a-f]+$/)
  })

  it('tampered-capsule.json is rejected as corrupted', async () => {
    const opened = await openFile(read('tampered-capsule.json'))
    if (opened.kind !== 'capsule') throw new Error('tampered-capsule.json must parse as a capsule')
    expect(opened.check.ok).toBe(false)
    expect(opened.check.errors).toHaveLength(1)
    expect(opened.check.errors[0]).toContain('文件已损坏')
  })
})
