/**
 * 文件驱动的管理逻辑（DESIGN §4.3）——线上 SPA 与单文件离线恢复器共用。
 *
 * 这里是纯逻辑：不读 DOM、不发 fetch、不碰 sessionStorage。所有链上能力经
 * 注入的 ChainReader 提供；构造交易只用 src/core/* 的单一来源。
 * 文案用中文，UI 层负责按当前语言包装成双语。
 */

import { P2PKH } from '@bsv/sdk'
import { CAPSULE_FORMAT, combineCapsules, parseCapsule, verifyCapsule, withCapsuleDigest } from '../core/capsule.ts'
import { deriveHoldingKey } from '../core/keys.ts'
import {
  buildManagerFile, MANAGER_FORMAT, parseManagerFile, unsealManagerVmk,
  type ManagerFile
} from '../core/manager.ts'
import type { BsvNetwork } from '../core/network.ts'
import {
  buildCancelTx, buildSpendTx, buildTimelockTx, inspectTx, DEFAULT_FEE_SATS
} from '../core/transactions.ts'
import type { Capsule, CapsuleCheck, Slot } from '../core/types.ts'
import type { ChainReader } from './chain-reader.ts'

/* --------------------------------------------------------------- 手续费 ---- */

/** 重新导出默认手续费，线上 SPA 与离线页共用同一来源（用户可调，默认 500）。 */
export { DEFAULT_FEE_SATS } from '../core/transactions.ts'

/** P2PKH 输出粉尘阈值：低于此值的输出不会被节点接受。 */
export const P2PKH_DUST_SATS = 546

/** 校验结果：ok / invalid（非正整数）/ dust（扣费后输出低于粉尘下限）。 */
export type FeeValidation = 'ok' | 'invalid' | 'dust'

/**
 * 手续费校验（纯函数，线上与离线 UI 共用，可单测）。
 * 必须是正整数；给定 satoshis 时还要求 satoshis - fee >= 546。
 */
export function validateFeeSats (raw: number, satoshis?: number): FeeValidation {
  if (!Number.isSafeInteger(raw) || raw < 1) return 'invalid'
  if (satoshis != null && Number.isFinite(satoshis) && satoshis - raw < P2PKH_DUST_SATS) return 'dust'
  return 'ok'
}

/* ------------------------------------------------------------- 打开文件 ---- */

export type Opened =
  | { kind: 'capsule', capsule: Capsule, check: CapsuleCheck }
  | { kind: 'manager', file: ManagerFile }

/** 按 JSON.format 分派：凭证本地验真 / 管理文件解析；digest 失败抛「文件已损坏」类错误。 */
export async function openFile (text: string): Promise<Opened> {
  let format: unknown
  try {
    format = (JSON.parse(text) as { format?: unknown })?.format
  } catch {
    throw new Error('不是合法的 JSON 文件')
  }

  if (format === CAPSULE_FORMAT) {
    const capsule = parseCapsule(text)
    return { kind: 'capsule', capsule, check: await verifyCapsule(capsule) }
  }
  if (format === MANAGER_FORMAT) {
    return { kind: 'manager', file: await parseManagerFile(text) }
  }
  throw new Error(`不支持的文件格式：${String(format ?? '缺少 format')}`)
}

/* ------------------------------------------------------------- 链上状态 ---- */

export type OnChainStatus = 'pending' | 'locked' | 'matured' | 'unbroadcast' | 'spent' | 'invalid' | 'unknown'

export interface OnChainState {
  status: OnChainStatus
  confirmations: number
  sourceTxid: string
  timelockTxid: string
  note: string
}

/**
 * 由 ChainReader 驱动的五态 + 不可用态。
 *
 * 顺序：查询不可用 → unknown；未上链/0 确认 → pending；已确认未到期 → locked；
 * 已到期且时间锁交易上链 → matured；已到期但时间锁交易不在链上 → 再查入金输出：
 * 确认已花 → spent（撤回/改期）；仍在/查不到 → unbroadcast（还没人广播，
 * 钱大概率还在保管地址，需复制原文自行广播）。绝不把「没广播」误报成「失效」。
 * 到期判断的时钟由调用方注入（`opts.now`，在线传入共识时钟 MTP），缺省回退本机时钟；
 * 共享代码保持网络纯净，不自己取 MTP。
 */
