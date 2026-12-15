# BitSPV Trust — v1 File Format Contract

**Audience:** developers of third-party / open-source recovery tools. BitSPV Trust is a
*file-is-state* product: the two files described here are the complete, self-contained
sovereign copies of an arrangement. No server, account, or backend copy exists. This
document is the external interface for reading, verifying and (where permitted)
reconstructing those files independently of the BitSPV web app.

**Status:** normative for `v1`. The format strings are fixed; a corrupt `digest`
does **not** bump the version — the same file is rejected as damaged.

## 0. Source of truth

Everything below is derived from these repository files (paths relative to the repository root):

| Source | What it defines |
|---|---|
| `src/core/types.ts` | `Capsule`, `Slot`, `Scheme`, `TimelockTxInfo`, `EncryptedShare`, scheme helpers |
| `src/core/digest.ts` | `digest` computation, formatting and verification |
| `src/core/capsule.ts` | capsule parse / verify / combine; single-slot and transaction consistency rules |
| `src/core/manager.ts` | manager-file build / parse / unseal; structural field checks |
| `src/core/keys.ts` | PBKDF2 parameters, WIF vs. Shamir share handling |
| `src/core/transactions.ts` | `nLockTime` / `nSequence` construction and `inspectTx` |
| `DESIGN.md` §3.0–§3.2 | file contract, verification order, single-slot rule |

