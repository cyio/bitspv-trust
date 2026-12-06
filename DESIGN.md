# BitSPV Trust v1 — Local-First 零服务端架构（唯一现行契约）

> **Language / 语言:** 简体中文 · [English](DESIGN.en.md)

> 状态：**现行设计**（2026-11-20）。这是本项目第一版正式设计。
> 本文定义产品形态、文件契约、链上接口与改造边界；所有实现以本文为准。
> 时间锁原语的共识论证见 §3.4；其语义由测试网冒烟实测验证（`scripts/smoke-report.md`）。

---

## 0. 结论摘要

| 维度 | 草稿方案（已归档） | **v1（本文）** |
|---|---|---|
| 状态源 | 浏览器 + R2 草稿/凭证/Seal | **只有用户本地的两类文件** |
| 登录 | 钱包签名 → Session Cookie + CSRF | **无登录、无账号、无 Session** |
| 服务端 | Worker + R2 草稿/凭证/Seal + DO + Cron 代播 | **无服务端代码、无服务端状态、无代播** |
| 链上读写 | 自家 Worker 代理公开接口 | **浏览器直连公开免费接口**（只读 BananaBlocks / WhatsOnChain；广播 ARC（EF）→ WhatsOnChain 回落（raw hex）；Banana 广播路由拒绝浏览器 Origin，app 侧不可用；费率首源 BananaBlocks policy） |
| 广播责任 | 平台 Watchtower 到期代播 | **谁受益谁广播**：受益人在网页点按钮，或复制 `rawTxHex` 去任意渠道播 |
| 创建流程 | 支付 → 等 6 确认（~1h）→ 回来生成凭证 | **支付返回原文 → 当场本地生成并下载全部文件（秒级）** |
| 网络切换 | 客户端散落硬编码 `'testnet'` | 在线用部署配置 `DEFAULT_NETWORK`，离线按地址前缀自适应 |
| 文件生成 | 在线工作台独有 | **在线站与单文件离线恢复器能力完全对齐** |

一句话：**没有服务端可以消失，文件才真正属于用户；代播承诺跨不过十年，能广播的签名交易在文件里就够。**

---

## 1. 产品原则（不可协商）

1. **文件是唯一产品与状态源**：`.trust.json`（受益人凭证）与 `trust-manager.json`（设立人管理文件）自包含。平台消失 10 年后，两类文件在单文件离线恢复器里仍可完成验真、落袋、拼合、领取、撤回与改期。
2. **零服务端**：没有 Worker、没有 R2、没有 DO、没有 Cron、没有代播队列。前端是纯静态资产，可托管在任何静态站点（当前 Cloudflare Assets，域名 `trust.bitspv.com`）。浏览器直连公开免费接口完成必要的链上只读与广播。
3. **谁受益谁广播（跨十年可用性的核心）**：`TX_lock` 是已签名的公开交易，`rawTxHex` 就在凭证文件里，任何持有它的人都能广播。受益人是最有动力的一方——到期后在网页点「广播」，或复制原文去任意区块浏览器/钱包广播。工具**不承诺代播、不承诺提醒**。
4. **30 秒当场交付**：入金交易原文一旦拿到（钱包返回或链上读取），立即在本地签出 `TX_lock` 并触发所有文件下载；区块确认只是页面上的状态徽章，不阻塞文件交付。
5. **链上可靠性由链保证，不由等待或平台保证**：BSV 交易 `txid` 在打包前后恒定；孤块/重组不改变 `txid`，当场生成的文件与等 6 确认后生成的逐字节相同。可靠性来自「钱包广播 + 页面兜底广播 + 确认数徽章 + 验真器检查」，而非把用户扣在页面上等确认，或依赖一个可能停运的代播服务。
6. **在线/离线能力对等**：`src/core/*` 单一来源；在线站与离线恢复器共用同一套文件驱动管理逻辑。差异仅在「在线能查链/一键广播，离线展示原文供用户自行广播」——这个差异是能力增强，不是功能缺失。

---

## 2. 完整架构