export async function readOnChain (
  capsule: Capsule,
  reader: ChainReader,
  opts?: { now?: number }
): Promise<OnChainState> {
  if (capsule.slots.length > 1) throw new Error('v1 只支持单期：slots 长度不能超过 1')
  const slot = capsule.slots[0]
  if (slot == null) {
    return { status: 'invalid', confirmations: 0, sourceTxid: '', timelockTxid: '', note: '凭证没有分期，无法核验链上状态' }
  }
  const sourceTxid = slot.timelockTx.sourceTxid
  const timelockTxid = slot.timelockTx.txid

  const source = await reader.tx(sourceTxid)
  if (source == null) {
    return { status: 'unknown', confirmations: 0, sourceTxid, timelockTxid, note: '链上查询不可用，暂时无法判断入金状态' }
  }
  if (!source.found) {
    return { status: 'pending', confirmations: 0, sourceTxid, timelockTxid, note: '入金交易尚未上链，请稍后再查' }
  }
  if (source.confirmations < 1) {
    return { status: 'pending', confirmations: source.confirmations, sourceTxid, timelockTxid, note: '入金已进入内存池，等待第一个确认' }
  }

  const timelock = await reader.tx(timelockTxid)
  if (timelock?.found === true && timelock.confirmations >= 1) {
    return { status: 'matured', confirmations: timelock.confirmations, sourceTxid, timelockTxid, note: '时间锁交易已上链，可以领取' }
  }

  const now = opts?.now ?? Math.floor(Date.now() / 1000)
  if (now < slot.lockTime) {
    const days = Math.ceil((slot.lockTime - now) / 86_400)
    return { status: 'locked', confirmations: source.confirmations, sourceTxid, timelockTxid, note: `已锁定生效，距解锁约 ${days} 天` }
  }
  if (timelock == null || timelock.found === false) {
    // 到期且时间锁未上链有两种可能：没人广播（钱还在），或已被撤回/改期（UTXO 已花）。
    // 不能靠猜——优先查入金输出；查不到就如实说未广播，不谎称失效。
    const spent = reader.utxoSpent != null
      ? await reader.utxoSpent(slot.holdingAddress, sourceTxid, slot.timelockTx.sourceVout)
      : null
    if (spent === true) {
      return { status: 'spent', confirmations: source.confirmations, sourceTxid, timelockTxid, note: '已到期，入金 UTXO 已被撤回或改期交易花掉，原凭证失效' }
    }
    const note = spent === false
      ? '已到期，时间锁交易还没广播，入金 UTXO 仍在保管地址——复制已签名原文自行广播即可'
      : '已到期，时间锁交易未上链，且暂时无法确认入金 UTXO 是否已被花费——请复制原文自行广播，节点会拒绝无效交易'
    return { status: 'unbroadcast', confirmations: source.confirmations, sourceTxid, timelockTxid, note }
  }
  return { status: 'matured', confirmations: timelock.confirmations, sourceTxid, timelockTxid, note: '已到期，时间锁交易等待确认' }
}

/* ------------------------------------------------------------- 交易构造 ---- */

export interface BuiltTx {
  txid: string
  rawHex: string
  /** 可选：签名时生成的 BRC-30 扩展格式原文，供 ARC 优先广播；老文件缺失仍合法。 */
  efHex?: string
}

function firstSlot (file: ManagerFile): Slot {
  const slot = file.slots[0]
  if (slot == null) throw new Error('管理文件没有分期，无法构造交易')
  return slot
}

function sourceHexOf (file: ManagerFile, slot: Slot): string {
  const hex = file.sourceTxs[slot.slotId]
  if (typeof hex !== 'string' || hex === '') {
    throw new Error(`管理文件缺少分期 ${slot.slotId} 的入金交易原文`)
  }
  return hex
}

/** 校验 VMK 派生的保管地址与文件声明一致（失败关闭：口令/文件不匹配）。 */
async function holdingKeyOf (file: ManagerFile, managerPass: string, network: BsvNetwork) {
  const vmk = await unsealManagerVmk(file, managerPass)
  if (vmk == null) throw new Error('管理口令错误或管理文件已损坏，无法解开保管密钥')
  const slot = firstSlot(file)
  const key = await deriveHoldingKey(vmk, slot.slotId)
  const derived = key.toAddress(network)
  if (derived !== slot.holdingAddress) {
    throw new Error(`保管地址不匹配：派生 ${derived}，文件声明 ${slot.holdingAddress}（请检查网络与文件是否一致）`)
  }
  return { vmk, slot, key }
}

