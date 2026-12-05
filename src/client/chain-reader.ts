/**
 * 在线 ChainReader：经 api.ts 直连公开区块链接口（无自有 Worker）。
 *
 * 所有失败都被吞成“不可用”值（null / { ok: false }），让上层 manage.ts 能
 * 统一处理在线/离线差异，而不是把网络异常冒泡到 UI。
 */

import { networkFromHealth, type BsvNetwork } from '../core/network.ts'
import type { ChainReader } from '../shared/chain-reader.ts'
import { broadcast, chainTx, chainUtxoSpent, health as apiHealth } from './api.ts'

export function createOnlineChainReader (): ChainReader {
  return {
    async health (): Promise<{ network: BsvNetwork } | null> {
      try {
        const result = await apiHealth()
        if (result?.ok !== true) return null
        return { network: networkFromHealth(result) }
      } catch {
        return null
      }
    },

    async tx (txid: string): Promise<{ found: boolean, confirmations: number } | null> {
      try {
        const result = await chainTx(txid)
        return {
          found: result.found === true,
          confirmations: Number.isFinite(result.confirmations) ? result.confirmations : 0
        }
      } catch {
        return null
      }
    },

    async utxoSpent (address: string, txid: string, vout: number): Promise<boolean | null> {
      try {
        return await chainUtxoSpent(address, txid, vout)
      } catch {
        return null
      }
    },

    async broadcast (rawTxHex: string, efHex?: string): Promise<{ ok: boolean, txid?: string, status?: 'seen' | 'mined' | 'pending' }> {
      try {
        const result = await broadcast(rawTxHex, efHex)
        return result.ok === true
          ? {
              ok: true,
              ...(result.txid != null ? { txid: result.txid } : {}),
              ...(result.status != null ? { status: result.status } : {})
            }
          : { ok: false }
      } catch {
        return { ok: false }
      }
    }
  }
}