```
┌───────────────── 浏览器（在线静态站 或 file:// 单文件）─────────────────┐
│  新建安排 / 打开文件（拖入 .trust.json 或 trust-manager.json）            │
│                        │                                                │
│             ┌──────────▼──────────┐                                      │
│             │  Trust Core (纯 TS)  │  keys / transactions / capsule /    │
│             │  100% 本地完成        │  manager —— 全部密钥与签名在此       │
│             └──────────┬──────────┘                                      │
│                        │  ChainReader（在线=公开接口；离线=不可用）        │
└────────────────────────┼─────────────────────────────────────────────────┘
                         │  浏览器直连（CORS 已实测支持，无 Cookie、无账号）
      ┌──────────────────▼───────────────────┐
      │  公开免费链上接口                      │
      │  只读：BananaBlocks（主） / WhatsOnChain（备）│
      │  GET  /tx/:txid          → 确认数       │
      │  GET  /tx/:txid/hex      → 交易原文      │
      │  费率：Banana policy → 广播器 policy → 静态 │
      │  广播：ARC(EF) → WOC 兜底（raw hex）    │
      │  POST /tx (ARC) / POST /tx/raw (WOC)    │
      └───────────────────────────────────────┘
                         ▲
                         │  受益人到期后在网页点「广播」或「复制原文」
                         │  （也可去任意区块浏览器/钱包广播，与本站无关）
```

**没有 Worker、没有绑定、没有服务端状态。** `wrangler.toml` 只声明纯静态资产（`[assets] directory = "./dist"`），域名 `trust.bitspv.com`，无 `main`、无 Cron、无 R2、无 DO、无 secrets。

---

## 3. 文件契约（唯一状态源）

### 3.0 v1 通用约束

- **digest 为两类文件的必填字段**（`digest: "sha256:<hex>"`，format 字符串仍为 v1，不升版本）。定义：把「去掉 digest 字段后的整个文件对象」`JSON.stringify`，再对 UTF-8 字节做 SHA-256（WebCrypto `crypto.subtle.digest`），hex 加 `sha256:` 前缀。计算/校验统一在 `src/core/digest.ts`，线上 SPA、离线页与测试共用；由 `withCapsuleDigest` / `buildManagerFile` 写入。
- **验证顺序**：`verifyCapsule` / `parseManagerFile` 先验 digest；缺失或不一致即按「文件已损坏或不完整，请重新下载原始文件」处理并短路其余检查（缺 digest 字段一律拒绝）。文件由本仓代码序列化/解析，键序往返稳定；手改键序导致 digest 告警是期望行为。UI 文案由 `src/shared/i18n.ts` 的 `FILE_COPY.corrupted` 以 zh/en 成对展示。
- **v1 单期**：`slots` 数组长度必须为 1。`verifyCapsule` / `parseManagerFile` 与 `src/shared/manage.ts` 的 `readOnChain` / `buildWithdraw` / `buildReschedule` / `buildClaim` 均拒绝 `slots.length > 1`。**slots 数组形状保留为前向兼容**，不改成单对象。
- **对外契约镜像**：本节的英文版规范、JSON Schema 与可再生 fixtures 在 `docs/format-v1/`（`scripts/gen-format-fixtures.ts` 生成并自检）——第三方恢复工具开发者以该目录为入口，实现歧义见其 README §10。

### 3.1 受益人凭证 `.trust.json`
- `format: 'bitspv-trust-capsule/v1'`，`digest: "sha256:<hex>"` 为必填字段（见 §3.0）。
- 只通过浏览器 `Blob + <a download>` 落地到用户本机，**从不上传任何服务器**。
- 明文包含地址/金额/时间/`rawTxHex` 与 `keyMaterial.encryptedShare`（受益人口令封装的 WIF 或 Shamir 分片）。
- `message` 是纯本地可选附言，不含邮箱或任何身份信息。
- `slots` 数组长度为 1（v1 单期，形状保留为前向兼容）。

### 3.2 设立人管理文件 `trust-manager.json`
- `format: 'bitspv-trust-manager/v1'`，`encryptedShares` 与 `digest` 均为**必需**字段（见 §3.0）：

```ts
interface ManagerFile {
  format: 'bitspv-trust-manager/v1'
  digest: string                     // sha256:<hex>，见 §3.0
  trustId: string
  title: string
  createdAt: number
  scheme: { kind: SchemeKind, threshold: number, totalShares: number }
  slots: Slot[]
  managerSeal: EncryptedShare          // 口令封装的 hex(VMK)
  sourceTxs: Record<string, string>    // slotId → 入金交易原文
  /** 创建时各份凭证的 encryptedShare 副本，供离线改期后重出凭证 */
  encryptedShares: EncryptedShare[]
}
```

