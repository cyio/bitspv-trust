/**
 * Generator + self-check for the v1 file-format fixtures in docs/format-v1/fixtures/.
 *
 *   bun scripts/gen-format-fixtures.ts
 *
 * Every file is produced with the repository's own core functions (digest, keys,
 * transactions, capsule, manager) — this script never reimplements SHA-256,
 * PBKDF2, Shamir or transaction construction. It then reads the files back from
 * disk and verifies them with the same core verify/parse entry points:
 *
 *   - valid-capsule.json  → parseCapsule + verifyCapsule must pass
 *   - valid-manager.json  → parseManagerFile must pass; VMK must unseal
 *   - tampered-capsule.json → verifyCapsule must reject with exactly one
 *     "文件已损坏" digest error (proof that verification short-circuits)
 *
 * Keys are random and the fixtures are harmless testnet-shaped samples: no real
 * funds, no real passphrases, no usable secrets. Passphrases below are public
 * fixture values — never reuse them for a real arrangement.
 */

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'

import {
  parseCapsule,
  serializeCapsule,
  verifyCapsule,
  withCapsuleDigest
} from '../src/core/capsule.ts'
import { digestErrorOf } from '../src/core/digest.ts'
import { sealShare, splitBeneficiaryKey } from '../src/core/keys.ts'
import {
  buildManagerFile,
  MANAGER_FORMAT,
  parseManagerFile,
  serializeManagerFile,
  unsealManagerVmk
} from '../src/core/manager.ts'
import { schemeOf, type Capsule, type EncryptedShare, type Slot } from '../src/core/types.ts'
import { buildTimelockTx } from '../src/core/transactions.ts'

/* ------------------------------------------------------------------ setup -- */

const SCRIPT_DIR = dirname(resolve(import.meta.dir, 'gen-format-fixtures.ts'))
const FIXTURE_DIR = resolve(SCRIPT_DIR, '../docs/format-v1/fixtures')

const TRUST_ID = 'trust_fixture_v1'
const SLOT_ID = 'slot-fixture-v1'
const TITLE = 'Fixture Arrangement'
const CREATED_AT = 1_760_000_000
const LOCK_TIME = 1_900_000_000 // Unix seconds (2030-03-21-ish), >= 500_000_000
const SEQUENCE = 1 // < 0xFFFFFFFF → nLockTime is active
const SATOSHIS = 100_000
const BENEFICIARY_PASSPHRASE = 'fixture-beneficiary-passphrase'
const MANAGER_PASSPHRASE = 'fixture-manager-passphrase'
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/

function assert (condition: boolean, message: string): void {
  if (!condition) throw new Error(`SELF-CHECK FAILED: ${message}`)
}

