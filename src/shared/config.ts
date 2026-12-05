import type { BsvNetwork } from '../core/network.ts'

/** 部署配置：本实例部署在主网。本地冒烟已通过（2026-12-05 切网流程）；改回测试网时改这里并重新构建（不是运行时硬编码逻辑）。 */
export const DEFAULT_NETWORK: BsvNetwork = 'mainnet'

/** 新建安排的默认金额（BSV）。 */
export const DEFAULT_AMOUNT_BSV = '0.0001'

/** 测试网默认解锁时间（分钟）——方便快速走完锁定 → 领取 → 广播全流程。 */
export const TESTNET_UNLOCK_MINUTES = 30

/**
 * 公开 ARC 广播器 base（浏览器直连；CORS 已实测允许 POST text/plain）。
 * 主网 us-1 → eu-1 依次尝试；测试网走 v2 us-1。ap-1 本机 NXDOMAIN，故意不列。
 * 这是部署配置，不是逻辑分支——迁网时改这里并重新构建。
 */
const BROADCASTER_BASES: Record<BsvNetwork, string[]> = {
  mainnet: [
    'https://arcade-us-1.bsvblockchain.tech',
    'https://arcade-eu-1.bsvblockchain.tech'
  ],
  testnet: [
    'https://arcade-v2-testnet-us-1.bsvblockchain.tech'
  ]
}

/** 按部署网络取广播器顺序；返回副本，调用方改不到配置。 */
export function broadcasterBases (network: BsvNetwork = DEFAULT_NETWORK): string[] {
  return [...BROADCASTER_BASES[network]]
}