- `slots` 数组长度为 1（v1 单期；数组形状保留为前向兼容）。
- `encryptedShares` 与对应 capsule 里的 `keyMaterial.encryptedShare` **逐字节相同**（同一份 sealed 分片）。
- **用途**：设立人在离线恢复器里改期后，可用这些 sealed 副本直接构造**新的 `.trust.json`**（更新了 `timelockTx` / `lockTime`），受益人的凭证口令**无需更换**。
- 零知识不变：本文件永不上传；VMK 与分片均为密文。

### 3.3 网络自适应
- `src/core/network.ts`：
  ```ts
  export type BsvNetwork = 'mainnet' | 'testnet'
  export function networkOfAddress(addr: string): BsvNetwork  // /^[mn]/ → testnet，否则 mainnet
  export function networkFromHealth(h: { network?: string } | null): BsvNetwork
  ```
- `src/shared/config.ts` 的 `DEFAULT_NETWORK` 是**部署配置**（本实例 `mainnet`，2026-12-05 起；回测试网时改这里并重新构建，不是运行时硬编码逻辑）。
- 在线创建用 `DEFAULT_NETWORK`；离线打开用 `networkOfAddress(slot.holdingAddress)` 按地址前缀推断。所有 `toAddress(network)` 都不写死 `'testnet'`。

### 3.4 时间锁原语（为什么不用 `OP_CLTV` / `OP_CSV`）

BSV 在 2020 年 Genesis 升级中把 `OP_CHECKLOCKTIMEVERIFY`（BIP65）与 `OP_CHECKSEQUENCEVERIFY`（BIP112）还原为 `OP_NOP2` / `OP_NOP3`。脚本级时间锁在主网**不具备锁仓效力**，任何依赖它们的方案都会静默失效。

本实现改用交易级原语：

- 时间锁交易的 `nLockTime` 设为解锁时刻，每个输入的 `nSequence` 设为 `1`（`< 0xFFFFFFFF`，显式启用 `nLockTime`）。
- 节点按 `IsFinalTx` 判定：未到 median-time-past 的交易是 non-final，**挖不出来**，公共广播器也不会长期缓存。到期后同一份已签名字节直接可上链。
- **本机时钟只是近似**：页面的到期判定用 `Date.now() >= lockTime`，而共识最终性看 median-time-past——解锁时刻后 MTP 可能还要追几分钟到两小时。窗口内节点以 `nLockTime is in the future` / `median-time-past` 拒绝广播；界内把该拒绝映射成「稍后重试」的明确文案（`ERR_TX_NOT_FINAL`），不把它当成交易无效。

#### 共识时钟（MTP）

在线读取 MTP，而不是只靠本机时钟。MTP = 最近 11 个区块时间戳的中位数，是 `nLockTime` 共识最终性的判据。

- 来源：BananaBlocks `GET /blocks?limit=11` 的 11 个 `time` 排序中位数 → 兜底 WhatsOnChain `GET /block/headers?limit=1` 的 tip `mediantime` → 都拿不到时回退本机时钟近似。2026-12-06 双源实测同秒一致（`1796518822`）。
- 用途：到期判定（`readOnChain` 的 `now` 由 `chainMTP` 注入）与广播前预检（MTP 未越过解锁时刻就如实提示 notFinal 文案、不发广播请求）。状态与倒计时用同一个 effective now，避免「已锁定」却显示「已到期」。
- 缓存：成功结果按网络缓存 120s（MTP 只随新块变化），失败不缓存。
- 实测差：本机 wall clock 与 MTP 今天相差约 62 分钟，即解锁时刻到 MTP 越过之间的窗口。
- 离线页无法查询，保持本机时钟近似，并在页面上如实说明。
- 撤回/改期用一笔 `nSequence = 0xFFFFFFFF` 的交易花掉原 UTXO，不需要任何平台共签密钥。
- 收款地址仍是标准 P2PKH，任何钱包或交易所都能直接转入，链上不暴露额外脚本结构。

测试网冒烟已验证该语义：未到期交易两次均未入索引未上链，同一构造的已到期交易正常上链（`scripts/smoke-report.md`）。

---

## 4. 完整流程

### 4.1 新建安排（在线，约 30 秒）

