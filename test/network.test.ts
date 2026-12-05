/** 网络自适应（src/core/network.ts）的 golden test。 */

import { describe, expect, it } from 'vitest'
import { networkFromHealth, networkOfAddress } from '../src/core/network.ts'

describe('networkOfAddress', () => {
  it('m / n 前缀 → testnet', () => {
    expect(networkOfAddress('moccvy3DjPnGTmdF1Yg56RNBfSw2bsxrzA')).toBe('testnet')
    expect(networkOfAddress('n2eMqTT929pb1RDNuqEnxdaLau1rxy3noi')).toBe('testnet')
  })

  it('其它前缀（1 / 3 / 空串）→ mainnet', () => {
    expect(networkOfAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpyT')).toBe('mainnet')
    expect(networkOfAddress('3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy')).toBe('mainnet')
    expect(networkOfAddress('')).toBe('mainnet')
  })
})

describe('networkFromHealth', () => {
  it("显式 'testnet' → testnet", () => {
    expect(networkFromHealth({ network: 'testnet' })).toBe('testnet')
  })

  it("'mainnet' / 未知值 / 缺省 / null → mainnet", () => {
    expect(networkFromHealth({ network: 'mainnet' })).toBe('mainnet')
    expect(networkFromHealth({ network: 'regtest' })).toBe('mainnet')
    expect(networkFromHealth({})).toBe('mainnet')
    expect(networkFromHealth(null)).toBe('mainnet')
  })
})
