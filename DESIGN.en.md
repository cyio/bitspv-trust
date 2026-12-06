# BitSPV Trust v1 — Local-First No-Server-Side Architecture (the sole current contract)

> **Language / 语言:** English · [简体中文](DESIGN.md)

> Status: **Current design** (2026-11-20). This is the first official design of this project.
> This document defines the product form, file contract, on-chain interfaces, and modification boundaries; all implementations follow this document.
> The consensus argument for the timelock primitive is in §3.4; its semantics were verified by testnet smoke testing (`scripts/smoke-report.md`).

---

## 0. Summary of conclusions

| Dimension | Draft scheme (archived) | **v1 (this document)** |
|---|---|---|
| State source | Browser + R2 drafts/capsules/Seal | **Only the two types of files local to the user** |
| Login | Wallet signature → Session Cookie + CSRF | **No login, no account, no Session** |
| Server side | Worker + R2 drafts/capsules/Seal + DO + Cron proxy broadcast | **No server-side code, no server-side state, no proxy broadcast** |
| On-chain read/write | Own Worker proxying public interfaces | **Browser connects directly to public free interfaces** (read-only BananaBlocks / WhatsOnChain; broadcast ARC (EF) → WhatsOnChain fallback (raw hex); Banana broadcast routes refuse browser origins, so they are unusable from the app; fee rate primary source BananaBlocks policy) |
| Broadcast responsibility | Platform Watchtower proxy broadcast on expiry | **Whoever benefits broadcasts**: the beneficiary clicks a button on the page, or copies `rawTxHex` to broadcast through any channel |
| Creation flow | Pay → wait for 6 confirmations (~1h) → return to generate capsule | **Payment returns raw bytes → generate and download all files locally on the spot (seconds)** |
| Network switching | `'testnet'` hardcoded in scattered places in the client | Online uses the deployment config `DEFAULT_NETWORK`; offline adapts automatically by address prefix |
| File generation | Unique to the online workbench | **The online site and the single-file offline recovery tool are fully aligned in capability** |

In one sentence: **With no server side to disappear, the files truly belong to the user; a proxy broadcast promise cannot span ten years, but a signed transaction that can be broadcast in the file is enough.**

---

## 1. Product principles (non-negotiable)

1. **Files are the only product and state source**: `.trust.json` (beneficiary capsule) and `trust-manager.json` (settlor management file) are self-contained. Ten years after the platform disappears, both files can still complete verification, collect, share combine, claim, revoke, and reschedule in the single-file offline recovery tool.
2. **No server side**: no Worker, no R2, no DO, no Cron, no proxy broadcast queue. The frontend is purely static assets and can be hosted on any static site (currently Cloudflare Assets, domain `trust.bitspv.com`). The browser connects directly to public free interfaces for the necessary on-chain read-only operations and broadcast.
3. **Whoever benefits broadcasts (the core of ten-year availability)**: `TX_lock` is a signed public transaction, `rawTxHex` is right in the capsule file, and anyone holding it can broadcast. The beneficiary is the party with the strongest incentive — after maturity, click "Broadcast" on the page, or copy the raw bytes to broadcast through any block explorer/wallet. The tool **does not promise proxy broadcast and does not promise reminders**.
4. **On-the-spot delivery in 30 seconds**: as soon as the funding transaction's raw bytes are obtained (returned by the wallet or read on-chain), `TX_lock` is immediately signed locally and all file downloads are triggered; block confirmations are only a status badge on the page and do not block file delivery.
5. **On-chain reliability is guaranteed by the chain, not by waiting or by the platform**: a BSV transaction's `txid` is constant before and after packaging; orphan blocks/reorganizations do not change `txid`, and files generated on the spot are byte-for-byte identical to those generated after waiting for 6 confirmations. Reliability comes from "wallet broadcast + page fallback broadcast + confirmation-count badge + verifier check", not from keeping the user on the page waiting for confirmations, nor from relying on a proxy broadcast service that may shut down.
6. **Online/offline capability parity**: `src/core/*` is a single source; the online site and the offline recovery tool share the same file-driven management logic. The only difference is "online can query the chain / one-click broadcast, offline displays raw bytes for the user to broadcast themselves" — this difference is a capability enhancement, not a missing feature.

---

## 2. Complete architecture