1. **本地生成标识与密钥**（无服务端交互）：
   - `trustId = randomHex(16)`；`slotId = 'slot-' + randomHex(8)`（每次新建都不同 → 原生支持同钱包多安排）
   - `vmk = randomBytes(32)`
   - `holdingKey = await deriveHoldingKey(vmk, slotId)`；`holdingAddress = holdingKey.toAddress(network)`
2. **本地生成受益人密钥与分片**：
   - `const { privateKey: kBen, shares } = splitBeneficiaryKey(kind)`
   - `const sealed = await Promise.all(shares.map(s => sealShare(s, credentialPassphrase)))`
   - `beneficiaryAddress = kBen.toAddress(network)`
3. **用户填表**（全部在浏览器内存）：名称、可选附言、档位（1-of-1 / 2-of-2 / 2-of-3）、金额、解锁日、**手续费（sats，用户可调，创建时默认 max(500, 动态估算)，见 §4.4）**、凭证口令、管理口令（须不同于凭证口令）。**没有代播勾选**——工具不代播。
   - UI 是三步向导 + 完成页：**① 内容 → ② 口令（两次确认）→ ③ 核对并支付 → ④ 完成**。核对页先给出金额/解锁时间/共管方式/文件数量摘要，再发起不可逆支付；完成页替换掉表单，避免重复支付。
   - 口令只存内存（不写 `sessionStorage`），两次输入必须一致；管理口令必须不同于凭证口令。
4. **入金**：
   - 主轨道：BRC-100 `createAction` 向 `holdingAddress` 支付 `sats`，`normalizePayResult` 归一三形状（rawTx / AtomicBEEF / txid 回落）得到 `rawSourceHex`。
   - 备用轨道（折叠项）：先下载管理文件兜底 → 展示地址二维码 → 用户扫码转账后，贴入 `txid` 或由页面直连公开接口查原文得到 `rawSourceHex`。
   - `inspectTx(rawSourceHex)` 找到输出脚本 == `new P2PKH().lock(holdingAddress).toHex()` 的 vout，取其 sats 作为可锁金额。
5. **兜底广播**：`broadcast()` 先把 `rawSourceHex` 交给 ARC（无 EF 则跳过），失败再直连 WhatsOnChain `POST /tx/raw` 兜底（防钱包自身没播出去）；失败不阻断，页面引导复制原文自行广播。Banana 的广播路由拒绝带外站 Origin 的浏览器请求（403 防滥用），app 侧不可用。
6. **本地签 `TX_lock`**：`buildTimelockTx({ holdingKey, sourceTxHex, sourceVout, satoshis, beneficiaryAddress, lockTime, sequence: 1, fee: feeSats })` → `rawTxHex`, `txid`。`feeSats` 省略时为 500；创建时校验 `satoshis - feeSats >= 546`（P2PKH 粉尘下限，见 §4.4）。
7. **本地生成全部文件，逐个点击下载**：
   - N 份 capsule（`share-1..N`，各自 `encryptedShare: sealed[i]`）
   - 1 份 manager file（`managerSeal` 封装 VMK，`sourceTxs: { [slotId]: rawSourceHex }`，`encryptedShares: sealed`）
8. **完成态**：文件不自动连发——每个文件一个下载按钮，用户逐个点击（防浏览器「是否允许下载多个文件」拦截把下载静默排队）；按钮点击后进入冷却（禁用 + 「已触发下载」文案，约 8 秒后恢复），连点不会排出重复文件。同时提供「复制入金/时间锁交易原文」按钮，作为外部广播的出口。
9. **确认徽章（非阻塞）**：页面每 10 秒直连公开接口 `GET /tx/:txid` 显示 `0 → 1 → 6+ 确认`；完成页提示「文件已最终确定，建议 ≥1 确认后再把凭证交给受益人」，且**该句在首个确认到达时就地翻转为绿灯**（「入金已有确认，凭证可以交出去了」），让「等确认」这条指令在条件满足时可见地结束——翻转一次，此后轮询只更新徽章。
10. **不存任何草稿到服务端**。仅用 `sessionStorage` 暂存 Step 输入，文件生成后立即清除。

### 4.2 打开文件 = 核验 / 管理（在线与离线共用逻辑）

