/**
 * fetchFeeRateSatsPerKb 回归（mock fetch，不发真实网络请求）：
 *  - 并行拉取所有 broadcaster 的 `GET {base}/policy`，取最先解析成功的一个；
 *  - 成功结果在 TTL 内缓存，重复调用不再打网络；
 *  - 全部失败回退 FALLBACK_RATE_SATS_PER_KB，且失败不缓存（下次重试）。
 *
 * api.ts 有模块级的 60s 缓存，所以每个用例前 `vi.resetModules()` 重新导入，
 * 保证缓存状态互不可见。i18n 在模块加载时碰 document，导入前先补最小壳。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FALLBACK_RATE_SATS_PER_KB } from '../src/shared/fee-rate.ts'
import { broadcasterBases } from '../src/shared/config.ts'

/** mainnet 有 2 个广播器，并行/竞速才可观测；节点 URL 仍从部署配置取。 */
const NETWORK = 'mainnet' as const
const BASES = broadcasterBases(NETWORK)

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('document', {
    documentElement: { lang: 'zh' },
    querySelectorAll: () => []
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

function json (body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

/** ARC policy 体：miningFee 以 satoshis / bytes 表达；bytes=1000 时 satoshis 即 sat/kB。 */
function policy (rateSatPerKb: number): Response {
  return json({ policy: { miningFee: { satoshis: rateSatPerKb, bytes: 1000 } } })
}

async function loadApi (): Promise<typeof import('../src/client/api.ts')> {
  return await import('../src/client/api.ts')
}

describe('fetchFeeRateSatsPerKb', () => {
  it('并行请求所有 broadcaster policy，取最先成功的结果', async () => {
    expect(BASES.length).toBeGreaterThan(1) // 并行语义需要至少两个节点才可观测
    const slowBase = BASES[0]!
    const fastBase = BASES[1]!
    const calls: string[] = []

    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (url === `${slowBase}/policy`) {
        await new Promise(resolve => setTimeout(resolve, 50)) // 慢节点：并行时会被淘汰
        return policy(100)
      }
      if (url === `${fastBase}/policy`) return policy(5)
      throw new Error(`unexpected fetch ${url}`)
    })

    const { fetchFeeRateSatsPerKb } = await loadApi()
    const result = await fetchFeeRateSatsPerKb(NETWORK)

    expect(result).toEqual({ rateSatPerKb: 5, ok: true }) // 50ms 慢节点的 100 不该获胜
    expect(calls.sort()).toEqual(BASES.map(base => `${base}/policy`).sort()) // 两个节点都请求了
  })

  it('TTL 内重复调用命中缓存，不再发请求', async () => {
    const rate = 12
    let fetches = 0
    vi.stubGlobal('fetch', async () => {
      fetches++
      return policy(rate)
    })

    const { fetchFeeRateSatsPerKb } = await loadApi()
    const first = await fetchFeeRateSatsPerKb(NETWORK)
    const second = await fetchFeeRateSatsPerKb(NETWORK)

    expect(first).toEqual({ rateSatPerKb: rate, ok: true })
    expect(second).toEqual(first)
    expect(fetches).toBe(BASES.length) // 第二次调用完全没有触网
  })

  it('全部失败回退静态费率，且失败不缓存', async () => {
    let fetches = 0
    vi.stubGlobal('fetch', async (input: string) => {
      fetches++
      const url = String(input)
      if (url.includes('arcade-us-1')) throw new TypeError('network down') // 网络错
      return json({}, 503) // 另一个节点也失败
    })

    const { fetchFeeRateSatsPerKb } = await loadApi()
    const first = await fetchFeeRateSatsPerKb(NETWORK)
    const afterFirst = fetches
    const second = await fetchFeeRateSatsPerKb(NETWORK)

    expect(first).toEqual({ rateSatPerKb: FALLBACK_RATE_SATS_PER_KB, ok: false })
    expect(second).toEqual(first) // 回退值不被当成可用结果复用
    expect(afterFirst).toBe(BASES.length) // 第一轮每个节点都试过
    expect(fetches).toBe(BASES.length * 2) // 第二轮重新请求，说明失败没有入缓存
  })
})
