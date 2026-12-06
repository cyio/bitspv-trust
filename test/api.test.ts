/**
 * api.ts 广播链回归：ARC 提交 + 轮询复核 → WhatsOnChain 回落 → chainTx 最终真相。
 * 全程 mock fetch，不发真实网络请求。期望的 ARC 节点 / WoC 路径段 / 轮询次数
 * 一律从被测代码的同一事实源（config.broadcasterBases、api.WOC_SEGMENT、
 * api.STATUS_POLLS）推导，测试断言不另存一份网络常量表。
 */
import { P2PKH, PrivateKey, Transaction } from '@bsv/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'

// i18n 在模块加载时会碰 document；在导入 api.ts 之前先补一个最小壳。
vi.stubGlobal('document', {
  documentElement: { lang: 'zh' },
  querySelectorAll: () => []
})
const { broadcast, chainTx, STATUS_POLLS, WOC_SEGMENT } = await import('../src/client/api.ts')
type ApiError = InstanceType<(typeof import('../src/client/api.ts'))['ApiError']>
const { DEFAULT_NETWORK, broadcasterBases } = await import('../src/shared/config.ts')

afterEach(() => {
  vi.unstubAllGlobals()
})

/** 带 sourceTransaction 的已签名小交易：toHexEF() 才有输入脚本可编码。
 *  txid 由 SDK 本地算出，测试不用依赖广播器回报。 */
const sourceKey = PrivateKey.fromRandom()
const sourceTx = new Transaction()
sourceTx.addOutput({ lockingScript: new P2PKH().lock(sourceKey.toAddress('testnet')), satoshis: 100_000 })
const signedTx = new Transaction()
signedTx.addInput({
  sourceTXID: sourceTx.id('hex'),
  sourceTransaction: sourceTx,
  sourceOutputIndex: 0,
  unlockingScriptTemplate: new P2PKH().unlock(sourceKey)
})
signedTx.addOutput({
  lockingScript: new P2PKH().lock(PrivateKey.fromRandom().toAddress('testnet')),
  satoshis: 99_000
})
await signedTx.sign()
const RAW_HEX = signedTx.toHex()
const EF_HEX = signedTx.toHexEF()
const LOCAL_TXID = signedTx.id('hex')