- 拖入 `bitspv-trust-capsule/v1`：
  1. **本地验真**（`verifyCapsule`）：`lockTime` / `sequence` / `txid` / **输出脚本与 `beneficiaryAddress` 一致** / **satoshis 与声明一致** / `beneficiaryPubKey` 对应地址一致。
  2. **链上核验**（在线）：直连公开接口查 `sourceTxid` 与 `timelockTx.txid`，展示五态：🟡 待确认 / 🟢 已锁定生效（N 确认、未到期，倒计时）/ 🔵 已到期可落袋 / ⚪ 已到期但时间锁交易还没广播（先广播，上链后才能领取）/ 🔴 已失效（源 UTXO 已花 = 撤回或改期）。离线则如实提示「无法自动查链，请在区块浏览器核对」。
  3. **领取**：到期、时间锁交易已上链且**获得首个确认**（0 确认时不放表单——父交易可能只在个别节点内存池，提交会得到 "Missing inputs"）、凭证份数齐备后才输入各份口令 → `combineCapsules` 在内存还原 `kBen` → 填领取地址与**手续费（即播，默认按当前费率动态估算，可调）** → `buildSpendTx`（输出总额 = 时间锁输出 - 手续费）→ 在线一键广播 / 离线展示原文。未到期只提示等到期；份数不齐直接提示还缺几份；已到期但未广播则只提示先广播；凭证已失效（撤回或改期）不渲染领取卡。**默认全部金额付到一个地址**；勾选「平均分到多个地址」才按份平分（避免多份凭证被静默拆成多笔）。
  4. **自助广播出口**：每笔 `rawTxHex` 旁都有「复制原文」按钮 + 「可粘贴到任意区块浏览器/钱包广播」说明；广播失败不谎称成功，直接引导复制。广播结果分三档（`seen` / `mined` / `pending`）：只有链上查证通过才显示成功，`pending` 如实显示「已提交，待网络确认」。ARC 明确 `REJECTED` / `DOUBLE_SPEND_ATTEMPTED` 时直接报错，不重试。资金安全不受影响，共识层 `IsFinal` 保证未到期交易挖不出来（两次实测均未入索引未上链）。
  - UI 是状态驱动的工作台：顶部一张状态卡（徽章 + 一句话结论 + 下一步动作 + 倒计时），下面是摘要、已载入文件、领取/广播与「技术信息」折叠区。载入文件后大拖拽区收成一条紧凑栏，不再占首屏。
- 拖入 `bitspv-trust-manager/v1`：
  - 先**校验管理口令解锁**（`verifyManagerPassphrase`：`unsealManagerVmk` → `deriveHoldingKey(vmk, slotId)` → 校验派生地址 == `slot.holdingAddress`），再展示一个**动作选择器**（撤回 / 改期，默认撤回）：同一时刻只渲染所选动作的那一个表单——改期本身就包含撤回，并排展示两张表单会读成两个独立操作。选择器下方统一提示两个动作花的是同一笔链上输入。
  - **撤回**：填任意回款地址（**留空 = 退回保管地址**，逻辑必须兑现）与**手续费（即播，默认按当前费率动态估算，可调）** → `buildCancelTx`（输出 = 保管金额 - 手续费）→ 广播/复制原文。
  - **硬改期**：选新解锁日与**两个手续费**（撤回交易费=即播动态；新时间锁费=远期 `max(500, 动态)`，见 §4.4） → 构造 `TX_cancel`（退回保管地址，扣撤回费）→ 以新 UTXO 构造新 `TX_lock`（再扣新时间锁费）→ 用 `encryptedShares` 生成**新的 N 份 capsule + 新 manager file** 当场下载；旧凭证随 `TX_cancel` 上链而作废，受益人口令不变。
- **离线页复用同一套 UI 结构**（`src/offline/main.ts`）：状态卡 → 摘要 / 技术信息折叠 → ① 广播时间锁 ② 拼合领取；管理文件先解锁口令，再显示**与在线工作台相同的动作选择器**（撤回 / 改期，默认撤回）与所选动作的单一表单，选择器下方同样提示两个动作花的是同一笔链上输入。差异只有「离线不能查链、不能一键广播」——一律展示原文，从不假装已广播。载入的主凭证直接作为第 1 份，不再要求重复放入。

