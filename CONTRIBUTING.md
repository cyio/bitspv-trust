# Contributing to BitSPV Trust

This file is both the contribution guide and the project's engineering contract for
this repository (the former internal agent guidelines have been merged into it). The
authoritative design is [`DESIGN.md`](DESIGN.md) (`DESIGN.en.md` in English); read it
before proposing structural changes. If you are changing the on-disk file format,
read [`docs/format-v1/README.md`](docs/format-v1/README.md) first — that document is
the normative external contract.

BitSPV Trust is a static, client-side application with no server side. Changes that
conflict with the zero-server product definition will not be accepted.

## Environment

- **Node.js >= 22.18** — see `engines` in `package.json` and `.node-version`.
- **pnpm 10** — the version is pinned by the `packageManager` field; dependencies are
  resolved through `pnpm-lock.yaml`.
- **Bun** — the `typecheck` script runs `bun check --no-script` (for both the main and
  the offline tsconfig), so bun must be on your `PATH` even though the other tools are
  invoked through npm/pnpm.
- No backend, database, or credentials are needed for development.

## Checks

Before opening a pull request, run:

```bash
pnpm install          # only needed in a clean checkout without dependencies
pnpm run check
```

`pnpm run check` runs, in order: `typecheck` (bun, main + offline configs), `lint`
(oxlint over `src`, `test`, `scripts`), and `test` (vitest run, including the golden
vectors). All of them must be green. Do not bypass a failing check.

`pnpm run dev` is a build plus `vite preview` of the static output — there is no HMR.

## Engineering constraints — read before proposing changes

1. **Zero server side is non-negotiable.** No Worker, R2, Durable Object, Cron job,
   session, account, draft storage, server-side copy of a file, or relay/broadcast
   queue. The frontend is purely static and can be hosted on any static site. The
   settlor's management file and the beneficiary capsule are never uploaded anywhere.
   If a feature seems to need server state, open an issue first instead of shipping it.

2. **Timelocks use transaction-level `nLockTime + nSequence` (< `0xFFFFFFFF`).**
   `OP_CLTV` / `OP_CSV` are forbidden: after Genesis they degrade to `OP_NOP2` /
   `OP_NOP3`, so script-level locking does not work on mainnet (argument in
   `DESIGN.md` §3.4).

3. **1-of-1 custody never uses Shamir.** The SDK's `toKeyShares` requires
   `threshold >= 2 && totalShares >= 2` and throws on `(1,1)`. A single beneficiary
   holds the complete private key directly (`splitBeneficiaryKey`); only 2-of-2 and
   2-of-3 use the SDK-native Shamir implementation.

4. **Claim exit stays protocol-neutral.** The payout address is supplied by the
   beneficiary at claim time (typed in, or their own BRC-100 wallet). Ecosystem help
   may list several wallets in an optional layer; it must not couple to BitSPV Pay or
   any specific product.

5. **`src/core/*` is the single engine source.** It is shared by the online SPA and the
   single-file offline page; neither writes a second copy of key derivation, sharding,
   transaction construction, or file encryption. Any change under `src/core/` must be
   accompanied by updated golden-vector tests in `test/` covering the new behavior.

6. **Online/offline parity.** File-driven management logic lives in
   `src/shared/manage.ts`. Only the `ChainReader` differs: online talks to public APIs;
   offline reports the capability as unavailable and shows the raw transaction for the
   user to broadcast themselves. Never duplicate revoke / reschedule / claim logic in
   the offline page — the only permitted difference is the "can read chain / one-click
   broadcast" enhancement.

7. **`wrangler.toml` root-level keys must precede the first table header.**
   `name` / `routes` / `preview_urls` written after `[assets]` / `[observability]` are
   silently swallowed by wrangler with no deploy error. Keep the config purely static:
   no `main`, bindings, migrations, or crons.

8. **The deployed asset name matches the repository name** (`bitspv-trust`); do not
   leave a stale name behind in the config.

9. **Funding returns a raw transaction: deliver immediately, no confirmation gate.**
   A BSV `txid` is invariant across packing; orphaned blocks and reorgs do not change
   it, and the `TX_lock` signed on the spot is byte-identical to one signed after six
   confirmations. As soon as the funding raw transaction is in hand, generate and
   download `.trust.json` + `trust-manager.json` locally; the confirmation count is
   only a non-blocking badge on the page. The client must also broadcast the funding
   raw transaction as a fallback in case the wallet did not.

10. **Whoever benefits broadcasts.** No rebroadcasting, watchtowers, reminders, or
    cron jobs are promised. The signed `rawTxHex` travels with the files, so anyone who
    holds them can broadcast. `BroadcastResponse.status` has exactly three values —
    `seen`, `mined`, `pending` — and `pending` must never render as success; only
    on-chain verification counts as success. On broadcast failure, tell the user
    plainly and offer a raw-hex copy escape hatch so they can broadcast elsewhere.
    Premature broadcast needs no server-side gate: consensus `IsFinal` prevents an
    unexpired transaction from mining, so the page simply disables the button until
    `lockTime`.

11. **Network-adaptive: never hardcode `'testnet'` in logic.** Online creation uses
    `DEFAULT_NETWORK` in `src/shared/config.ts` (a deployment setting; changing it and
    rebuilding is all it takes to switch between mainnet and testnet). Offline infers
    the network from the address prefix via `networkOfAddress(slot.holdingAddress)`.
    Public API base URLs derive from that network, so switching networks needs no
    client change.

12. **Reschedule = withdraw + re-create (hard reschedule); there is no soft
    reschedule.** Old signatures never die on-chain, so re-signing the same UTXO with
    `rev+1` would leave already-distributed old files valid under the old date — not
    what users expect. Withdrawal supports paying any address (blank means back to the
    holding address). Offline reschedule must re-emit a fresh `.trust.json` from the
    management file's `encryptedShares`, keeping the beneficiary's passphrase
    unchanged.

13. **Copy is plain-spoken and mechanism-first.** Describe mechanisms a user can
    check — local generation, files not uploaded, the interested party broadcasting at
    maturity, transactions queryable on-chain. Do not use "secure", "trusted",
    "military-grade", or similar claims, and do not promise relay broadcasting,
    reminder emails, or an account system.
    - **Chinese and English change together.** Every user-facing string is a
      `{zh,en}` pair maintained through `l()` / `t()` in `src/shared/i18n.ts`, shared
      by the SPA and the offline page. Public API and SDK error codes stay in English
      (`ApiError.code` is a contract and a test assertion) and are mapped to the
      current language via `apiErrorMessage()`. Change both languages in one commit.
    - **Fixed glossary — do not invent synonyms:** capsule, passphrase, holding
      address, share combine, slot, settlor. Demo-only controls must be labelled as
      demos; do not label them as "prototype".

## Pull requests

Keep changes scoped. In the PR description, state what the change touches, whether it
affects the `src/core` contract (and which golden vectors were updated), and whether
the zh/en copy was changed in pairs. Include the `pnpm run check` result.

## License

By contributing you agree that your contributions are licensed under the Apache
License 2.0 (see [`LICENSE`](LICENSE)).