function json (body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

interface Call {
  url: string
  method: string
  body?: string
  contentType?: string
}

function isArc (url: string): boolean {
  return url.includes('arcade-')
}

describe('broadcast 广播链', () => {
  it('ARC 202 → SEEN_ON_NETWORK → 链上查到 => status seen（不回落 WoC）', async () => {
    const calls: Call[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({
        url,
        method,
        ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        ...(typeof init?.headers === 'object' && init.headers != null
          ? { contentType: (init.headers as Record<string, string>)['Content-Type'] }
          : {})
      })
      if (isArc(url) && method === 'POST') return json({ txStatus: 'RECEIVED' }, 202)
      if (isArc(url)) return json({ txStatus: 'SEEN_ON_NETWORK' })
      return json({ confirmations: 0 })
    })

    const result = await broadcast(RAW_HEX, EF_HEX)

    expect(result).toEqual({ ok: true, txid: LOCAL_TXID, status: 'seen' })
    const arcPost = calls.find(c => isArc(c.url) && c.method === 'POST')
    expect(arcPost?.url).toBe(`${broadcasterBases(DEFAULT_NETWORK)[0]}/tx`)
    expect(arcPost?.contentType).toBe('text/plain')
    expect(arcPost?.body).toBe(EF_HEX) // ARC 只接受 BRC-30 扩展格式
    expect(calls.some(c => c.url.includes('/tx/raw'))).toBe(false) // 已在 ARC 拿到上链证据
  })

  it('ARC 网络失败 → WhatsOnChain /tx/raw 回落 => ok（test 路径段）', async () => {
    const calls: Call[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (isArc(url)) throw new Error('network down')
      if (url.endsWith('/tx/raw')) return json({ txid: LOCAL_TXID })
      return json({}, 404) // 链上还没查到 → pending
    })

    const result = await broadcast(RAW_HEX, EF_HEX)

    expect(result.ok).toBe(true)
    expect(result.txid).toBe(LOCAL_TXID)
    expect(result.status).toBe('pending')
    const arcPost = calls.find(c => isArc(c.url) && c.method === 'POST')
    expect(arcPost?.body).toBe(EF_HEX) // ARC 收到的是 EF
    const woc = calls.find(c => c.url.endsWith('/tx/raw'))
    expect(woc?.url).toBe(`https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[DEFAULT_NETWORK]}/tx/raw`)
    expect(woc?.body).toBe(JSON.stringify({ txhex: RAW_HEX })) // WoC 回落仍发原始 hex
  })

  it('没有 efHex（老文件/入金交易）→ 完全不请求 ARC，直接 WhatsOnChain /tx/raw', async () => {
    const calls: Call[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (url.endsWith('/tx/raw')) return json({ txid: LOCAL_TXID })
      return json({}, 404) // 链上还没查到 → pending
    })

    const result = await broadcast(RAW_HEX)

    expect(result.ok).toBe(true)
    expect(result.txid).toBe(LOCAL_TXID)
    expect(result.status).toBe('pending')
    expect(calls.some(c => isArc(c.url))).toBe(false) // 发原始 hex 给 ARC 必失败，省掉无效请求
    const woc = calls.find(c => c.url.endsWith('/tx/raw'))
    expect(woc?.body).toBe(JSON.stringify({ txhex: RAW_HEX }))
  })

  it('ARC 显式 REJECTED => 抛 ERR_TX_REJECTED，不回落', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      if (isArc(url) && init?.method === 'POST') return json({ txStatus: 'REJECTED' }, 400)
      throw new Error('unexpected fetch')
    })

    await expect(broadcast(RAW_HEX, EF_HEX)).rejects.toMatchObject({ code: 'ERR_TX_REJECTED' })
    expect(urls.every(isArc)).toBe(true)
  })

  it('ARC 报 MTP 未越过 => 抛可重试的 ERR_TX_NOT_FINAL，不回落', async () => {
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      if (isArc(url) && init?.method === 'POST') {
        return new Response(JSON.stringify({
          detail: 'transaction is not final: nLockTime 1796515200 is a timestamp and the chain\'s median-time-past must exceed it before broadcast'
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      throw new Error('unexpected fetch')
    })

    const error = await broadcast(RAW_HEX, EF_HEX).then(() => null, err => err as ApiError)
    expect(error?.code).toBe('ERR_TX_NOT_FINAL')
    expect(error?.message).toContain('MTP')
  })

  it('Banana /tx/broadcast accepted + QUEUED => submitted，随后照常打 WoC 兜底', async () => {
    const calls: Call[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      calls.push({ url, method, ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (url.endsWith('/tx/broadcast')) {
        return json({ txStatus: 'QUEUED', accepted: true, txid: LOCAL_TXID })
      }
      if (url.endsWith('/tx/raw')) return json({ txid: LOCAL_TXID })
      return json({}, 404) // chainTx 两家都说没有 → pending
    })

    const result = await broadcast(RAW_HEX)

    expect(result.ok).toBe(true)
    expect(result.status).toBe('pending')
    const banana = calls.find(c => c.url.endsWith('/tx/broadcast'))
    expect(banana?.url).toBe(`https://bananablocks.com/api/v1/tx/broadcast`)
    expect(banana?.body).toBe(JSON.stringify({ rawtx: RAW_HEX }))
    expect(calls.some(c => c.url.endsWith('/tx/raw'))).toBe(true) // QUEUED 不算上链，WoC 兜底照打
  })

  it('Banana /tx/broadcast 200 SEEN_ON_NETWORK => seen，不再打 WoC', async () => {
    const calls: Call[] = []
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, method: init?.method ?? 'GET' })
      if (url.endsWith('/tx/broadcast')) return json({ txStatus: 'SEEN_ON_NETWORK', accepted: true })
      if (url.includes('/tx/')) return json({ confirmations: 0 })
      throw new Error(`unexpected fetch: ${url}`)
    })

    const result = await broadcast(RAW_HEX)

    expect(result).toEqual({ ok: true, txid: LOCAL_TXID, status: 'seen' })
    expect(calls.some(c => c.url.endsWith('/tx/raw'))).toBe(false)
  })

  it('Banana /tx/broadcast 502（服务侧中继问题）=> 继续打 WoC', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (url.endsWith('/tx/broadcast')) return new Response('relay unavailable', { status: 502 })
      if (url.endsWith('/tx/raw')) return json({ txid: LOCAL_TXID })
      return json({}, 404)
    })

    const result = await broadcast(RAW_HEX)

    expect(result.ok).toBe(true)
    expect(calls).toContain(`https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[DEFAULT_NETWORK]}/tx/raw`)
  })

  it('WoC 400 带节点判词 => 消息带出 "Missing inputs"，不静默吞掉', async () => {
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      if (url.endsWith('/tx/broadcast')) return new Response('relay down', { status: 503 })
      if (url.endsWith('/tx/raw')) return new Response('Missing inputs', { status: 400 })
      return json({}, 404) // 链上也没有 → 把 400 判词报出来
    })

    const error = await broadcast(RAW_HEX).then(() => null, err => err as ApiError)
    expect(error?.code).toBe('ERR_BROADCAST_FAILED')
    expect(error?.message).toContain('Missing inputs')
  })

  it('只有提交回执、轮询无证据、链上查不到 => status pending', async () => {
    let polls = 0
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (isArc(url) && method === 'POST') return json({ txStatus: 'PENDING_RETRY' }, 202)
      if (isArc(url)) { polls++; return json({ txStatus: 'PENDING_RETRY' }) }
      if (url.endsWith('/tx/raw')) return json({ txid: 'woc-only-txid' })
      return json({}, 404)
    })

    const result = await broadcast(RAW_HEX, EF_HEX)

    expect(result.ok).toBe(true)
    expect(result.txid).toBe(LOCAL_TXID) // 本地算出的优先于广播器回报
    expect(result.status).toBe('pending')
    expect(polls).toBe(broadcasterBases(DEFAULT_NETWORK).length * STATUS_POLLS) // 每个 ARC 节点最多 3 次，1s 间隔
  })
})