### 4.3 代码实现边界
- `src/shared/manage.ts`（纯逻辑，不依赖 DOM）：`openFile` / `readOnChain` / `buildWithdraw` / `buildReschedule` / `buildClaim` / `downloadText`；手续费校验 `validateFeeSats` 与默认常量 `DEFAULT_FEE_SATS` 也从这里导出，线上/离线 UI 共用。
- `ChainReader` 接口：
  ```ts
  export interface ChainReader {
    health(): Promise<{ network: BsvNetwork } | null>
    tx(txid: string): Promise<{ found: boolean, confirmations: number } | null>
    broadcast(rawTxHex: string, efHex?: string): Promise<{
      ok: boolean
      txid?: string
      status?: 'seen' | 'mined' | 'pending'
    }>
  }
  ```
  - 在线 `src/client/chain-reader.ts`：走公开接口（经 `src/client/api.ts`）。
  - 离线 `src/offline/chain-reader.ts`：全部不可用，UI 展示原文供用户自行广播。
  - `status` 可选：`pending` 只表示「已提交」，UI 不得显示成成功。
- `src/client/main.ts` 与 `src/offline/main.ts` 是薄 UI 层，共用 `src/shared/manage.ts`，只在 `ChainReader` 上分叉。

### 4.4 手续费规则（二分费率，用户可调）

按「什么时候广播」分两类，而不是按交易名字分：

| 类别 | 交易 | 默认费 | 广播时机 |
|---|---|---|---|
| 即播 | 撤回 `TX_cancel`、领取 `TX_spend` | `ceil(尺寸 × 当前费率 / 1000)` | 当场签、当场播 |
| 远期 | 创建 `TX_lock`、改期重立的新 `TX_lock` | `max(500, ceil(尺寸 × 当前费率 / 1000))` | 现在签、到期才播 |

- **纯估算单一来源**：`src/shared/fee-rate.ts` 的 `estimateTxFeeSats(rate, { inputs, outputs })` 按 `bytes = inputs*148 + outputs*34 + 10`、`fee = ceil(bytes*rate/1000)` 计算（照 sweep 实现）；`FALLBACK_RATE_SATS_PER_KB = 1.0011`、`LONG_HORIZAN_FLOOR_SATS = 500` 也在同一模块。无 fetch、无 DOM，线上与离线共用，禁止写第二份。
- **费率来源与回退**：在线打开流程时 `src/client/api.ts` 的 `fetchFeeRateSatsPerKb(network)` 先读 BananaBlocks 的 `GET {base}/policy`（ARC 兼容镜像，主网 100 sat/kB 与 ARC 一致、延迟更低且无 WOC 那样的紧限流），再并行级联广播第一跳（`src/shared/config.ts` 的 `broadcasterBases(network)`，即 ARC 广播器）的 `GET {base}/policy`，取 `policy.miningFee.satoshis / bytes * 1000` 作为 sat/kB 费率——与广播方自身政策对齐，避免低费交易在首跳被 ARC 拒收。第一个解析成功即用；全部不可达 / 结构不符时回退静态兜底 `1.0011 sat/kB`；UI 在 hint 里如实说明「已用回退值，请自行确认」，不谎称拿到当前费率。测试网 Banana policy 返回 0，被既有正费率校验拒绝后级联到 ARC 测试网（1 sat/kB），无需特判。
- **十年余量下限**：远期费写进已签交易后十年内无法再改，默认留 500 sats 余量；当前费率估算高于它时跟随上调。
- **改期 = 两笔交易两个费率**：`buildReschedule(file, pass, newLockTime, network, cancelFeeSats?, lockFeeSats?)`——`TX_cancel` 用即播动态费，重立的 `TX_lock` 用远期 `max(500, 动态)`；两者默认都是 `DEFAULT_FEE_SATS = 500`，省略时向后兼容，可分别传入不同值。线上/离线 UI 都拆成「撤回交易费 / 新时间锁费」两个输入框。
- **离线降级**：单文件离线页取不了费率，不重写估算逻辑——即播输入预填 500，远期输入预填余量下限常量 `LONG_HORIZAN_FLOOR_SATS`（离线可用）；两者 hint 都说明「离线无法获取网络费率，请自行调整」。用户自行调整后仍走 `src/shared/manage.ts` 的同一套构造。
- **正整数与粉尘**：`validateFeeSats(raw[, satoshis])` 线上/离线共用，返回 `ok` / `invalid` / `dust`；`satoshis - fee >= 546`（`P2PKH_DUST_SATS`）保留，领取在 `available <= feeSats` 时拒绝。文案由 `src/shared/i18n.ts` 的 `FEE_COPY` 统一维护（zh/en 成对）。
- **省略参数兼容**：`DEFAULT_FEE_SATS = 500` 仍是 `src/core/transactions.ts` 的唯一来源，`src/shared/manage.ts` 重新导出；省略 fee 的旧调用逐字节兼容。

