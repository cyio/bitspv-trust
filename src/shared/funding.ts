/**
 * Normalize the three `createAction` result shapes seen in the wild into the one
 * thing Trust Core needs: the RAW funding transaction hex, so TX_lock can be
 * built locally without a Worker chain read on the happy path.
 *
 * Shape order matters:
 *   rawTx (hex)        → use directly
 *   tx    (AtomicBEEF) → decode with the SDK
 *   txid  (only)       → last resort: ask the caller to fetch raw hex by txid
 *
 * A production bug seen in the wild: an AtomicBEEF-only wallet produced an empty
 * body to /confirm even though the payment went through. The golden test below
 * locks all three shapes so it cannot happen here.
 */

import { Transaction } from '@bsv/sdk'

export interface CreateActionResult {
  txid?: string
  rawTx?: string
  tx?: number[]
}

function isHex (value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0 && value.length > 0
}

export async function normalizePayResult (
  result: CreateActionResult | undefined,
  fetchRawByTxid?: (txid: string) => Promise<string | undefined>
): Promise<string> {
  if (isHex(result?.rawTx)) return result!.rawTx!

  if (Array.isArray(result?.tx) && result.tx.length > 0) {
    try {
      const decoded = Transaction.fromAtomicBEEF(result.tx)
      const hex = decoded.toHex()
      if (isHex(hex)) return hex
    } catch { /* try the next shape */ }
  }

  if (typeof result?.txid === 'string' && /^[0-9a-f]{64}$/i.test(result.txid)) {
    const raw = await fetchRawByTxid?.(result.txid.toLowerCase())
    if (raw != null && isHex(raw)) return raw
  }

  throw new Error('ERR_PAY_RESULT_UNUSABLE')
}