/**
 * 只校验管理口令（解封 VMK 并核对派生地址），不构造交易。
 * 供 UI 先「解锁管理权限」再展示撤回/改期，避免把口令校验和破坏性操作混在一起。
 */
export async function verifyManagerPassphrase (
  file: ManagerFile,
  managerPass: string,
  network: BsvNetwork
): Promise<boolean> {
  try {
    await holdingKeyOf(file, managerPass, network)
    return true
  } catch {
    return false
  }
}

/** 撤回：把保管 UTXO 立即付给任意回款地址。feeSats 省略时沿用默认 500。 */
export async function buildWithdraw (
  file: ManagerFile,
  managerPass: string,
  returnAddress: string,
  network: BsvNetwork,
  feeSats: number = DEFAULT_FEE_SATS
): Promise<BuiltTx> {
  if (file.slots.length > 1) throw new Error('v1 只支持单期：slots 长度不能超过 1')
  const { slot, key } = await holdingKeyOf(file, managerPass, network)
  // 留空即退回保管地址（UI 承诺过这条，逻辑必须兑现，不能把空字符串塞给 P2PKH）。
  const target = returnAddress.trim() === '' ? slot.holdingAddress : returnAddress.trim()
  const tx = await buildCancelTx({
    holdingKey: key,
    sourceTxHex: sourceHexOf(file, slot),
    sourceVout: slot.timelockTx.sourceVout,
    satoshis: slot.satoshis,
    returnAddress: target,
    fee: feeSats
  })
  return { txid: tx.id('hex'), rawHex: tx.toHex(), efHex: tx.toHexEF() }
}

export interface RescheduleResult {
  cancel: BuiltTx
  lock: BuiltTx
  capsules: Capsule[]
  manager: ManagerFile
}

/**
 * 硬改期 = 撤回 + 重立（CONTRIBUTING.md 约束 12，没有软改期）。
 *
 * 用同一 VMK 把旧保管 UTXO 退回保管地址（TX_cancel），以该输出为新源按新日期
 * 签 TX_lock；再用管理文件里的 encryptedShares 重出 N 份凭证（受益人口令不变），
 * 并把新 manager 的 sourceTxs 指向 cancel 原文。旧凭证随 TX_cancel 上链而作废。
 *
 */
export async function buildReschedule (
  file: ManagerFile,
  managerPass: string,
  newLockTime: number,
  network: BsvNetwork,
  /** 撤回交易费（即播，各扣一次）——默认 500，省略时沿用默认值。 */
  cancelFeeSats: number = DEFAULT_FEE_SATS,
  /** 新时间锁费（远期）——默认 500，省略时沿用默认值。两费可不同。 */
  lockFeeSats: number = DEFAULT_FEE_SATS
): Promise<RescheduleResult> {
  if (file.slots.length > 1) throw new Error('v1 只支持单期：slots 长度不能超过 1')
  const { vmk, slot, key } = await holdingKeyOf(file, managerPass, network)
  const sealed = file.encryptedShares

  // 1) 撤回：旧保管 UTXO → 保管地址本身（新 UTXO）。
  const cancel = await buildCancelTx({
    holdingKey: key,
    sourceTxHex: sourceHexOf(file, slot),
    sourceVout: slot.timelockTx.sourceVout,
    satoshis: slot.satoshis,
    returnAddress: slot.holdingAddress,
    fee: cancelFeeSats
  })
  const cancelHex = cancel.toHex()

  // 2) 找到 cancel 付给保管地址的输出，作为新时间锁的输入。
  const expectedScript = new P2PKH().lock(slot.holdingAddress).toHex()
  const cancelInfo = inspectTx(cancelHex)
  const vout = cancelInfo.outputs.findIndex(o => o.lockingScript === expectedScript)
  if (vout < 0) throw new Error('撤回交易中没有付给保管地址的输出，无法改期')
  const satoshis = cancelInfo.outputs[vout]!.satoshis

  // 3) 按新日期重签 TX_lock（sequence 固定 1）。
  const lock = await buildTimelockTx({
    holdingKey: key,
    sourceTxHex: cancelHex,
    sourceVout: vout,
    satoshis,
    beneficiaryAddress: slot.beneficiaryAddress,
    lockTime: newLockTime,
    sequence: 1,
    fee: lockFeeSats
  })
  const lockHex = lock.toHex()

  const newSlot: Slot = {
    ...slot,
    lockTime: newLockTime,
    sequence: 1,
    timelockTx: {
      sourceTxid: cancel.id('hex'),
      sourceVout: vout,
      rawTxHex: lockHex,
      txid: lock.id('hex'),
      efHex: lock.toHexEF()
    }
  }

  // 4) 用 sealed 分片重出凭证：口令不变（sealed 逐字节复用）。
  const capsules: Capsule[] = await Promise.all(sealed.map((encryptedShare, index) => withCapsuleDigest({
    format: CAPSULE_FORMAT,
    trustId: file.trustId,
    title: file.title,
    createdAt: file.createdAt,
    scheme: { ...file.scheme, shareIndex: index + 1 },
    slots: [newSlot],
    keyMaterial: { encryptedShare }
  })))

  // 5) 新管理文件：同一 VMK + 同一 sealed 副本，sourceTxs 指向 cancel 原文。
  const manager = await buildManagerFile({
    vmk,
    managerPassphrase: managerPass,
    trustId: file.trustId,
    title: file.title,
    createdAt: file.createdAt,
    scheme: file.scheme,
    slots: [newSlot],
    sourceTxs: { [slot.slotId]: cancelHex },
    encryptedShares: sealed
  })

  return {
    cancel: { txid: cancel.id('hex'), rawHex: cancelHex, efHex: cancel.toHexEF() },
    lock: { txid: lock.id('hex'), rawHex: lockHex, efHex: lock.toHexEF() },
    capsules,
    manager
  }
}