---

## 5. 公开链上接口契约（浏览器直连，无自家服务端）

| 用途 | 请求 | 响应 | Provider |
|---|---|---|---|
| 查确认 | `GET {base}/tx/{txid}` · `accept: application/json` | `{ blockhash?, blocktime?, confirmations }`；404 = **该 provider 视角没有**（不短路，继续问下一家；两家都说没有才 `{found:false}`） | BananaBlocks → WhatsOnChain 回退 |
| 查原文 | `GET {base}/tx/{txid}/hex` · `accept: text/plain` | 纯 hex 文本（trim、偶数校验、转小写） | BananaBlocks → WhatsOnChain 回退 |
| 广播（ARC） | `POST {arc}/tx` · `text/plain` 体为 `efHex` | `{ txid, txStatus, merklePath? }` | ARC 公开节点（主网 us-1 → eu-1；测试网 v2 us-1） |
| 广播状态 | `GET {arc}/tx/{txid}` · `accept: application/json` | `{ txStatus, merklePath? }` | 同一个 ARC 节点 |
| 共识时钟（MTP） | `GET {base}/blocks?limit=11` · `accept: application/json` | 11 个块条目的 `time`（新→旧），排序后取中位数 index 5 | BananaBlocks（主源） |
| 共识时钟（兜底） | `GET https://api.whatsonchain.com/v1/bsv/{main\|test}/block/headers?limit=1` | tip 条目自带 `mediantime` | WhatsOnChain |
| 广播（兜底） | `POST https://api.whatsonchain.com/v1/bsv/{main\|test}/tx/raw` · `{"txhex": rawTxHex}` | `{ txid, messages }`；400 的判词（如 "Missing inputs"）并入错误消息 | WhatsOnChain（失败则引导用户复制原文外部广播） |

- primary(main) = `https://bananablocks.com/api/v1`，primary(test) = `https://test.bananablocks.com/api/v1`；BananaBlocks 走 Cloudflare、提供 WOC 兼容镜像、没有免费层紧限流。
- fallback(main) = `https://api.whatsonchain.com/v1/bsv/main`，fallback(test) = `https://api.whatsonchain.com/v1/bsv/test`（免费层限流紧，实测会 429，故降为兜底）。
- **404 不短路**：主源（BananaBlocks）404 只说明「这家视角暂时没有」，`chainTx` 会继续问下一家；两家都 404 才返回 `found:false`，一家 404 + 一家硬失败则抛 `ERR_CHAIN_UNAVAILABLE`（不断言未广播）。广播的 raw hex 落在 WhatsOnChain，索引器之间可见性有先后，读取必须允许跨家回退。
- **广播顺序**：BRC-30 扩展格式（EF）走 ARC `POST /tx`；raw hex 直接回落 WhatsOnChain `POST /tx/raw`。Banana 的广播路由（含 WoC 兼容的 `/tx/raw`）拒绝带外站 `Origin` 的请求（403，防滥用，官方文档明文），纯浏览器应用每次 fetch 都带 `Origin`，故该跳在 app 侧不可用——`curl` 不带 Origin 才会误测通过。注意探测 API 必须以官方文档为准（`POST /tx`、`/tx/raw`、`/broadcast` 都不是 Banana 的广播端点）。
- **MTP 比本机时钟慢**：在线用 `chainMTP` 读取共识时钟做到期判定与广播前预检（见 §3.4「共识时钟（MTP）」），不再单靠 `Date.now() >= lockTime`。解锁时刻后 MTP 可能还要追几分钟到两小时，窗口内节点以 `nLockTime is in the future` / `median-time-past` 拒绝广播；界内把该拒绝映射为明确的「稍后重试」文案（`ERR_TX_NOT_FINAL`），不当作交易无效；同一个窗口里 lock 未进任何真实节点内存池，claim 就会报 "Missing inputs"，所以领取表单等 lock 首个确认。
- ARC base 由 `src/shared/config.ts` 的 `broadcasterBases(network)` 给出，是部署配置而非逻辑分支；没有 `efHex` 的老文件直接跳过 ARC。
- 广播判定顺序：ARC 提交 + 最多 3 次状态轮询 → WhatsOnChain 兜底 → `chainTx` 链上查证。**202/200 只算「已提交」**，`ok: true` 的 `status` 由链上查询决定（`seen` / `mined` / `pending`）。
- CORS 已实测：`access-control-allow-origin: *`，广播端点允许 POST + Content-Type。
- 所有请求 `credentials:'omit'` + `AbortSignal.timeout` 超时；错误统一 `ApiError`（`ERR_CHAIN_UNAVAILABLE` / `ERR_TX_NOT_FOUND` / `ERR_BROADCAST_FAILED` / `ERR_TX_REJECTED` / `ERR_TX_NOT_FINAL`）。
- **没有任何自有端点**：没有 `/api/*`，没有 Cookie、CSRF、Session、 trusting 参数，没有服务端落盘。

