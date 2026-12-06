/**
 * chainMTP 与广播前预检回归（mock fetch，不发真实网络请求）：
 *  - 主源 BananaBlocks `GET /blocks?limit=11` → 11 个 time 排序后的中位数；
 *  - 主源失败 → WhatsOnChain `GET /block/headers?limit=1` 的 mediantime；
 *  - 双失败 → null（绝不 throw）；成功结果 120s 内缓存，失败不缓存；
 *  - guardBroadcastByMtp：MTP 未越过 lockTime 时不发广播请求、返回 notFinal 文案。
 *
 * api.ts 有模块级缓存，每个用例前 `vi.resetModules()` 重新导入，缓存互不可见。
 * i18n 在模块加载时碰 document，导入前先补最小壳。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { broadcasterBases } from '../src/shared/config.ts'

const NETWORK = 'mainnet' as const
/** 11 个块时间戳（新→旧乱序），排序后 index 5 = 1796518822（与实测同秒一致）。 */
const BLOCK_TIMES = [
  1_796_518_822, 1_796_518_800, 1_796_518_850, 1_796_518_810, 1_796_518_830,
  1_796_518_790, 1_796_518_840, 1_796_518_860, 1_796_518_780, 1_796_518_870,
  1_796_518_770
]
const MEDIAN = 1_796_518_822

let BLOCKS_URL: string
let HEADERS_URL: string

beforeEach(async () => {
  vi.resetModules()
  vi.stubGlobal('document', {
    documentElement: { lang: 'zh' },
    querySelectorAll: () => []
  })
  const { bananaBlocksBase, WOC_SEGMENT } = await import('../src/client/api.ts')
  BLOCKS_URL = `${bananaBlocksBase(NETWORK)}/blocks?limit=11`
  HEADERS_URL = `https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[NETWORK]}/block/headers?limit=1`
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

async function loadApi (): Promise<typeof import('../src/client/api.ts')> {
  return await import('../src/client/api.ts')
}

describe('chainMTP', () => {
  it('Banana 11 块时间戳 → 排序后中位数', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (url === BLOCKS_URL) {
        // 新→旧；带 height，形状与实测一致（裸数组）。
        return json(BLOCK_TIMES.map((time, i) => ({ height: 900_000 - i, time })))
      }
      throw new Error(`unexpected fetch ${url}`)
    })

    const { chainMTP } = await loadApi()
    const mtp = await chainMTP(NETWORK)

    expect(mtp).toBe(MEDIAN)
    expect(calls).toEqual([BLOCKS_URL])
  })

  it('Banana 失败 → WOC block headers 的 mediantime', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (url === BLOCKS_URL) return new Response('', { status: 500 })
      if (url === HEADERS_URL) return json([{ height: 900_000, mediantime: MEDIAN }])
      throw new Error(`unexpected fetch ${url}`)
    })

    const { chainMTP } = await loadApi()
    const mtp = await chainMTP(NETWORK)

    expect(mtp).toBe(MEDIAN)
    expect(calls).toContain(HEADERS_URL)
  })

  it('双源都失败 → null（不 throw）', async () => {
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      if (url === BLOCKS_URL) throw new TypeError('network down')
      return json({}, 503)
    })

    const { chainMTP } = await loadApi()
    await expect(chainMTP(NETWORK)).resolves.toBeNull()
  })

  it('120s 内重复调用命中缓存，不再发请求', async () => {
    let fetches = 0
    vi.stubGlobal('fetch', async (input: string) => {
      fetches++
      if (String(input) === BLOCKS_URL) return json(BLOCK_TIMES.map((time, i) => ({ height: 900_000 - i, time })))
      throw new Error('unexpected fetch')
    })

    const { chainMTP } = await loadApi()
    const first = await chainMTP(NETWORK)
    const second = await chainMTP(NETWORK)

    expect(first).toBe(MEDIAN)
    expect(second).toBe(first)
    expect(fetches).toBe(1) // 第二次命中缓存
  })

  it('失败不缓存：下次重新请求', async () => {
    let fetches = 0
    vi.stubGlobal('fetch', async () => {
      fetches++
      throw new TypeError('network down')
    })

    const { chainMTP } = await loadApi()
    await expect(chainMTP(NETWORK)).resolves.toBeNull()
    await expect(chainMTP(NETWORK)).resolves.toBeNull()
    expect(fetches).toBe(2 * 2) // 两轮各试主源 + 兜底
  })
})

describe('guardBroadcastByMtp', () => {
  it('MTP 未越过 lockTime → 不发广播请求，返回 notFinal 文案', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (url === BLOCKS_URL) return json(BLOCK_TIMES.map((time, i) => ({ height: 900_000 - i, time })))
      throw new Error(`unexpected fetch ${url}`)
    })

    const { guardBroadcastByMtp } = await loadApi()
    const guard = await guardBroadcastByMtp(MEDIAN + 600) // MTP 还差 10 分钟

    expect(guard.blocked).toBe(true)
    expect(guard.message).toContain('MTP')
    // 只读了共识时钟，没有任何广播端点被请求。
    expect(calls.every(url => url.includes('/blocks'))).toBe(true)
    expect(calls.some(url => broadcasterBases(NETWORK).some(base => url.startsWith(base)))).toBe(false)
    expect(calls.some(url => url.includes('/tx/raw'))).toBe(false)
  })

  it('MTP 已越过 lockTime → 不拦截', async () => {
    vi.stubGlobal('fetch', async (input: string) => {
      if (String(input) === BLOCKS_URL) return json(BLOCK_TIMES.map((time, i) => ({ height: 900_000 - i, time })))
      throw new Error('unexpected fetch')
    })

    const { guardBroadcastByMtp } = await loadApi()
    await expect(guardBroadcastByMtp(MEDIAN - 600)).resolves.toEqual({ blocked: false })
  })
})