/** 领取：拼合口令还原受益私钥，把时间锁输出扣费后平分到指定地址。feeSats 省略时沿用默认 500。 */
export async function buildClaim (
  capsules: Capsule[],
  passphrases: string[],
  addresses: string[],
  network: BsvNetwork,
  feeSats: number = DEFAULT_FEE_SATS
): Promise<BuiltTx> {
  if (capsules.length === 0) throw new Error('没有可领取的凭证')
  if (capsules.some(c => c.slots.length > 1)) throw new Error('v1 只支持单期：slots 长度不能超过 1')
  if (addresses.length === 0) throw new Error('请填写至少一个领取地址')
  const key = await combineCapsules(capsules, passphrases)
  const slot = capsules[0]!.slots[0]
  if (slot == null) throw new Error('凭证没有分期，无法领取')

  const info = inspectTx(slot.timelockTx.rawTxHex)
  // 要花的是时间锁交易里付给受益人的那个输出；按脚本定位，不用硬编码 vout 0，
  // 更不能用 slot.timelockTx.sourceVout —— 那是「入金交易」的 vout（可能不是 0）。
  const expectedScript = new P2PKH().lock(slot.beneficiaryAddress).toHex()
  const vout = info.outputs.findIndex(o => o.lockingScript === expectedScript)
  if (vout < 0) throw new Error('时间锁交易中没有付给受益人地址的输出，无法领取')
  const available = info.outputs[vout]!.satoshis
  if (!Number.isSafeInteger(available) || available <= feeSats) {
    throw new Error(`${network} 时间锁输出金额不足以支付手续费，无法领取`)
  }
  const spendable = available - feeSats
  const per = Math.floor(spendable / addresses.length)
  if (per < 1) throw new Error('领取地址过多，平分后每份金额不足 1 satoshi')

  // 余数归最后一份，保证输出总和恰好等于 spendable（buildSpendTx 会校验）。
  const outputs = addresses.map((address, index) => ({
    address,
    satoshis: index === addresses.length - 1 ? spendable - per * (addresses.length - 1) : per
  }))

  const tx = await buildSpendTx({
    beneficiaryKey: key,
    sourceTxHex: slot.timelockTx.rawTxHex,
    sourceVout: vout,
    satoshis: available,
    outputs,
    fee: feeSats
  })
  return { txid: tx.id('hex'), rawHex: tx.toHex(), efHex: tx.toHexEF() }
}

/* ------------------------------------------------------------- 下载辅助 ---- */

/** 让 UI 一键落地文件（Blob + <a download>）；仅在浏览器调用。 */
export function downloadText (filename: string, text: string): void {
  const blob = new Blob([text], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