---

## 6. 广播责任模型（替代原 Watchtower）

1. **签名交易即广播能力**：`TX_lock` / `TX_cancel` / `TX_spend` 都是已签名的公开交易，`rawTxHex` 随文件走。谁拿到文件谁就能广播，平台不是唯一渠道。
2. **谁受益谁广播**：受益人到期后自己点按钮或复制原文；设立人撤回/改期则自己广播对应交易。工具不替任何人保管或代发交易。
3. **不承诺代播/提醒**：产品文案不写「自动到账」「到期提醒」。跨十年唯一可靠的广播者是利益相关方本人 + 公开的链上接口。
4. **失败诚实**：广播未成功时如实告知，立即给出「复制原文」出口和公开区块浏览器链接；不谎称已提交。`202` / `200` 只是「已提交」，只有 `chainTx` 查证通过才显示成功。
5. **过早广播无需服务端拦截**：节点对未到 MTP 的交易返回 `bad-txns-nonfinal` 自行拒绝；页面按 `lockTime` 做禁用提示，并在点击广播前用 `chainMTP` 预检（未越过就如实提示、不发请求），不需要服务端 425 闸门。
6. **广播路径是可选增强**：ARC 需要 BRC-30 扩展格式（`efHex`）。老文件没有该字段时直接走 WhatsOnChain，功能不降级；任何重试都发同一份字节，绝不从输入重建交易。

---

## 7. 代码改造清单

### 删除
- `src/worker/` 整个目录（Worker 端点、env、Watchtower、http 工具）
- `test/worker.test.ts`
- `src/client/api.ts` 中的 `registerWatchtower` 及所有 `/api/*` 自端点调用
- wrangler 的全部 bindings（R2 / DO / 变量 / Cron）

### 新增 / 重写
- `src/shared/config.ts`：`DEFAULT_NETWORK` 部署配置
- `src/client/api.ts`、`src/client/chain-reader.ts`：改为直连公开接口
- `src/client/main.ts`：去掉代播勾选，自助广播 + 复制原文为一等按钮
- `wrangler.toml`：纯静态资产配置（无 `main` / bindings / Cron）
- `README.md` / `CONTRIBUTING.md`：同步无服务端架构

### 保留（不重写）
- `src/core/*`：密码学与交易构造（golden vector 已验证）
- `src/shared/manage.ts`、`ChainReader` 接口、文件驱动管理逻辑
- `src/offline/*`：离线恢复器（本就不依赖服务端）

### 验收
- `npm run check`（typecheck + oxlint + vitest）全绿
- `npm run build:offline` 产出单文件，离线页打开本地凭证与管理文件均可用
- `npx wrangler deploy --dry-run` 通过（纯静态）
- 关键测试：验真加固、管理文件改期重出凭证、口令不变、网络自适应

---

## 8. 版本与部署

- 本项目第一版正式发布，format 从 `v1` 起。草稿期的 R2 草稿/凭证/Seal 均为测试产物，不迁移、不兼容。
- 部署：纯静态资产，`npm run deploy`（`pnpm dlx wrangler@4` 发布 assets → `trust.bitspv.com`；wrangler 不是仓内依赖，仅维护者部署时经 pnpm store 调用，本地预览用 `vite preview`）。无 Worker、无 DO、无 Cron、无服务端状态。
- 网络：线上部署自 2026-12-05 起为 `mainnet`（`DEFAULT_NETWORK`）；回到测试网只需把它改成 `'testnet'` 再重新构建部署；离线页按地址前缀自动适配，无需改动。
