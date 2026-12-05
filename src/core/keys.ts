/**
 * 密钥与分片：1-of-1 直持完整私钥；k>=2 用 @bsv/sdk 原生 Shamir。
 *
 * ✅ 已核实（参考仓 ts-sdk）：
 *   - PrivateKey.toBackupShares(k, n) / fromBackupShares(shares) —— PrivateKey.ts:414/434
 *   - toKeyShares 硬性要求 threshold >= 2 && totalShares >= 2 —— PrivateKey.ts:386-387
 *     → 所以 1-of-1 绝不能走 Shamir，必须直持完整私钥（见文档 §2.3）。
 *   - KeyShares 带 integrity（公钥哈希前 8 字节）—— PrivateKey.ts:399。
 */

import { PrivateKey } from '@bsv/sdk'
import type { SchemeKind } from './types.ts'

/** 把 VMK + slotId 派生成该槽位驻留地址的私钥（HMAC 标量域）。 */
export async function deriveHoldingKey (vmk: Uint8Array, slotId: string): Promise<PrivateKey> {
  const key = await crypto.subtle.importKey('raw', vmk as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`bitspv trust/holding/${slotId}`))
  return scalarFromBytes(new Uint8Array(sig))
}

const CURVE_N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141')

function scalarFromBytes (bytes: Uint8Array): PrivateKey {
  let n = BigInt(`0x${toHex(bytes)}`) % CURVE_N
  if (n === 0n) n = 1n
  return PrivateKey.fromHex(n.toString(16).padStart(64, '0'))
}

function toHex (bytes: Uint8Array): string {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 生成受益人私钥并分片。
 * - 1-of-1：返回 [完整 WIF]（不切分，不分摊）。
 * - 2-of-2 / 2-of-3：调用 SDK 原生 Shamir，返回 backup share 字符串数组。
 */
export function splitBeneficiaryKey (kind: SchemeKind, privateKey: PrivateKey = PrivateKey.fromRandom()): { privateKey: PrivateKey, shares: string[] } {
  if (kind === '1-of-1') {
    return { privateKey, shares: [privateKey.toWif()] }
  }
  const threshold = 2
  const total = kind === '2-of-2' ? 2 : 3
  return { privateKey, shares: privateKey.toBackupShares(threshold, total) }
}

/**
 * 从足够份数的 share 还原受益人私钥。
 * - 1-of-1：唯一一份就是完整 WIF。
 * - k>=2：SDK 原生还原（不足份数或混入不同信托的分片会抛错）。
 */
export function combineShares (kind: SchemeKind, shares: string[]): PrivateKey {
  if (kind === '1-of-1') {
    if (shares.length !== 1) throw new Error('1-of-1 需要且仅需要一份凭证')
    return PrivateKey.fromWif(shares[0]!)
  }
  return PrivateKey.fromBackupShares(shares)
}

/** 把 share（或完整 WIF）用口令加密，存进 capsule；无口令则无法合流。
 * 迭代数 600k 为 OWASP 对 PBKDF2-SHA256 的现行建议下限——凭证是十年尺度的
 * 离线悬赏，取上限方向。旧文件按自身 iterations 解密（unsealShare 读文件字段），
 * 升级平滑，无需迁移。 */
export async function sealShare (plaintext: string, passphrase: string): Promise<import('./types.ts').EncryptedShare> {
  const iterations = 600_000
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  )
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, aesKey, new TextEncoder().encode(plaintext))
  return {
    kdf: 'pbkdf2-sha256',
    iterations,
    salt: b64(salt),
    iv: b64(iv),
    ciphertext: b64(new Uint8Array(ct))
  }
}

/** 解密 capsule 里的 keyMaterial；口令错误会抛操作错误。 */
export async function unsealShare (sealed: import('./types.ts').EncryptedShare, passphrase: string): Promise<string> {
  const salt = fromB64(sealed.salt)
  const iv = fromB64(sealed.iv)
  const baseKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey'])
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: salt as BufferSource, iterations: sealed.iterations },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  )
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, aesKey, fromB64(sealed.ciphertext) as BufferSource)
  return new TextDecoder().decode(pt)
}

function b64 (bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s)
}

function fromB64 (str: string): Uint8Array {
  const s = atob(str)
  return Uint8Array.from(s, c => c.charCodeAt(0))
}
