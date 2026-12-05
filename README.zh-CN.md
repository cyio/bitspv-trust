> **语言 / Language:** [简体中文](README.zh-CN.md) · [English](README.md)

# BitSPV Trust (v1 · Local-First · 零服务端)

零服务端的时间锁资金安排：设立人存一笔钱、定个日子；到期前可撤回或改期，到期后资金按约定交到受益人地址。底层用标准 P2PKH 地址 + 交易级 `nLockTime + nSequence` + 链下私钥分片。**付费当场生成文件；浏览器直连公开免费接口；谁受益谁广播。**

## 核心性质

- **文件是唯一产品**：`.trust.json`（受益人凭证）与 `trust-manager.json`（设立人管理文件）自包含。平台消失 10 年后，凭文件仍可验真、落袋、拼合、领取、撤回、改期。
- **零服务端**：没有 Worker、R2、DO、Cron、账号、代播队列。前端是纯静态资产；链上只读直连公开免费接口（BananaBlocks → WhatsOnChain 回退），广播先试公开 ARC 节点、再回落 WhatsOnChain。浏览器不向任何自有服务器发请求。
- **谁受益谁广播**：到期后受益人在网页点「广播」，或复制 `rawTxHex` 去任意区块浏览器/钱包广播。**不承诺代播、不承诺提醒**——跨十年唯一可靠的是利益相关方本人 + 公开链上接口。
- **30 秒交付**：钱包支付返回交易原文后，浏览器本地立即签出 `TX_lock` 并下载全部文件；区块确认数只是页面徽章，不阻塞交付。
- **零知识密钥**：1-of-1 直持完整私钥；2-of-2 / 2-of-3 用 `@bsv/sdk` 原生 Shamir。私钥、分片、VMK 只在本地生成与使用。
- **领取中立**：出口地址由受益人届时提供，不绑定任何具体钱包。

## 需要你接受的风险

- **文件就是钱。** 没有账号、没有服务端副本、没有找回渠道。文件与口令都丢了，资金就一直锁在链上。两类文件要分别备份。
- **口令无法重置。** 没有找回路径，也没有任何一方能重新签发。
- **到期后要有人广播。** 工具不代播、不提醒。请提前告诉受益人做什么、什么时候做。
- **公开接口可能不可用。** 只读与广播都经第三方服务。链上状态是唯一真相；页面只报告能核实的部分，核实不了就如实说。
- **无担保。** 软件按「现状」提供，不附带任何形式的担保，见 `LICENSE`。

## 环境要求

- **Node.js >= 22.18**（见 `package.json` 的 `engines` 与 `.node-version`）。
- **pnpm 10**（由 `packageManager` 字段固定）。
- **Bun**：`pnpm run check` 的 typecheck 步骤需要。

## 快速开始

```bash
git clone https://github.com/cyio/bitspv-trust.git
cd bitspv-trust
pnpm install
pnpm run check         # typecheck + lint + golden vector
pnpm run dev           # 构建后以 vite preview 预览静态站（无 HMR）
pnpm run build:offline # public/bitspv-trust-offline.html（单文件，含 sha256）
pnpm run deploy        # 纯静态资产 → trust.bitspv.com
```

`pnpm run dev` 先构建客户端，再用 `vite preview` 提供静态产物预览，没有热更新。

`build:offline` 是确定性的：构建 id 来自源码，不来自时钟。每个 tag 的 release 附带同一个文件与 `.sha256`，可以从 tag 重建后逐字节比对。

## 架构

| 目录 | 职责 |
|---|---|
| `src/core/` | 纯 TS 核心引擎：密钥派生/分片、三类交易构造、凭证验真与合流、管理文件。**线上与离线共用，原地加固不重写**。 |
| `src/shared/` | 中英文案、格式化、`manage.ts` 文件驱动管理逻辑、`config.ts` 部署网络配置、`ChainReader` 接口分叉在线/离线能力。 |
| `src/client/` | 在线 SPA：首屏（新建 / 打开文件两个入口）+ 三步向导 + 状态驱动工作台 + 直连公开接口的 ChainReader + BRC-100 入金轨道。 |
| `src/offline/` | 单文件离线恢复器：与在线站同能力，离线 ChainReader 只做本地验真并展示原文供自行广播。 |
| `test/` | golden vector：nLockTime/nSequence 语义、Shamir 档位、1-of-1 直封、加密封装、管理文件、文件驱动管理逻辑。 |

没有 `src/worker/`；`wrangler.toml` 只有 `[assets]` 静态资产配置，无 bindings / Cron / secrets。

## 文档

- `DESIGN.md` — **现行技术设计（唯一契约）**
- `docs/format-v1/README.md` — 文件格式契约 v1：字段表、JSON Schema、fixtures、验真步骤
- `THIRD-PARTY-NOTICES.md` — 打包依赖的许可证（`@bsv/sdk` 为 Open BSV License v6）
- `CONTRIBUTING.md` — 工程约束与贡献指南
- `SECURITY.md` — 安全策略与漏洞报告方式

## 许可证

BitSPV Trust 以 [Apache License 2.0](LICENSE) 发布。单文件离线包内嵌 `@bsv/sdk`，
该 SDK 以 Open BSV License v6 分发，仅可用于 BSV Blockchain——见
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

> 状态：第一版正式设计，纯静态部署于 `trust.bitspv.com`（`pnpm run deploy`）。线上构建自 2026-12-05 起运行在**主网**（`src/shared/config.ts` 的 `DEFAULT_NETWORK = 'mainnet'`）；测试网能力保留在本地 dev 构建中（改回该部署配置重新构建即可）。草稿期产物均为测试品，不迁移。