Where a statement below cannot be fully pinned down by the implementation, it is called
out in [§10 Ambiguities](#10-implementation-ambiguities-read-before-implementing-a-strict-reader)
rather than silently normalized. That section is part of the contract.

## 1. The two file types

| | Beneficiary capsule | Settlor manager file |
|---|---|---|
| `format` value | `bitspv-trust-capsule/v1` | `bitspv-trust-manager/v1` |
| Typical filename | `share-N.trust.json` | `trust-manager.json` |
| Holder | beneficiary | settlor |
| Secret material | one encrypted WIF (1-of-1) or Shamir backup share | passphrase-sealed VMK + all encrypted share copies |
| Public material | addresses, amounts, `lockTime`, signed `rawTxHex` | same slots + raw funding transactions |
| Main core entry points | `parseCapsule` → `verifyCapsule` | `parseManagerFile` (digest verified inside) |
| Uploaded anywhere? | **Never** | **Never** |

**Verification order (both files):** parse JSON → **verify `digest` first** → only then
run structural / semantic checks. A missing, malformed, or mismatched digest is treated
as *"file corrupted or incomplete — please re-download the original file"* and
**short-circuits all other checks** (`verifyCapsule` in `capsule.ts:38-42`;
`parseManagerFile` in `manager.ts:137-147`). JSON Schema validation is an optional
additional layer and must not be used as a substitute for digest verification.

## 2. Digest specification (normative)

### 2.1 Definition

For a parsed file object `F` (a plain JSON object):

1. Let `C` be a **shallow copy** of `F`; delete property `digest` from `C`.
2. Let `J = JSON.stringify(C)` — compact JSON, no added whitespace, property order
   preserved from the parsed object. The digest is *not* the hash of the file bytes on
   disk (pretty-printing or a trailing newline is irrelevant); it is the hash of this
   re-serialized object.
3. Let `H = SHA-256(UTF-8(J))` (WebCrypto `crypto.subtle.digest('SHA-256', …)`), 32 bytes.
4. Encode `H` as lowercase hex: for each byte, `byte.toString(16).padStart(2, '0')`,
   concatenated in order → exactly 64 characters.
5. `digest = "sha256:" + hex` — pattern `^sha256:[0-9a-f]{64}$` (lowercase only).

`digest` is placed last by `withDigest` / `withCapsuleDigest`, but since it is deleted
before hashing, its position does not matter. Files are serialized and parsed by this
codebase, so key order round-trips; **manually reordering keys changes the digest and
produces a corruption warning — this is expected behavior**, not a version mismatch.

### 2.2 Core implementation, checked line by line

| Step | This document says | `src/core/digest.ts` |
|---|---|---|
| Prefix | `sha256:` | `DIGEST_PREFIX = 'sha256:'` (11) |
| Syntax | `^sha256:[0-9a-f]{64}$` | `DIGEST_RE` (13) |
| Hex encoding | lowercase, 2 chars/byte, zero-padded | `toHex()` (15–17) |
| Input | shallow copy with `digest` removed | `computeFileDigest`: `const copy = {...value}; delete copy.digest` (24–25) |
| Serialization | `JSON.stringify(copy)`, UTF-8 | `new TextEncoder().encode(json)` (26–27) |
| Hash | SHA-256 via WebCrypto | `crypto.subtle.digest('SHA-256', …)` (27) |
| Output | prefix + hex | `DIGEST_PREFIX + toHex(new Uint8Array(hash))` (28) |
| Write | compute, then append `digest` | `withDigest` (32–35) |
| Missing/malformed digest | rejected as corrupted | `digestErrorOf`: non-string or `!DIGEST_RE.test(raw)` → "缺少有效的 digest 字段（v1 必填）：文件已损坏或不完整，请重新下载原始文件" (42–45) |
| Mismatch | rejected as corrupted | `expected !== raw` → "digest 校验失败：文件已损坏或不完整，请重新下载原始文件" (46–49) |
| Success | `null` | `return null` (50) |

`verifyCapsule` calls `digestErrorOf` and returns immediately on error (`capsule.ts:39-40`);
`parseManagerFile` calls it and throws immediately (`manager.ts:146-147`).

### 2.3 Independent digest verification (pseudocode)

```text
function verify_digest(file):                 # file = parsed JSON object
    d = file["digest"]
    if d is not a string or d does not match /^sha256:[0-9a-f]{64}$/:
        return CORRUPTED("missing or invalid digest")     # short-circuit
    copy = shallow_copy(file)
    remove copy["digest"]
    j = json_stringify_compact(copy)          # insertion order as parsed; no pretty print
    h = sha256(utf8_encode(j))                # 32 bytes
    expected = "sha256:" + lowercase_hex(h)   # pad every byte to 2 chars
    if expected != d:
        return CORRUPTED("digest mismatch")   # short-circuit
    return OK

# caller:
result = verify_digest(file)
if result is CORRUPTED: stop — do not trust any other field in the file
otherwise: run schema validation and the format-specific semantic checks below
```

## 3. Beneficiary capsule — `bitspv-trust-capsule/v1`

### 3.1 Top-level fields

| Field | Type | Required | Semantics / constraints |
|---|---|---|---|
| `format` | string literal | Yes | Exactly `bitspv-trust-capsule/v1`. `parseCapsule` rejects anything else. |
| `trustId` | string | Yes | Non-empty arrangement ID; identical across all shares of one arrangement. |
| `title` | string | Yes (TS type) | Human-readable title. Note: `verifyCapsuleShape` does not check it (see §10). |
| `createdAt` | number | Yes (TS type) | Creation time in Unix seconds. Not range-checked at runtime on capsules (§10). |
| `scheme` | object | Yes | See §5.1 — includes `shareIndex` on capsules only. |
| `slots` | array of `Slot` | Yes | **Exactly one element in v1** (§6). |
| `keyMaterial` | object | Yes | `{ encryptedShare: EncryptedShare }` — the beneficiary's sealed credential. |
| `message` | string | No | Local-only note; must not contain email or identity information (product rule). |
| `digest` | string | **Yes** | `sha256:<64 lowercase hex>`; see §2. Mandatory for any file, even though the TS type marks it optional for in-memory construction (§10). |

### 3.2 Semantic checks a conforming reader should perform after digest verification

`verifyCapsule` → `verifyCapsuleShape` (`capsule.ts:45-125`) validates:

- `format` and non-empty `trustId`; `slots.length === 1`.
- Scheme tier consistency (§5.1) and `1 <= shareIndex <= totalShares`.
- Per slot: `lockTime >= 500_000_000`; `1 <= sequence < 0xFFFFFFFF`.
- `rawTxHex` parses; its `lockTime` equals the declared `lockTime`; **every** input
  sequence equals the declared `sequence`; its computed txid equals `timelockTx.txid`.
- The first output's locking script equals `P2PKH(beneficiaryAddress).toHex()`.
- Reserved fee `= declared satoshis − output[0].satoshis` must be in `0..1000`.
- `beneficiaryPubKey` must derive to `beneficiaryAddress` using the network inferred
  from `holdingAddress` (`/^[mn]/` → testnet, otherwise mainnet).

A disagreement on any of these means the file's *metadata* is inconsistent — distinct
from a digest failure, which means the file is damaged. Both must be rejected; only the
error category differs.

## 4. Settlor manager file — `bitspv-trust-manager/v1`

### 4.1 Top-level fields

| Field | Type | Required | Semantics / constraints |
|---|---|---|---|
| `format` | string literal | Yes | Exactly `bitspv-trust-manager/v1`. |
| `trustId` | string | Yes | Non-empty; matches the corresponding capsule(s). |
| `title` | string | Yes | `parseManagerFile` requires a string (may be empty). |
| `createdAt` | number | Yes | Finite number (Unix seconds by convention). |
| `scheme` | object | Yes | `{ kind, threshold, totalShares }` — **no `shareIndex`** (§5.2). |
| `slots` | array of `Slot` | Yes | **Exactly one element in v1** (§6). Same slot data as the capsule, including the signed `TX_lock`. |
| `managerSeal` | `EncryptedShare` | Yes | Passphrase-sealed `hex(VMK)`; VMK is 32 bytes → 64 hex chars plaintext. Unsealed with the *manager* passphrase, which must differ from the beneficiary passphrase. |
| `sourceTxs` | object (`slotId` → hex string) | Yes | Raw funding transaction hex for each slot (≥ 40 hex chars); lets `buildCancelTx` rebuild inputs offline. `parseManagerFile` enforces one entry per slot ID. |
| `encryptedShares` | array of `EncryptedShare` | Yes | Non-empty. Sealed share copies from creation time, **byte-identical** to the corresponding capsules' `keyMaterial.encryptedShare`. Used to reissue capsules after an offline reschedule without changing the beneficiary passphrase. |
| `digest` | string | **Yes** | `sha256:<64 lowercase hex>`; §2. |

`parseManagerFile` checks structure only: it validates field presence/types, slot field
presence/types (including `sourceTxid` as 64 hex, `sourceVout` as non-negative integer,
`rawTxHex` as non-empty hex), `managerSeal` / `encryptedShares` envelope shape, and the
presence of each slot's funding transaction. It does **not** re-verify the signed
transaction's consistency (see §10).

## 5. Shared structures

### 5.1 `Scheme`

| Field | Capsule | Manager | Type | Semantics |
|---|---|---|---|---|
| `kind` | Yes | Yes | enum `"1-of-1" \| "2-of-2" \| "2-of-3"` | Recovery tier. |
| `shareIndex` | Yes | No | integer `1..totalShares` | 1-based index of this share; `1-of-1` is always 1. Only capsules carry it. |
| `threshold` | Yes | Yes | integer | Shares required to combine (1 or 2). |
| `totalShares` | Yes | Yes | integer | Shares issued (1, 2 or 3). |

| Tier | `threshold` | `totalShares` | Key material | Notes |
|---|---|---|---|---|
| `1-of-1` | 1 | 1 | Full WIF, sealed directly | **Never** uses Shamir: the SDK requires `threshold >= 2 && totalShares >= 2`. |
| `2-of-2` | 2 | 2 | SDK Shamir backup share | Both shares required. |
| `2-of-3` | 2 | 3 | SDK Shamir backup share | Any two shares suffice; SDK integrity tag rejects mixed-arrangement shares. |

`shareIndex` must not repeat across the capsules of one set, and the set must contain at
least `threshold` capsules (`verifyCapsuleSet`). The JSON Schemas pin the exact
`threshold` / `totalShares` for each `kind`; see §10 for how this is stricter than the
runtime verifier.

### 5.2 `Slot` (identical shape in both files)

| Field | Type | Required | Semantics / constraints |
|---|---|---|---|
| `slotId` | string | Yes | Non-empty; keys `sourceTxs` in the manager file. |
| `label` | string | Yes (TS type) | Human-readable slot label. |
| `holdingAddress` | string | Yes | Settlor-controlled P2PKH address; funds parked here pre-maturity. Its prefix selects the network for pubkey derivation (`m`/`n` → testnet). |
| `beneficiaryAddress` | string | Yes | Beneficiary P2PKH address; destination of `TX_lock` and must be derivable from `beneficiaryPubKey`. |
| `satoshis` | number | Yes | Declared UTXO value in satoshis (`> 0` in manager parser). |
| `lockTime` | integer | Yes | Unix seconds, `>= 500_000_000`; equals the signed transaction's `nLockTime`. |
| `sequence` | integer | Yes | Revision number; `>= 1` and `< 0xFFFFFFFF` so `nLockTime` is active; equals every input sequence in the transaction. |
| `timelockTx` | object | Yes | See §5.3. |
| `beneficiaryPubKey` | string | Yes | Compressed public key (hex) deriving to `beneficiaryAddress`. |
| `sharePubKeys` | string[] | Yes | Opaque in v1; the reference implementation emits an empty array. Only the array shape is validated. |

### 5.3 `TimelockTxInfo`

| Field | Type | Required | Semantics / constraints |
|---|---|---|---|
| `sourceTxid` | string | Yes | TXID of the funding transaction (64 hex chars; explicitly checked in `manager.ts`). |
| `sourceVout` | integer | Yes | Non-negative output index of the UTXO in the source transaction. |
| `rawTxHex` | hex string | Yes | Fully signed `TX_lock` (P2PKH input from `holdingAddress`, output to `beneficiaryAddress`, `nLockTime` and `nSequence` set). Travels with the file; **whoever obtains it can broadcast it** once mature — no platform relay exists. |
| `txid` | string | Yes | TXID of `rawTxHex`; capsule verification recomputes it and requires equality. |
| `efHex` | hex string | No | Optional BRC-30 Extended Format serialization of the same signed transaction. Generated at signing time and used for ARC-compatible broadcast; v1 files without it remain valid and fall back to `rawTxHex`. |

### 5.4 `EncryptedShare` (envelope used by `keyMaterial.encryptedShare`, `managerSeal`, `encryptedShares[]`)

| Field | Type | Required | Semantics / constraints |
|---|---|---|---|
| `kdf` | string literal | Yes | `"pbkdf2-sha256"` only. |
| `iterations` | integer | Yes | `1..8_000_000` (manager parser). Current `sealShare()` writes **600,000** (OWASP lower bound for PBKDF2-SHA256); older files decrypt using their **own stored value** — no migration is needed. |
| `salt` | string | Yes | Non-empty Base64. Current generator: 16 random bytes. |
| `iv` | string | Yes | Non-empty Base64. Current generator: 12 random bytes. |
| `ciphertext` | string | Yes | Non-empty Base64. AES-256-GCM; plaintext is a WIF, a Shamir backup share, or `hex(VMK)` for `managerSeal`. |

Key derivation: PBKDF2-HMAC-SHA256 over the UTF-8 passphrase with the stored salt and
iteration count derives a 256-bit AES-GCM key; AES-GCM uses the stored IV. Decryption
with the wrong passphrase, tampered ciphertext, or a damaged file all fail closed —
`unsealManagerVmk` returns `null` without distinguishing the reason.

## 6. Single-slot rule

`slots.length` is **always exactly 1** in v1. Both `verifyCapsule` and
`parseManagerFile` reject lengths other than 1 (empty: "at least one slot"; >1:
"v1 only supports one slot"). The array shape is deliberately retained for forward
compatibility — do not replace it with a single object in third-party readers.

## 7. Timelock semantics and broadcasting

- `lockTime` is interpreted as **Unix seconds** by the consensus rules when
  `>= 500_000_000` (below that it would be a block height). Files must use the Unix
  seconds form.
- `nSequence` must be `< 0xFFFFFFFF` to activate `nLockTime`; `= 0xFFFFFFFF` makes the
  transaction immediately final and is rejected by v1 verification. The value is also
  used as a revision number.
- Maturity is decided by nodes via **BIP-113**: a transaction is final once its
  `lockTime` is not greater than the median time past (MTP) of the previous 11 blocks.
  The file format stores only `lockTime`; no code in this repository evaluates MTP —
  it is a consensus rule applied by the network. Before maturity a node rejects the
  broadcast with `bad-txns-nonfinal`.
- `rawTxHex` is pre-signed and self-contained. **Anyone who holds it can broadcast it**
  to any public broadcaster/explorer once mature; the product neither offers nor
  promises a relay service. The same applies to settlor cancel/reschedule transactions.
  When `efHex` is present, the online client sends it to ARC-compatible broadcasters
  first and falls back to `rawTxHex` on WhatsOnChain; older files without `efHex`
  go straight to WhatsOnChain.
- Script-level `OP_CLTV` / `OP_CSV` are deliberately **not** used (post-Genesis they are
  `OP_NOP2` / `OP_NOP3` on BSV mainnet); the lock is transaction-level.

## 8. Schemas and fixtures

| File | Purpose |
|---|---|
| `capsule-v1.schema.json` | JSON Schema 2020-12 for `bitspv-trust-capsule/v1` |
| `manager-v1.schema.json` | JSON Schema 2020-12 for `bitspv-trust-manager/v1` |
| `fixtures/valid-capsule.json` | Valid 2-of-3 capsule, generated with the repo's core functions |
| `fixtures/valid-manager.json` | Valid matching manager file |
| `fixtures/tampered-capsule.json` | Same capsule with one ciphertext character changed; digest left untouched → must be rejected as corrupted |

Regenerate and self-check all fixtures with:

```sh
cd apps/trust
bun scripts/gen-format-fixtures.ts
```

`scripts/gen-format-fixtures.ts` is both the generator and the verifier: it builds each
file using the repository's own `withCapsuleDigest` / `buildManagerFile` /
`sealShare` / `splitBeneficiaryKey` / `buildTimelockTx`, writes them, reads them back
from disk, then asserts that `parseCapsule` + `verifyCapsule` pass for the valid capsule,
`parseManagerFile` passes, the VMK unseals **and** `verifyManagerPassphrase` accepts the
file (the holding address re-derived from the unsealed VMK equals `slots[0].holdingAddress`),
the sealed shares unseal into the recorded `beneficiaryAddress` / `beneficiaryPubKey`, and
`verifyCapsule` rejects the tampered capsule with **exactly one** "文件已损坏" digest
error (proving the short-circuit). `test/format-fixtures.test.ts` re-runs the same
workbench flow (`openFile` → `verifyManagerPassphrase` → `buildClaim`) against the
committed bytes, so a stale fixture fails CI rather than the UI. All keys are freshly
generated, testnet-shaped and harmless; the passphrases printed in the script are public
fixture values.

Fixture passphrases are public and testnet-only: manager file
`fixture-manager-passphrase`, beneficiary credentials
`fixture-beneficiary-passphrase` (2-of-3, any two shares combine).

Recommended validation sequence for a third-party tool:

1. Parse JSON.
2. Verify `digest` as in §2 — stop on failure.
3. Validate against the matching JSON Schema (optional but recommended).
4. Run the semantic checks of §3.2 / §4 (especially the capsule's transaction consistency checks).
5. Only then attempt decryption with a user-supplied passphrase.

## 9. Compatibility notes

- The `format` strings are frozen at `/v1`; digest failures do not produce a new
  version string. Pre-release/draft artifacts from before v1 are test items and are
  not migrated or supported.
- `encryptedShares` and `digest` are mandatory from v1 onward.
- There is no server-side copy, no account, and no recovery service: every capability
  a recovery tool needs must be derivable from these files plus public chain data.
- Network is not hardcoded in file contents: offline readers infer it from
  `holdingAddress` (`/^[mn]/` → testnet, otherwise mainnet).

## 10. Implementation ambiguities (read before implementing a strict reader)

These are places where the spec would like to be precise but the current implementation
leaves room, or where the JSON Schemas are deliberately stricter than a runtime check.
They are reported, not resolved by this document:

1. **`digest` typing vs. file requirement.** In `types.ts` `Capsule.digest` is optional
   (to accommodate hand-built in-memory objects such as `buildClaim`), while
   `ManagerFile.digest` is required and both file validators reject a missing digest.
   For files, `digest` is mandatory; the optional type is an implementation detail.
2. **Uneven capsule vs. manager validation.** `verifyCapsuleShape` does **not** check
   `title`, `createdAt`, `label`, `sharePubKeys` contents, `encryptedShare` fields,
   `sourceTxid` shape, `sourceVout`, or `timelockTx.txid` format. `parseManagerFile` /
   `checkSlot` / `checkEncryptedShare` do check most of these. The Schemas take the
   union of both validators' constraints, so a capsule that passes `verifyCapsule`
   may still contain structurally odd values in those fields.
3. **Manager file has no transaction-consistency check.** `parseManagerFile` never calls
   `inspectTx`, does not compare `lockTime` / `sequence` / `txid` to `rawTxHex`, does not
   check the output script or pubkey derivation, and only requires `sequence` to be
   finite. A manager file whose `rawTxHex` disagrees with its slot metadata still
   parses. Third-party tools should apply the §3.2 checks themselves if they rely on
   the manager's transaction data.
4. **`sequence` bounds differ.** Capsule verification requires
   `1 <= sequence < 0xFFFFFFFF`; manager parsing only requires a finite number. The
   Schemas encode the stricter capsule rule for both formats.
5. **Scheme numbers are pinned in the Schemas.** `schemeOf()` / `splitBeneficiaryKey()`
   always emit `threshold = 1` for 1-of-1 and `threshold = 2` for the Shamir tiers,
   with `totalShares = 1 / 2 / 3`. But `verifyCapsuleShape` only enforces
   `threshold >= 2 && totalShares >= threshold` for non-1-of-1 (so e.g. a 2-of-3 with
   `threshold = 3` would pass capsule verification), and `parseManagerFile` only checks
   that both are integers. The Schemas pin the values produced by the generator; this
   is a normalization, not behavior the runtime verifier currently guarantees.
6. **Numeric types.** Runtime checks use `Number.isFinite` / comparisons, not integer
   checks. The Schemas declare `createdAt`, `lockTime`, `sequence` and (in the scheme)
   counts as `integer` because they are semantically integral; `satoshis` remains
   `number` with `exclusiveMinimum: 0`.
7. **`timelockTx.txid` format.** No regex is applied; it is verified only by equality
   with the computed txid of `rawTxHex` (capsule path). The Schemas therefore require a
   non-empty string rather than a 64-hex pattern. `sourceTxid` *is* regex-checked in
   `manager.ts` and is constrained accordingly.
8. **`sharePubKeys` semantics.** v1 defines no meaning for the elements; the reference
   implementation emits `[]`. The Schemas require an array of strings but allow it to
   be empty.
9. **BIP-113 maturity is external.** The file stores `lockTime` only; whether a
   transaction is actually spendable depends on node MTP at broadcast time, not on any
   field in the file. The product UI only disables buttons; it does not enforce
   maturity cryptographically.
10. **Extra properties.** The runtime parsers ignore unknown fields; the Schemas do not
    set `additionalProperties: false`. Adding private metadata is therefore not
    contract-violating, but readers must not depend on it.
