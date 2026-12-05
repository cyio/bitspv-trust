/**
 * Golden vectors for BRC-100 payment result normalization (src/shared/funding.ts).
 * A real signed transaction exercises all three shapes; the txid-only case
 * injects a fake fetch so the test stays offline.
 */

import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'
import { describe, expect, it } from 'vitest'

import { buildCancelTx } from '../src/core/transactions.ts'
import { normalizePayResult } from '../src/shared/funding.ts'

async function realTxHex (): Promise<string> {
  const key = PrivateKey.fromRandom()
  const source = new Transaction()
  source.addOutput({ lockingScript: new P2PKH().lock(key.toAddress('testnet')), satoshis: 500_000 })
  const tx = await buildCancelTx({
    holdingKey: key,
    sourceTxHex: source.toHex(),
    sourceVout: 0,
    satoshis: 500_000,
    returnAddress: key.toAddress('testnet')
  })
  return tx.toHex()
}

describe('normalizePayResult', () => {
  it('rawTx（hex）直接使用', async () => {
    const hex = await realTxHex()
    expect(await normalizePayResult({ rawTx: hex })).toBe(hex)
  })

  it('tx（AtomicBEEF）解码成原文', async () => {
    const { Transaction } = await import('@bsv/sdk')
    const hex = await realTxHex()
    const beef = Array.from(Transaction.fromHex(hex).toAtomicBEEF())
    expect(await normalizePayResult({ tx: beef })).toBe(hex)
  })

  it('txid（仅）回落到 fetchRawByTxid', async () => {
    const hex = await realTxHex()
    const { Transaction } = await import('@bsv/sdk')
    const txid = Transaction.fromHex(hex).id('hex')
    let asked = ''
    const raw = await normalizePayResult({ txid }, async id => {
      asked = id
      return hex
    })
    expect(raw).toBe(hex)
    expect(asked).toBe(txid)
  })

  it('坏形状 / 取不到原文 → 抛错（不让「钱付了但原文为空」静默发生）', async () => {
    await expect(normalizePayResult(undefined)).rejects.toThrow('ERR_PAY_RESULT_UNUSABLE')
    await expect(normalizePayResult({ txid: 'f'.repeat(64) })).rejects.toThrow('ERR_PAY_RESULT_UNUSABLE')
    await expect(normalizePayResult({ rawTx: 'zz' })).rejects.toThrow('ERR_PAY_RESULT_UNUSABLE')
  })
})
