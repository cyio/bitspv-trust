/**
 * 文件完整性摘要（v1 必填字段 `digest`）。
 *
 * 定义：把「去掉 digest 字段后的整个文件对象」JSON.stringify，再对得到的 UTF-8
 * 字节做 SHA-256（WebCrypto `crypto.subtle.digest`），hex 加 `sha256:` 前缀。
 * 文件由本仓代码序列化/解析，键序往返稳定；手改键序导致 digest 告警是期望行为。
 *
 * 线上 SPA 与单文件离线页共用这一份实现；测试也复用这里的函数，不另写 sha256。
 */

export const DIGEST_PREFIX = 'sha256:' as const

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/

function toHex (bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * 计算文件对象的 digest。先删掉 digest 字段（若已存在）再 stringify，
 * 因此「写入前算一次」与「解析后复算」得到同一个值。
 */
export async function computeFileDigest (value: object): Promise<string> {
  const copy = { ...(value as Record<string, unknown>) }
  delete copy.digest
  const json = JSON.stringify(copy)
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(json))
  return DIGEST_PREFIX + toHex(new Uint8Array(hash))
}

/** 给文件对象写入 digest（digest 落在键序末尾，复算时会被剔除，不影响结果）。 */
export async function withDigest<T extends object> (value: T): Promise<T & { digest: string }> {
  const digest = await computeFileDigest(value)
  return { ...value, digest }
}

/**
 * 校验文件对象的 digest。返回 null 表示通过；否则返回「文件已损坏」类错误串。
 * 缺 digest / 格式不对也按损坏处理（v1 必填）。
 */
export async function digestErrorOf (value: object): Promise<string | null> {
  const raw = (value as { digest?: unknown }).digest
  if (typeof raw !== 'string' || !DIGEST_RE.test(raw)) {
    return '缺少有效的 digest 字段（v1 必填）：文件已损坏或不完整，请重新下载原始文件'
  }
  const expected = await computeFileDigest(value)
  if (expected !== raw) {
    return 'digest 校验失败：文件已损坏或不完整，请重新下载原始文件'
  }
  return null
}
