
# BitSPV Trust · 测试网集成冒烟报告

运行时间：2026-11-22T05:19:31.181Z
脚本：`scripts/smoke-testnet.ts` · 网络：BSV testnet · 节点接口：https://api.whatsonchain.com/v1/bsv/test
运行方式：bun 1.4.4
说明：本报告只记录真实节点返回，不把假 ChainReader 的结果当验证。

## 本地生成的测试网密钥

- holding 地址：`mww4dsuAxLqDDvnYShefk87XJ5KfhkHC2Y`
- beneficiary 地址：`mzd2RW4fpNGkBrR2L5prikLacfAMixi2uE`
- 状态文件：`scripts/smoke-testnet.state.json`（mode 0600，gitignore）

## 续跑上下文（state 记录的前次成果）

- 前次入金：txid=9e0e1fc1799896e17fa4d938691bd19407febce3400621b09a6d68d4e85302d5 · 12300 sats（已被 (b) 花费）
- 前次 (b) TX_lock 已广播成功并挖出：txid=28e3196850f66be4000d8439e1c539ea1de51ec9530d32f9d22faa1c5be824b0（blockheight 1769885）
- 前次 (a) 与 (c) 因 WOC 限流 429 未取得证据。补测时观测到 WOC 对未到期交易回 200+txid 但 GET /tx 为 404——WOC 的 200 是「已收到」语义，节点实际拒收。
(b) 输出：vout 0 · 11800 sats · 付给 mzd2RW4fpNGkBrR2L5prikLacfAMixi2uE
(b) 原文：
```
0100000001d50253e8d4686d9ab0210640e3bcfe0794d11b6938d9a47fe1969879c11f0e9e000000006b483045022100a75311696990dd8d63278cf53cd2ccb690722a73664d92176bba9eca3216090b02200dbbe627cbf481773bb483ae25dd17b9d50eb22400ec8ecd82c9f132a83d3f54412102e316d82c1c3878e0b1dc4f15356209c911e603852f117a2e1a453a22ab1b05960100000001182e0000000000001976a914d19054f68e8cca34257cef014178ad4ba5cf9e9488ac4e24016b
```
节点 mediantime = 1795324638 · 本机时钟 = 1795324784 · 差 146 秒
结论：BIP-113 MTP 是共识判据；本机时钟只用于挑 ±1 小时/1 天的演示值。

## a'. TX（lockTime = 未来 1 小时，sequence=1，花 (b) 输出）→ 预期无法上链

本地构造：txid=3c585541f679ed731bfa4b2c445cc4c5cd60cdb4be53361890bbd11fe40caae5 · lockTime=1795328384 · sequence=1
与 MTP 比较：lockTime 1795328384 > MTP 1795324638 → 未到期（non-final）。
待广播原文：
```
0100000001b024e85b1caa2fd2f9320d53c91ee51dea39c5e139840d00e46bf6506819e328000000006b4830450221009b01de1458434818ec9e424d9e22aec7596dd2102296660eae831d43cda3901b022048a15fc45c60fc09e42802cafd3fd811bc9f00aa9c90255f4492c3581f2c28234121031bc28f4d91e2424054ed23995141bd2d34ab729ab57cbf5d7912ea5b119c562a0100000001242c0000000000001976a914d19054f68e8cca34257cef014178ad4ba5cf9e9488ac8089026b
```

### 广播 a'（未来锁）（最多 1 次）

请求：
```bash
curl -sS -X POST 'https://api.whatsonchain.com/v1/bsv/test/tx/raw' -H 'Content-Type: application/json' --data '{"txhex":"0100000001b024e85b1caa2fd2f9320d53c91ee51dea39c5e139840d00e46bf6506819e328000000006b4830450221009b01de1458434818ec9e424d9e22aec7596dd2102296660eae831d43cda3901b022048a15fc45c60fc09e42802cafd3fd811bc9f00aa9c90255f4492c3581f2c28234121031bc28f4d91e2424054ed23995141bd2d34ab729ab57cbf5d7912ea5b119c562a0100000001242c0000000000001976a914d19054f68e8cca34257cef014178ad4ba5cf9e9488ac8089026b"}'
```
尝试 1/1 — 响应 HTTP 400
```
"unexpected response code 500: 16: bad-txn-update"
```
结论：REJECTED — 中继拒收（未明示 nonfinal；交易无法上链，保护成立，nonfinal 归因由与 (b) 的 A/B 对照佐证——同构造的已到期交易 200 即入索引并挖出）

## c. TX_spend（受益人花掉 (b) 输出 → 随机地址）→ 预期成功

本地构造：txid=18997b3d2f467bff535d0b1eda03c190a27d2bef2e4825fbb99115b74008c3a2 · 输出地址=mkXmZMf4YRjR2k3AFm4mAdGd7JySFz3yDj · 金额=11300 sats · fee=500
待广播原文：
```
0100000001b024e85b1caa2fd2f9320d53c91ee51dea39c5e139840d00e46bf6506819e328000000006a47304402200ff5e0409b9a559b5f52c823b12daec5b4ad543a3e6a30571759cf117440e1ea02202b5c34ba5a9e910b734c9a905fbb5b8cdf50f6e951d8c519d2243d9753e337f84121031bc28f4d91e2424054ed23995141bd2d34ab729ab57cbf5d7912ea5b119c562affffffff01242c0000000000001976a91437001531a50635df9b98244937e168b564b124ec88ac00000000
```

### 广播 c（领取）（最多 2 次）

请求：
```bash
curl -sS -X POST 'https://api.whatsonchain.com/v1/bsv/test/tx/raw' -H 'Content-Type: application/json' --data '{"txhex":"0100000001b024e85b1caa2fd2f9320d53c91ee51dea39c5e139840d00e46bf6506819e328000000006a47304402200ff5e0409b9a559b5f52c823b12daec5b4ad543a3e6a30571759cf117440e1ea02202b5c34ba5a9e910b734c9a905fbb5b8cdf50f6e951d8c519d2243d9753e337f84121031bc28f4d91e2424054ed23995141bd2d34ab729ab57cbf5d7912ea5b119c562affffffff01242c0000000000001976a91437001531a50635df9b98244937e168b564b124ec88ac00000000"}'
```
尝试 1/2 — 响应 HTTP 200
```
"18997b3d2f467bff535d0b1eda03c190a27d2bef2e4825fbb99115b74008c3a2"
```
结论：PASS — 广播成功，txid=18997b3d2f467bff535d0b1eda03c190a27d2bef2e4825fbb99115b74008c3a2

## 最终结论

| 步骤 | 预期 | 实际 | 结论 |
|---|---|---|---|
| b 过去锁（前次） | 广播成功 | 28e3196850f66be4000d8439e1c539ea1de51ec9530d32f9d22faa1c5be824b0 | PASS |
| a' 未来锁（续跑） | nonfinal 拒绝 | HTTP 400 | CHECK |
| c 领取（续跑） | 广播成功 | HTTP 200 · 18997b3d2f467bff535d0b1eda03c190a27d2bef2e4825fbb99115b74008c3a2 | PASS |

幂等：state.status=completed，原样重跑不会再广播；要重跑请删 state 文件并重新充值。

---
报告生成：2026-11-22T05:19:45.310Z