```
┌───────────────── Browser (online static site or file:// single-file) ────────────────┐
│  New arrangement / Open file (drag in .trust.json or trust-manager.json)             │
│                        │                                                │
│             ┌──────────▼──────────┐                                      │
│             │  Trust Core (pure TS) │  keys / transactions / capsule /    │
│             │  100% local          │  manager — all keys and signatures here│
│             └──────────┬──────────┘                                      │
│                        │  ChainReader (online=public interface; offline=unavailable)│
└────────────────────────┼─────────────────────────────────────────────────┘
                         │  Browser direct connection (CORS verified supported, no Cookie, no account)
       ┌──────────────────▼───────────────────┐
       │  Public free on-chain interfaces      │
       │  Read-only: BananaBlocks (primary) / WhatsOnChain (backup)│
       │  GET  /tx/:txid          → confirmations      │
       │  GET  /tx/:txid/hex      → raw transaction     │
       │  Fee: Banana policy → broadcaster policy → static│
       │  Broadcast: ARC(EF) → WOC fallback (raw hex)│
       │  POST /tx (ARC) / POST /tx/raw (WOC)   │
       └───────────────────────────────────────┘
                         ▲
                         │  Beneficiary clicks "Broadcast" or "Copy raw bytes" on the page after maturity
                         │  (or broadcasts via any block explorer/wallet, unrelated to this site)
```

**No Worker, no bindings, no server-side state.** `wrangler.toml` only declares purely static assets (`[assets] directory = "./dist"`), domain `trust.bitspv.com`, with no `main`, no Cron, no R2, no DO, no secrets.

---

## 3. File contract (the sole state source)

### 3.0 v1 general constraints

- **digest is a required field for both file types** (`digest: "sha256:<hex>"`; the format string remains v1, no version bump). Definition: `JSON.stringify` the "entire file object with the digest field removed", then compute SHA-256 over the UTF-8 bytes (WebCrypto `crypto.subtle.digest`), and prepend the `sha256:` prefix to the hex. Computation/verification is unified in `src/core/digest.ts`, shared by the online SPA, the offline page, and the tests; written by `withCapsuleDigest` / `buildManagerFile`.
- **Verification order**: `verifyCapsule` / `parseManagerFile` verify the digest first; if it is missing or inconsistent, treat it as "the file is corrupted or incomplete, please re-download the original file" and short-circuit the remaining checks (a missing digest field is always rejected). Files are serialized/parsed by this repository's code, so key order is stable across round trips; a digest warning caused by manually changing key order is expected behavior. The UI copy is presented as a zh/en pair via `FILE_COPY.corrupted` in `src/shared/i18n.ts`.
- **v1 single slot**: the `slots` array length must be 1. `verifyCapsule` / `parseManagerFile` and `readOnChain` / `buildWithdraw` / `buildReschedule` / `buildClaim` in `src/shared/manage.ts` all reject `slots.length > 1`. **The slots array shape is retained for forward compatibility**, not changed to a single object.
- **External contract mirror**: the English specification, JSON Schema, and reproducible fixtures for this section are in `docs/format-v1/` (generated and self-checked by `scripts/gen-format-fixtures.ts`) — third-party recovery tool developers should start from that directory; for implementation ambiguities see its README §10.

### 3.1 Beneficiary capsule `.trust.json`
- `format: 'bitspv-trust-capsule/v1'` and `digest: "sha256:<hex>"` are required fields (see §3.0).
- Written to the user's local machine only through the browser's `Blob + <a download>`, **never uploaded to any server**.
- Contains addresses/amounts/time/`rawTxHex` and `keyMaterial.encryptedShare` in plaintext (a WIF or Shamir share sealed with the beneficiary passphrase).
- `message` is an optional local-only note and contains no email address or any identity information.
- The `slots` array has length 1 (v1 single slot; the shape is retained for forward compatibility).

### 3.2 Settlor management file `trust-manager.json`
- `format: 'bitspv-trust-manager/v1'`; `encryptedShares` and `digest` are both **required** fields (see §3.0):

```ts
interface ManagerFile {
  format: 'bitspv-trust-manager/v1'
  digest: string                     // sha256:<hex>, see §3.0
  trustId: string
  title: string
  createdAt: number
  scheme: { kind: SchemeKind, threshold: number, totalShares: number }
  slots: Slot[]
  managerSeal: EncryptedShare          // passphrase-sealed hex(VMK)
  sourceTxs: Record<string, string>    // slotId → funding transaction raw bytes
  /** copies of each capsule's encryptedShare at creation, for reissuing capsules after offline reschedule */
  encryptedShares: EncryptedShare[]
}
```

