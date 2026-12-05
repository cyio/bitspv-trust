/**
 * 网络自适应（DESIGN §3.3）。
 *
 * 在线从部署配置（src/shared/config.ts）取 network，离线按地址前缀推断：
 * BSV 测试网 P2PKH 地址以 m / n 开头（主网以 1 / 3 开头）。
 * 这是 core 的唯一网络判定来源，client / offline 共用。
 */

export type BsvNetwork = 'mainnet' | 'testnet'

/** 按地址前缀推断网络：/^[mn]/ → testnet，其余 → mainnet。 */
export function networkOfAddress (addr: string): BsvNetwork {
  return /^[mn]/.test(addr) ? 'testnet' : 'mainnet'
}

/** 从健康/配置响应取网络：仅显式 'testnet' 视为测试网，其余（含 null）回落 mainnet。 */
export function networkFromHealth (h: { network?: string } | null): BsvNetwork {
  return h?.network === 'testnet' ? 'testnet' : 'mainnet'
}
