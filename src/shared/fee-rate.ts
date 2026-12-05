/**
 * 手续费估算（纯函数，CONTRIBUTING.md 约束 5/6）。
 *
 * 这里只放无副作用的计算：不 fetch、不碰 DOM、不读网络配置，线上 SPA 与单文件
 * 离线页都能 import。网络请求放 src/client/api.ts，离线页取不到费率时如实降级。
 *
 * 尺寸/费用公式（标准 P2PKH 输入输出估算）：
 *   bytes = inputs*148 + outputs*34 + 10
 *   fee   = ceil(bytes * rate / 1000)
 */

/** 广播器 policy 不可达时的静态兜底费率（sat/kB）。 */
export const FALLBACK_RATE_SATS_PER_KB = 1.0011

/** 远期交易（创建 / 改期新锁）的十年余量下限（sats）。 */
export const LONG_HORIZAN_FLOOR_SATS = 500

/** 交易形状：只关心输入输出个数，尺寸按 P2PKH 估算。 */
export interface FeeTemplate {
  inputs: number
  outputs: number
}

/** 尺寸 × 费率估算出手续费（sats）；即播交易用它作默认值。 */
export function estimateTxFeeSats (rateSatPerKb: number, template: FeeTemplate): number {
  const bytes = template.inputs * 148 + template.outputs * 34 + 10
  return Math.ceil(bytes * rateSatPerKb / 1000)
}

/**
 * 远期交易默认费：max(500, 动态估算)。
 * 500 sats 是十年余量下限；当前费率高于它时跟随上调。
 */
export function longHorizonFeeSats (rateSatPerKb: number, template: FeeTemplate): number {
  return Math.max(LONG_HORIZAN_FLOOR_SATS, estimateTxFeeSats(rateSatPerKb, template))
}
