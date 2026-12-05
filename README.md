> **Language / 语言:** [English](README.md) · [简体中文](README.zh-CN.md)

# BitSPV Trust (v1 · Local-First · No server side)

A time-locked fund arrangement with no server side: the settlor deposits funds and sets a date; before that date the funds can be revoked or rescheduled, and after it they are paid to the beneficiary's address as agreed. Under the hood: standard P2PKH addresses + transaction-level `nLockTime + nSequence` + off-chain private key shards. **Files are generated on the spot at payment; the browser connects directly to public free APIs; whoever benefits broadcasts.**

## Properties

- **The files are the only product**: `.trust.json` (the beneficiary capsule) and `trust-manager.json` (the settlor's management file) are self-contained. If the platform disappears for ten years, the files alone still let you verify the capsule, collect funds, combine shards, claim, revoke, and reschedule.
- **No server side**: no Worker, R2, DO, Cron, accounts, or relay queue. The frontend is purely static assets; on-chain reads connect directly to public free APIs (WhatsOnChain, with BananaBlocks fallback), and broadcasts try public ARC nodes first, then fall back to WhatsOnChain. The browser makes no requests to any server we operate.
- **Whoever benefits broadcasts**: at maturity the beneficiary clicks "Broadcast" in the page, or copies `rawTxHex` and broadcasts it through any block explorer or wallet. **No relay broadcasting and no reminders are promised** — over ten years the only reliable broadcaster is the interested party plus the public on-chain APIs.
- **30-second delivery**: once the wallet payment returns the raw transaction, the browser signs `TX_lock` locally and downloads all files immediately; the confirmation count is only a status badge on the page and does not block delivery.
- **Zero-knowledge keys**: 1-of-1 holds the complete private key directly; 2-of-2 / 2-of-3 use `@bsv/sdk`'s native Shamir. Private keys, shards, and the VMK are generated and used only locally.
- **Claim neutrality**: the payout address is supplied by the beneficiary at that time; no specific wallet is required.

## Risks you accept

- **The files are the money.** No account, no server-side copy, no recovery channel. If both files and their passphrases are lost, the funds stay locked on-chain. Back both files up, separately.
- **Passphrases cannot be reset.** There is no recovery path, and no one can reissue them.
- **Someone must broadcast at maturity.** The tool does not relay and does not remind. Tell the beneficiary what to do and when.
- **Public APIs can fail.** Reads and broadcasts go through third-party services. On-chain state is the only source of truth; the page reports what it can verify and says so when it cannot.
- **No warranty.** The software is provided "as is", without warranty of any kind. See `LICENSE`.

## Prerequisites

- **Node.js >= 22.18** (see `engines` in `package.json` and `.node-version`).
- **pnpm 10** (pinned by the `packageManager` field).
- **Bun** — required by the `typecheck` step of `pnpm run check`.

## Quick start

```bash
git clone https://github.com/cyio/bitspv-trust.git
cd bitspv-trust
pnpm install
pnpm run check         # typecheck + lint + golden vector tests
pnpm run dev           # build + vite preview of the static site (no HMR)
pnpm run build:offline # public/bitspv-trust-offline.html (single file, sha256 included)
pnpm run deploy        # static assets only → trust.bitspv.com
```

`pnpm run dev` builds the client and serves the output with `vite preview`; there is
no hot module replacement.

`build:offline` is deterministic: the build id comes from the source, not the clock. Each tagged release attaches the same file plus its `.sha256`, so you can rebuild from the tag and compare.

## Architecture

| Directory | Responsibility |
|---|---|
| `src/core/` | Pure TS core engine: key derivation and sharding, construction of the three transaction types, capsule verification and share combine, management files. **Shared by the online and offline builds; hardened in place, not rewritten.** |
| `src/shared/` | Bilingual copy, formatting, `manage.ts` file-driven management logic, `config.ts` deployment network config, `ChainReader` interface splitting online/offline capability. |
| `src/client/` | Online SPA: landing page (two entry points: create / open a file) + three-step wizard + state-driven workspace + ChainReader that talks directly to public APIs + BRC-100 funding path. |
| `src/offline/` | Single-file offline recovery tool: same capabilities as the online site; the offline ChainReader only verifies locally and shows the raw transaction for the user to broadcast. |
| `test/` | Golden vectors: nLockTime/nSequence semantics, Shamir thresholds, 1-of-1 direct seal, encrypted envelope, management file, file-driven management logic. |

There is no `src/worker/`; `wrangler.toml` contains only `[assets]` static asset configuration, with no bindings / Cron / secrets.

## Documentation

- `DESIGN.en.md` — **current technical design (the single contract)** · [简体中文](DESIGN.md)
- `docs/format-v1/README.md` — file format contract v1: field tables, JSON Schema, fixtures, verification steps
- `THIRD-PARTY-NOTICES.md` — licenses of bundled dependencies (`@bsv/sdk` is Open BSV License v6)
- `CONTRIBUTING.md` — engineering constraints and contribution guide
- `SECURITY.md` — security policy and how to report a vulnerability

## License

BitSPV Trust is released under the [Apache License 2.0](LICENSE). The single-file
offline bundle embeds `@bsv/sdk`, which is distributed under the Open BSV License v6
and may only be used on the BSV Blockchain — see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).


> Status: first official design, deployed as static assets at `trust.bitspv.com` (`pnpm run deploy`). The online build has run on **mainnet** since 2026-12-05 (`DEFAULT_NETWORK = 'mainnet'` in `src/shared/config.ts`); testnet capability remains available in local dev builds by switching that deployment config and rebuilding. Draft-phase artifacts are test items and are not migrated.
