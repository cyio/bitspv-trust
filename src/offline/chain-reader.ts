/**
 * 离线 ChainReader：单文件恢复器从 file:// 打开，无 Worker 可连（DESIGN §4.3）。
 *
 * 本地验真/拼合/构造交易全部在 core 完成；链上状态一律“不可用”，广播由页面
 * 展示已签原文，让用户自行贴到任意广播器。故这里全部返回不可用值。
 */

import type { BsvNetwork } from '../core/network.ts'
import type { ChainReader } from '../shared/chain-reader.ts'

export function createOfflineChainReader (): ChainReader {
  return {
    async health (): Promise<{ network: BsvNetwork } | null> {
      return null
    },
    async tx (_txid: string): Promise<{ found: boolean, confirmations: number } | null> {
      return null
    },
    async broadcast (_rawTxHex: string, _efHex?: string): Promise<{ ok: boolean, txid?: string }> {
      return { ok: false }
    }
  }
}