- The `slots` array has length 1 (v1 single slot; the array shape is retained for forward compatibility).
- `encryptedShares` and the corresponding capsule's `keyMaterial.encryptedShare` are **byte-for-byte identical** (the same sealed share).
- **Purpose**: after rescheduling in the offline recovery tool, the settlor can use these sealed copies to directly construct **new `.trust.json` files** (with updated `timelockTx` / `lockTime`); the beneficiary's capsule passphrase **does not need to change**.
- Zero-knowledge property unchanged: this file is never uploaded; both the VMK and the shares are ciphertext.

### 3.3 Network adaptation
- `src/core/network.ts`:
  ```ts
  export type BsvNetwork = 'mainnet' | 'testnet'
  export function networkOfAddress(addr: string): BsvNetwork  // /^[mn]/ → testnet, otherwise mainnet
  export function networkFromHealth(h: { network?: string } | null): BsvNetwork
  ```
- `DEFAULT_NETWORK` in `src/shared/config.ts` is a **deployment config** (this instance: `mainnet`, since 2026-12-05; to go back to testnet, change it here and rebuild — it is not runtime hardcoded logic).
- Online creation uses `DEFAULT_NETWORK`; offline opening infers the network by address prefix via `networkOfAddress(slot.holdingAddress)`. All `toAddress(network)` calls avoid hardcoding `'testnet'`.

### 3.4 Timelock primitive (why not `OP_CLTV` / `OP_CSV`)

In the 2020 Genesis upgrade, BSV reverted `OP_CHECKLOCKTIMEVERIFY` (BIP65) and `OP_CHECKSEQUENCEVERIFY` (BIP112) to `OP_NOP2` / `OP_NOP3`. Script-level timelocks **have no locking effect** on mainnet, and any scheme relying on them fails silently.

This implementation uses transaction-level primitives instead:

- The timelock transaction's `nLockTime` is set to the unlock time, and each input's `nSequence` is set to `1` (`< 0xFFFFFFFF`, explicitly enabling `nLockTime`).
- Nodes judge by `IsFinalTx`: a transaction before median-time-past is non-final, **cannot be mined**, and public broadcasters will not cache it long-term. After maturity, the same signed bytes can go on-chain directly.
- **The local clock is only an approximation**: maturity on the page is `Date.now() >= lockTime`, while consensus finality uses median-time-past — MTP may still trail by minutes up to two hours after the unlock moment. Inside that window nodes reject the broadcast with `nLockTime is in the future` / `median-time-past`; the UI maps it to an explicit "retry a bit later" message (`ERR_TX_NOT_FINAL`) instead of treating the transaction as invalid.

#### Consensus clock (MTP)

Online, the app reads MTP rather than trusting only the local clock. MTP = the median of the last 11 block timestamps, and it is the criterion for `nLockTime` consensus finality.

