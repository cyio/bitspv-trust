/**
 * Display-only formatting. No cryptographic decisions are made here — these helpers
 * only turn capsule fields into the tabular text the prototype specifies.
 */

/** 5e8 sats -> "5.0 BSV"; 50000 sats -> "0.0005 BSV". */
export function fmtBsv (satoshis: number): string {
  const value = (satoshis / 1e8).toFixed(8).replace(/0+$/, '').replace(/\.$/, '')
  return `${value.includes('.') ? value : `${value}.0`} BSV`
}

/** Unix seconds -> "2030-09-01 00:00 UTC". */
export function fmtLockTime (seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC')
}

/** A readable label, not a security identifier: `trust_...` -> first/last 4 chars. */
export function fingerprint (id: string): string {
  if (id.length <= 8) return id
  return `${id.slice(0, 4)}…${id.slice(-4)}`
}

export function shortHex (hex: string, head = 8, tail = 4): string {
  if (hex.length <= head + tail + 1) return hex
  return `${hex.slice(0, head)} … ${hex.slice(-tail)}`
}