function toHex (bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/* --------------------------------------------------------------- generate -- */

async function generate (): Promise<void> {
  // A fresh, harmless testnet-shaped arrangement. No server, no network calls.
  const holdingKey = PrivateKey.fromRandom()
  const beneficiary = PrivateKey.fromRandom()
  const holdingAddress = holdingKey.toAddress('testnet')
  const beneficiaryAddress = beneficiary.toAddress('testnet')
  const beneficiaryPubKey = beneficiary.toPublicKey().toString()

  // Source UTXO (P2PKH to the holding address) and the signed TX_lock that
  // spends it into the beneficiary address with nLockTime/nSequence.
  const sourceTx = new Transaction()
  sourceTx.addOutput({ lockingScript: new P2PKH().lock(holdingAddress), satoshis: SATOSHIS })
  const sourceTxHex = sourceTx.toHex()
  const sourceTxid = sourceTx.id('hex')

  const timelockTx = await buildTimelockTx({
    holdingKey,
    sourceTxHex,
    sourceVout: 0,
    satoshis: SATOSHIS,
    beneficiaryAddress,
    lockTime: LOCK_TIME,
    sequence: SEQUENCE
  })

  const slot: Slot = {
    slotId: SLOT_ID,
    label: 'Fixture slot',
    holdingAddress,
    beneficiaryAddress,
    satoshis: SATOSHIS,
    lockTime: LOCK_TIME,
    sequence: SEQUENCE,
    timelockTx: {
      sourceTxid,
      sourceVout: 0,
      rawTxHex: timelockTx.toHex(),
      txid: timelockTx.id('hex')
    },
    beneficiaryPubKey,
    sharePubKeys: []
  }

  // 2-of-3 SDK Shamir shares, each sealed with the beneficiary passphrase.
  const { shares } = splitBeneficiaryKey('2-of-3')
  const sealedShares: EncryptedShare[] = await Promise.all(
    shares.map(share => sealShare(share, BENEFICIARY_PASSPHRASE))
  )

  const capsule: Capsule = await withCapsuleDigest({
    format: 'bitspv-trust-capsule/v1',
    trustId: TRUST_ID,
    title: TITLE,
    createdAt: CREATED_AT,
    scheme: { kind: '2-of-3', shareIndex: 1, threshold: 2, totalShares: 3 },
    slots: [slot],
    keyMaterial: { encryptedShare: sealedShares[0]! },
    message: 'Harmless public fixture — no real funds.'
  })

  const vmk = crypto.getRandomValues(new Uint8Array(32))
  const manager = await buildManagerFile({
    vmk,
    managerPassphrase: MANAGER_PASSPHRASE,
    trustId: TRUST_ID,
    title: TITLE,
    createdAt: CREATED_AT,
    scheme: schemeOf('2-of-3'),
    slots: [slot],
    sourceTxs: { [SLOT_ID]: sourceTxHex },
    encryptedShares: sealedShares
  })

  // Negative case: flip one base64 character in the ciphertext. Keep the
  // original digest — recomputing it here would defeat the purpose.
  const originalCiphertext = capsule.keyMaterial.encryptedShare.ciphertext
  const flipped = (originalCiphertext[0] === 'A' ? 'B' : 'A') + originalCiphertext.slice(1)
  const tamperedCapsule: Capsule = {
    ...capsule,
    keyMaterial: {
      encryptedShare: { ...capsule.keyMaterial.encryptedShare, ciphertext: flipped }
    }
  }

  const capsuleText = serializeCapsule(capsule)
  const managerText = serializeManagerFile(manager)
  const tamperedText = serializeCapsule(tamperedCapsule)

  mkdirSync(FIXTURE_DIR, { recursive: true })
  const capsulePath = join(FIXTURE_DIR, 'valid-capsule.json')
  const managerPath = join(FIXTURE_DIR, 'valid-manager.json')
  const tamperedPath = join(FIXTURE_DIR, 'tampered-capsule.json')
  writeFileSync(capsulePath, `${capsuleText}\n`)
  writeFileSync(managerPath, `${managerText}\n`)
  writeFileSync(tamperedPath, `${tamperedText}\n`)

  /* ---------------------------------------------------------- self-check -- */

  // Read back the exact bytes on disk, not the in-memory objects.
  const onDiskCapsule = parseCapsule(readFileSync(capsulePath, 'utf8'))
  const capsuleCheck = await verifyCapsule(onDiskCapsule)
  assert(capsuleCheck.ok && capsuleCheck.errors.length === 0,
    `valid-capsule.json must verify: ${JSON.stringify(capsuleCheck.errors)}`)
  assert(typeof onDiskCapsule.digest === 'string' && DIGEST_RE.test(onDiskCapsule.digest),
    'valid-capsule.json digest must match ^sha256:[0-9a-f]{64}$')
  assert(onDiskCapsule.slots.length === 1, 'valid-capsule.json must have exactly one slot')
  assert(await digestErrorOf(onDiskCapsule) === null, 'valid-capsule.json digest must recompute')

  const onDiskManager = await parseManagerFile(readFileSync(managerPath, 'utf8'))
  assert(onDiskManager.format === MANAGER_FORMAT, 'valid-manager.json format mismatch')
  assert(onDiskManager.slots.length === 1, 'valid-manager.json must have exactly one slot')
  assert(onDiskManager.encryptedShares.length === sealedShares.length,
    'valid-manager.json must carry all sealed shares')
  const unsealedVmk = await unsealManagerVmk(onDiskManager, MANAGER_PASSPHRASE)
  assert(unsealedVmk !== null && toHex(unsealedVmk) === toHex(vmk),
    'valid-manager.json VMK must unseal round-trip')

  const onDiskTampered = parseCapsule(readFileSync(tamperedPath, 'utf8'))
  const tamperedCheck = await verifyCapsule(onDiskTampered)
  assert(!tamperedCheck.ok, 'tampered-capsule.json must be rejected')
  assert(tamperedCheck.errors.length === 1,
    `tampered-capsule.json must short-circuit at digest, got: ${JSON.stringify(tamperedCheck.errors)}`)
  assert(tamperedCheck.errors.some(e => e.includes('digest')),
    'tampered-capsule.json error must mention digest')
  assert(tamperedCheck.errors.some(e => e.includes('文件已损坏')),
    'tampered-capsule.json error must be the "corrupted file" error')
  assert(await digestErrorOf(onDiskTampered) !== null,
    'tampered-capsule.json must fail digestErrorOf')

  console.log('fixtures written to', FIXTURE_DIR)
  console.log('  valid-capsule.json   verifyCapsule: OK (0 errors)')
  console.log('  valid-manager.json   parseManagerFile: OK; VMK unseal: OK')
  console.log('  tampered-capsule.json verifyCapsule: REJECTED (digest, short-circuited)')
}

await generate()