- Source: the median of the 11 `time` values from BananaBlocks `GET /blocks?limit=11` → fallback to the tip `mediantime` from WhatsOnChain `GET /block/headers?limit=1` → when neither is available, fall back to the local clock approximation. Both sources were measured second-identical on 2026-12-06 (`1796518822`).
- Use: maturity judgement (`readOnChain`'s `now` is injected by `chainMTP`) and the pre-broadcast check (when MTP has not passed the unlock moment, show the notFinal copy and do not send a broadcast request). State and countdown share the same effective now, so a "locked" state cannot render an "unlock time has passed" countdown.
- Cache: successful results are cached per network for 120s (MTP only changes with new blocks); failures are not cached.
- Measured gap: the local wall clock vs MTP differed by about 62 minutes today, i.e. the window between the unlock moment and MTP passing it.
- The offline page cannot query the chain, so it keeps the local-clock approximation and says so plainly on the page.
- Revoke/reschedule uses a transaction with `nSequence = 0xFFFFFFFF` to spend the original UTXO, requiring no platform co-signing key.
- The receiving address remains standard P2PKH, so any wallet or exchange can fund it directly, and no extra script structure is exposed on-chain.

Testnet smoke testing has verified this semantics: the immature transaction was not indexed or mined in either of the two attempts, while a mature transaction of the same construction went on-chain normally (`scripts/smoke-report.md`).

---

## 4. Complete flow

### 4.1 New arrangement (online, about 30 seconds)

1. **Generate identifiers and keys locally** (no server-side interaction):
   - `trustId = randomHex(16)`; `slotId = 'slot-' + randomHex(8)` (different on every creation → natively supports multiple arrangements in the same wallet)
   - `vmk = randomBytes(32)`
   - `holdingKey = await deriveHoldingKey(vmk, slotId)`; `holdingAddress = holdingKey.toAddress(network)`
2. **Generate beneficiary key and shares locally**:
   - `const { privateKey: kBen, shares } = splitBeneficiaryKey(kind)`
   - `const sealed = await Promise.all(shares.map(s => sealShare(s, credentialPassphrase)))`
   - `beneficiaryAddress = kBen.toAddress(network)`
3. **User fills in the form** (entirely in browser memory): name, optional note, scheme (1-of-1 / 2-of-2 / 2-of-3), amount, unlock date, **fee (sats, user-adjustable, defaults at creation to max(500, dynamic estimate), see §4.4)**, capsule passphrase, management passphrase (must differ from the capsule passphrase). **No proxy broadcast checkbox** — the tool does not proxy broadcast.
   - The UI is a three-step wizard plus a completion page: **① Content → ② Passphrases (confirmed twice) → ③ Review and pay → ④ Complete**. The review page first shows a summary of amount / unlock time / co-custody scheme / number of files, then initiates the irreversible payment; the completion page replaces the form to avoid duplicate payment.
   - Passphrases are kept only in memory (not written to `sessionStorage`), the two entries must match; the management passphrase must differ from the capsule passphrase.
4. **Funding**:
   - Primary track: BRC-100 `createAction` pays `sats` to `holdingAddress`; `normalizePayResult` normalizes three shapes (rawTx / AtomicBEEF / txid fallback) to obtain `rawSourceHex`.
   - Backup track (collapsible item): first download the management file as a fallback → show the address QR code → after the user scans and transfers, paste the `txid` or have the page query the public interface directly for the raw bytes to obtain `rawSourceHex`.
   - `inspectTx(rawSourceHex)` finds the vout whose output script == `new P2PKH().lock(holdingAddress).toHex()` and takes its sats as the lockable amount.
5. **Fallback broadcast**: `broadcast()` first hands `rawSourceHex` to ARC (skipped if there is no EF), then connects directly to WhatsOnChain `POST /tx/raw` (in case the wallet itself did not broadcast); failure does not block, and the page guides the user to copy the raw bytes and broadcast themselves. Banana's broadcast routes refuse browser requests carrying a foreign-site Origin (403, anti-abuse), so they are unusable from the app.
6. **Sign `TX_lock` locally**: `buildTimelockTx({ holdingKey, sourceTxHex, sourceVout, satoshis, beneficiaryAddress, lockTime, sequence: 1, fee: feeSats })` → `rawTxHex`, `txid`. `feeSats` defaults to 500 when omitted; at creation, `satoshis - feeSats >= 546` is checked (P2PKH dust floor, see §4.4).
7. **Generate all files locally and download them one by one**:
   - N capsules (`share-1..N`, each with `encryptedShare: sealed[i]`)
   - 1 manager file (`managerSeal` seals the VMK, `sourceTxs: { [slotId]: rawSourceHex }`, `encryptedShares: sealed`)
8. **Completion state**: files are never auto-downloaded in a burst — each file gets its own download button that the user clicks one by one (avoiding the browser's "download multiple files?" prompt, which silently queues downloads); each button goes into a cooldown on click (disabled, label swapped to "download triggered", re-armed after ~8s) so repeated clicks cannot enqueue duplicate files. A "Copy funding/timelock transaction raw bytes" button is also provided as an exit for external broadcast.
9. **Confirmation badge (non-blocking)**: every 10 seconds the page connects directly to the public interface `GET /tx/:txid` to display `0 → 1 → 6+ confirmations`; the completion page advises "the files are final; it is recommended to wait for ≥1 confirmation before giving the capsule to the beneficiary", and **that sentence flips to a green light in place when the first confirmation arrives** ("the funding is confirmed — the credential is safe to hand out now"), so the wait instruction visibly ends once its condition holds — it flips once; later polls only refresh the badge.
10. **No drafts are stored on any server**. `sessionStorage` is used only to temporarily hold step inputs and is cleared immediately after the files are generated.

### 4.2 Open file = verification / management (shared logic online and offline)

- Drag in `bitspv-trust-capsule/v1`:
  1. **Local verification** (`verifyCapsule`): `lockTime` / `sequence` / `txid` / **output script matches `beneficiaryAddress`** / **satoshis match the declared amount** / `beneficiaryPubKey` corresponds to the matching address.
  2. **On-chain verification** (online): connect directly to the public interface to check `sourceTxid` and `timelockTx.txid`, showing five states: 🟡 pending confirmation / 🟢 locked and effective (N confirmations, not yet mature, countdown) / 🔵 mature and collectable / ⚪ mature but the timelock transaction is not broadcast yet (broadcast first — claiming unlocks once it is on chain) / 🔴 invalid (source UTXO spent = revoked or rescheduled). Offline, it honestly reports "cannot query the chain automatically, please verify in a block explorer".
  3. **Claim**: once mature with the timelock transaction on chain and **its first confirmation seen** (no form at zero confirmations — the parent may sit only in a single node's mempool and submission returns "Missing inputs"), and enough shares loaded, enter each passphrase → `combineCapsules` reconstructs `kBen` in memory → fill in the claim address and **fee (immediate broadcast, dynamically estimated from the current rate by default, adjustable)** → `buildSpendTx` (total output = timelock output - fee) → one-click broadcast online / display raw bytes offline. Before maturity the card only says to wait; missing shares name how many more are needed; matured-but-unbroadcast only says to broadcast first; a void credential (revoked or rescheduled) renders no claim card at all. **By default the entire amount is paid to one address**; only checking "split evenly across multiple addresses" splits it per share (to avoid multiple capsules being silently split into multiple transactions).
  4. **Self-service broadcast exit**: next to every `rawTxHex` there is a "Copy raw bytes" button + a note that it "can be pasted into any block explorer/wallet for broadcast"; if broadcast fails, do not falsely claim success — guide the user directly to copy. Broadcast results have three tiers (`seen` / `mined` / `pending`): success is shown only when on-chain verification passes, and `pending` honestly displays "submitted, awaiting network confirmation". When ARC explicitly returns `REJECTED` / `DOUBLE_SPEND_ATTEMPTED`, report an error directly without retrying. Fund safety is unaffected: the consensus layer's `IsFinal` guarantees immature transactions cannot be mined (in both tests they were neither indexed nor mined).
  - The UI is a state-driven workbench: a status card at the top (badge + one-sentence conclusion + next action + countdown), below it the summary, loaded files, claim/broadcast, and a "Technical information" collapsible section. After a file is loaded, the large drag-and-drop area collapses into a compact bar and no longer occupies the first screen.
- Drag in `bitspv-trust-manager/v1`:
  - First **verify the management passphrase to unlock** (`verifyManagerPassphrase`: `unsealManagerVmk` → `deriveHoldingKey(vmk, slotId)` → verify the derived address == `slot.holdingAddress`), then show one **action picker** (revoke / reschedule, revoke by default): only the selected action's single form is rendered at a time — rescheduling already contains a revoke, so two side-by-side forms read as two independent operations. A caption under the picker notes that both actions spend the same on-chain input.
  - **Revoke**: fill in any return address (**left empty = return to the holding address**, the logic must honor this) and the **fee (immediate broadcast, dynamically estimated from the current rate by default, adjustable)** → `buildCancelTx` (output = held amount - fee) → broadcast / copy raw bytes.
  - **Hard reschedule**: choose a new unlock date and **two fees** (revoke transaction fee = immediate dynamic; new timelock fee = deferred `max(500, dynamic)`, see §4.4) → construct `TX_cancel` (returns to the holding address, minus the revoke fee) → construct a new `TX_lock` from the new UTXO (minus the new timelock fee) → use `encryptedShares` to generate **N new capsules + a new manager file** for immediate download; the old capsules become void when `TX_cancel` goes on-chain, and the beneficiary passphrase stays unchanged.
- **The offline page reuses the same UI structure** (`src/offline/main.ts`): status card → summary / technical information collapsible → ① broadcast timelock ② share combine and claim; for the management file, unlock the passphrase first, then show **the same action picker as the hosted workbench** (withdraw / reschedule, withdraw by default) with a single contextual form, captioned with the same "both actions spend one funding UTXO" hint. The only difference is "offline cannot query the chain and cannot broadcast with one click" — raw bytes are always shown, and it never pretends to have broadcast. The loaded primary capsule is used directly as share 1, with no request to add it again.

### 4.3 Code implementation boundaries
- `src/shared/manage.ts` (pure logic, no DOM dependency): `openFile` / `readOnChain` / `buildWithdraw` / `buildReschedule` / `buildClaim` / `downloadText`; the fee validation `validateFeeSats` and the default constant `DEFAULT_FEE_SATS` are also exported from here, shared by the online/offline UIs.
- `ChainReader` interface:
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
  - Online `src/client/chain-reader.ts`: goes through the public interfaces (via `src/client/api.ts`).
  - Offline `src/offline/chain-reader.ts`: everything is unavailable, and the UI shows raw bytes for the user to broadcast themselves.
  - `status` is optional: `pending` means only "submitted", and the UI must not display it as success.
- `src/client/main.ts` and `src/offline/main.ts` are thin UI layers sharing `src/shared/manage.ts`, diverging only on `ChainReader`.

### 4.4 Fee rules (two-tier rate, user-adjustable)

Classified by "when the broadcast happens", not by transaction name:

| Category | Transaction | Default fee | Broadcast timing |
|---|---|---|---|
| Immediate | Revoke `TX_cancel`, claim `TX_spend` | `ceil(size × current rate / 1000)` | signed and broadcast on the spot |
| Deferred | Creation `TX_lock`, new `TX_lock` re-established on reschedule | `max(500, ceil(size × current rate / 1000))` | signed now, broadcast only at maturity |

- **Single source for estimation only**: `estimateTxFeeSats(rate, { inputs, outputs })` in `src/shared/fee-rate.ts` computes by `bytes = inputs*148 + outputs*34 + 10` and `fee = ceil(bytes*rate/1000)` (following the sweep implementation); `FALLBACK_RATE_SATS_PER_KB = 1.0011` and `LONG_HORIZAN_FLOOR_SATS = 500` are in the same module. No fetch, no DOM, shared by online and offline; writing a second copy is forbidden.
- **Rate source and fallback**: in the online open flow, `fetchFeeRateSatsPerKb(network)` in `src/client/api.ts` first reads BananaBlocks' `GET {base}/policy` (an ARC-compatible mirror: 100 sat/kB on mainnet, identical to ARC, with lower latency and without WOC's tight rate limits), then cascades in parallel to each first-hop broadcaster (`broadcasterBases(network)` in `src/shared/config.ts`, i.e. the ARC nodes) `GET {base}/policy` and takes `policy.miningFee.satoshis / bytes * 1000` as the sat/kB rate — aligned with the broadcasters' own policy so low-fee transactions are not rejected by ARC on the first hop. The first successfully parsed response wins; when none is reachable or the shape does not match, it falls back to the static floor of `1.0011 sat/kB`; the UI states honestly in a hint that "the fallback value was used, please confirm yourself" and does not falsely claim to have the current rate. The testnet Banana policy returns 0, which the existing positive-rate check rejects and cascades to ARC testnet (1 sat/kB) without a special case.
- **Ten-year margin floor**: once a deferred fee is written into a signed transaction it cannot be changed for ten years, so a 500 sats margin is left by default; when the current rate estimate is higher, it follows upward.
- **Reschedule = two transactions, two rates**: `buildReschedule(file, pass, newLockTime, network, cancelFeeSats?, lockFeeSats?)` — `TX_cancel` uses the immediate dynamic fee, and the re-established `TX_lock` uses the deferred `max(500, dynamic)`; both default to `DEFAULT_FEE_SATS = 500`, which is backward compatible when omitted, and different values can be passed separately. Both the online and offline UIs split this into two input fields: "revoke transaction fee / new timelock fee".
- **Offline degradation**: the single-file offline page cannot fetch a rate and does not rewrite the estimation logic — the immediate input is prefilled with 500, and the deferred input is prefilled with the margin floor constant `LONG_HORIZAN_FLOOR_SATS` (available offline); both hints state "the network rate cannot be fetched offline, please adjust manually". After the user adjusts manually, the same construction in `src/shared/manage.ts` is still used.
- **Positive integers and dust**: `validateFeeSats(raw[, satoshis])` is shared online/offline and returns `ok` / `invalid` / `dust`; `satoshis - fee >= 546` (`P2PKH_DUST_SATS`) is retained, and claim is rejected when `available <= feeSats`. The copy is maintained uniformly by `FEE_COPY` in `src/shared/i18n.ts` (as zh/en pairs).
- **Omitted-argument compatibility**: `DEFAULT_FEE_SATS = 500` is still the sole source in `src/core/transactions.ts` and is re-exported by `src/shared/manage.ts`; old calls that omit fee remain byte-for-byte compatible.

---

## 5. Public on-chain interface contract (direct browser connection, no own server side)

| Purpose | Request | Response | Provider |
|---|---|---|---|
| Check confirmations | `GET {base}/tx/{txid}` · `accept: application/json` | `{ blockhash?, blocktime?, confirmations }`; 404 = **this provider's view lacks it** (no short-circuit — the next provider is consulted; only when both say 404 is `{found:false}` returned) | BananaBlocks → WhatsOnChain fallback |
| Check raw bytes | `GET {base}/tx/{txid}/hex` · `accept: text/plain` | plain hex text (trim, even-length check, lowercase conversion) | BananaBlocks → WhatsOnChain fallback |
| Broadcast (ARC) | `POST {arc}/tx` · `text/plain` body is `efHex` | `{ txid, txStatus, merklePath? }` | ARC public nodes (mainnet us-1 → eu-1; testnet v2 us-1) |
| Broadcast status | `GET {arc}/tx/{txid}` · `accept: application/json` | `{ txStatus, merklePath? }` | the same ARC node |
| Consensus clock (MTP) | `GET {base}/blocks?limit=11` · `accept: application/json` | 11 block entries' `time` (new→old); sort and take the median (index 5) | BananaBlocks (primary) |
| Consensus clock (fallback) | `GET https://api.whatsonchain.com/v1/bsv/{main\|test}/block/headers?limit=1` | the tip entry's `mediantime` | WhatsOnChain |
| Broadcast (fallback) | `POST https://api.whatsonchain.com/v1/bsv/{main\|test}/tx/raw` · `{"txhex": rawTxHex}` | `{ txid, messages }`; a 400 verdict (e.g. "Missing inputs") is folded into the error message | WhatsOnChain (on failure, guide the user to copy the raw bytes for external broadcast) |

- primary(main) = `https://bananablocks.com/api/v1`, primary(test) = `https://test.bananablocks.com/api/v1`; BananaBlocks runs on Cloudflare, offers a WOC-compatible mirror, and has none of the free-tier rate limits.
- fallback(main) = `https://api.whatsonchain.com/v1/bsv/main`, fallback(test) = `https://api.whatsonchain.com/v1/bsv/test` (tight free-tier rate limits, 429 observed in testing, hence demoted to the last resort).
- **404 does not short-circuit**: a 404 from the primary (BananaBlocks) only means "this provider's view does not have it yet"; `chainTx` keeps asking the next provider. Only when both return 404 does it return `found:false`; a 404 from one plus a hard failure from the other raises `ERR_CHAIN_UNAVAILABLE` (no claim of "not broadcast"). Raw-hex broadcasts land on WhatsOnChain and indexers see transactions at different times, so reads must be allowed to fall through across providers.
- **Broadcast order**: BRC-30 extended format (EF) goes to ARC `POST /tx`; raw hex falls straight back to WhatsOnChain `POST /tx/raw`. Banana's broadcast routes (including the WoC-compatible `/tx/raw`) refuse requests carrying a foreign-site `Origin` (403, anti-abuse, stated in the official docs); a pure browser app always sends `Origin`, so that hop is unusable from the app — `curl` without an Origin header is exactly what makes it pass in a probe. Probe the API from the official docs: `POST /tx`, `/tx/raw` and `/broadcast` are not Banana's broadcast endpoints.
- **MTP trails the local clock**: online, `chainMTP` reads the consensus clock for maturity judgement and the pre-broadcast check (see §3.4 "Consensus clock (MTP)") instead of relying solely on `Date.now() >= lockTime`. After the unlock moment MTP may lag by minutes up to two hours, and inside that window nodes reject the broadcast with `nLockTime is in the future` / `median-time-past`. The UI maps that rejection to an explicit "retry a bit later" message (`ERR_TX_NOT_FINAL`) instead of treating the transaction as invalid; in the same window the lock never enters any real node's mempool, so the claim reports "Missing inputs" — hence the claim form waits for the lock's first confirmation.
- The ARC base is given by `broadcasterBases(network)` in `src/shared/config.ts` and is a deployment config rather than a logic branch; old files without `efHex` skip ARC directly.
- Broadcast determination order: ARC submission + up to 3 status polls → WhatsOnChain fallback → `chainTx` on-chain verification. **202/200 counts only as "submitted"**, and the `status` of `ok: true` is determined by the on-chain query (`seen` / `mined` / `pending`).
- CORS has been tested: `access-control-allow-origin: *`, and the broadcast endpoints allow POST + Content-Type.
- All requests use `credentials:'omit'` + `AbortSignal.timeout` for timeout; errors are unified as `ApiError` (`ERR_CHAIN_UNAVAILABLE` / `ERR_TX_NOT_FOUND` / `ERR_BROADCAST_FAILED` / `ERR_TX_REJECTED` / `ERR_TX_NOT_FINAL`).
- **No own endpoints at all**: no `/api/*`, no Cookie, CSRF, Session, trusting parameters, and no server-side persistence.

---

## 6. Broadcast responsibility model (replacing the former Watchtower)

1. **A signed transaction is broadcast capability**: `TX_lock` / `TX_cancel` / `TX_spend` are all signed public transactions, and `rawTxHex` travels with the files. Whoever has the files can broadcast; the platform is not the only channel.
2. **Whoever benefits broadcasts**: after maturity the beneficiary clicks a button or copies the raw bytes themselves; for revoke/reschedule the settlor broadcasts the corresponding transaction themselves. The tool does not hold or send transactions on behalf of anyone.
3. **No promise of proxy broadcast or reminders**: the product copy does not say "automatic arrival of funds" or "maturity reminders". The only reliable broadcaster across ten years is the interested party themselves + the public on-chain interfaces.
4. **Honesty about failure**: when a broadcast is unsuccessful, report it truthfully and immediately provide a "Copy raw bytes" exit and public block explorer links; do not falsely claim it was submitted. `202` / `200` mean only "submitted"; success is shown only when `chainTx` verification passes.
5. **No need to block premature broadcast server-side**: nodes return `bad-txns-nonfinal` for transactions before MTP and reject them themselves; the page disables with a hint based on `lockTime`, and checks `chainMTP` before sending a broadcast (if MTP has not passed, show the copy and send nothing), with no server-side 425 gate needed.
6. **The broadcast path is an optional enhancement**: ARC requires the BRC-30 extended format (`efHex`). Old files without that field go directly to WhatsOnChain with no functional degradation; any retry sends the same bytes and never rebuilds the transaction from inputs.

---

## 7. Code change list

### Deletions
- the entire `src/worker/` directory (Worker endpoints, env, Watchtower, http utilities)
- `test/worker.test.ts`
- `registerWatchtower` in `src/client/api.ts` and all calls to own `/api/*` endpoints
- all wrangler bindings (R2 / DO / variables / Cron)

### Additions / rewrites
- `src/shared/config.ts`: `DEFAULT_NETWORK` deployment config
- `src/client/api.ts`, `src/client/chain-reader.ts`: change to direct connection to public interfaces
- `src/client/main.ts`: remove the proxy broadcast checkbox; self-service broadcast + copy raw bytes become first-class buttons
- `wrangler.toml`: purely static asset config (no `main` / bindings / Cron)
- `README.md` / `CONTRIBUTING.md`: sync with the no-server-side architecture

### Retained (not rewritten)
- `src/core/*`: cryptography and transaction construction (verified by golden vectors)
- `src/shared/manage.ts`, the `ChainReader` interface, and file-driven management logic
- `src/offline/*`: the offline recovery tool (which never depended on a server side)

### Acceptance
- `npm run check` (typecheck + oxlint + vitest) fully green
- `npm run build:offline` produces a single file, and the offline page opens local capsules and management files with both working
- `npx wrangler deploy --dry-run` passes (purely static)
- Key tests: hardened verification, reissuing capsules after management-file reschedule, passphrase unchanged, network adaptation

---

## 8. Versioning and deployment

- This is the first official release of this project, with format starting at `v1`. The draft-period R2 drafts/capsules/Seal are all test artifacts and are neither migrated nor compatible.
- Deployment: purely static assets, `npm run deploy` (`pnpm dlx wrangler@4` publishes assets → `trust.bitspv.com`; wrangler is not a repository dependency and is invoked through the pnpm store only when maintainers deploy; local preview uses `vite preview`). No Worker, no DO, no Cron, no server-side state.
- Network: the online deployment has been `mainnet` since 2026-12-05 (`DEFAULT_NETWORK`); to return to testnet, set it to `'testnet'` and rebuild/redeploy. The offline page adapts automatically by address prefix and needs no changes.
