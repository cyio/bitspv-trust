/**
 * 链上读取边界（DESIGN §4.3）。
 *
 * `src/shared/manage.ts` 的全部链上交互都经这个接口注入：
 *   - 在线客户端 = 浏览器直连公开接口 WhatsOnChain / BananaBlocks（src/client/chain-reader.ts）
 *   - 离线恢复器 = 全部不可用，展示原文供用户自行广播（src/offline/chain-reader.ts）
 *
 * 这里只有类型、没有实现，因此可被核心逻辑与离线页安全引用（零 DOM 依赖）。
 */

import type { BsvNetwork } from '../core/network.ts'

export interface ChainReader {
  /** 部署配置的网络（在线）；离线返回 null。 */
  health(): Promise<{ network: BsvNetwork } | null>
  /** 公开接口查确认；查不到或失败返回 null。 */
  tx(txid: string): Promise<{ found: boolean, confirmations: number } | null>
  /**
   * 查询入金输出是否已被花费（仅在线有意义）；不可用返回 null。
   * 可选：离线恢复器与测试替身无需实现，缺失时上层按“无法确认”处理。
   */
  utxoSpent?(address: string, txid: string, vout: number): Promise<boolean | null>
  /**
   * 公开接口广播；失败返回 { ok: false }，不抛错（调用方决定如何提示）。
   * status 可选：'pending' = 已提交但链上未确认，绝不可当成成功。
   */
  broadcast(rawTxHex: string, efHex?: string): Promise<{ ok: boolean, txid?: string, status?: 'seen' | 'mined' | 'pending' }>
}