describe('chainTx 读取回退', () => {
  it('主源 404 不短路：回退源 200（带 blockhash）=> found:true，走的是回退', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith('https://bananablocks.com/')) return new Response('', { status: 404 })
      return json({ txid: LOCAL_TXID, blockhash: 'b'.repeat(64), blocktime: 1_796_515_200 })
    })

    const result = await chainTx(LOCAL_TXID)

    expect(result.found).toBe(true)
    expect(result.blockhash).toBe('b'.repeat(64))
    expect(result.confirmations).toBe(1) // 没有 confirmations 字段但有 blockhash，按 1 算
    expect(calls[0]).toBe(`https://bananablocks.com/api/v1/tx/${LOCAL_TXID}`)
    expect(calls[1]).toBe(`https://api.whatsonchain.com/v1/bsv/${WOC_SEGMENT[DEFAULT_NETWORK]}/tx/${LOCAL_TXID}`)
  })

  it('两家都 404 => found:false（只有全部 provider 都说没有才算链上没有）', async () => {
    const calls: string[] = []
    vi.stubGlobal('fetch', async (input: string) => {
      calls.push(String(input))
      return new Response('', { status: 404 })
    })

    const result = await chainTx(LOCAL_TXID)

    expect(result).toEqual({ txid: LOCAL_TXID, found: false, confirmations: 0 })
    expect(calls).toHaveLength(2) // 两家都问过
  })
})
