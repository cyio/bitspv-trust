# Security Policy

BitSPV Trust is a client-side, static application. It has no server side of its own: no accounts, no sessions, no databases, no relay or broadcast queue, and no server that receives or stores a settlor's management file or a beneficiary capsule. The frontend is published as static assets, and browser-side on-chain reads and writes go directly to public third-party APIs.

## Scope

Because there is no backend, the practical attack surface is limited to:

- **Client-side cryptography and transaction construction** in `src/core/` — key derivation, Shamir sharding, P2PKH transaction building with `nLockTime + nSequence`, and the encryption and verification of capsules and management files.
- **Third-party on-chain interfaces** — responses from WhatsOnChain and BananaBlocks (the read fallback), and broadcast endpoints, which the browser consumes directly. Relevant issues include malformed responses, availability dependencies, and anything that could make the UI misrepresent on-chain state.
- **The static delivery channel** — the published assets themselves and the single-file offline build.

Bugs in third-party services or in a user's own wallet are out of scope for this repository, but reports showing how they affect BitSPV Trust are welcome.

## Reporting a vulnerability

Please report suspected vulnerabilities privately using GitHub's private vulnerability reporting: open this repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue for a suspected vulnerability.

Where possible, include:

- a description of the issue and its impact;
- steps to reproduce, including the network (testnet / mainnet) and file format version;
- the affected commit or release, and the browser used.

You will receive an acknowledgement, and we will keep you informed as we investigate. Please allow a reasonable window to address the issue before public disclosure.

## Product behavior that is not a vulnerability

The following follow from the product design and are not security bugs:

- Capsules (`.trust.json`) and management files (`trust-manager.json`) are self-contained and readable by whoever holds them; file possession is part of the design.
- Broadcast is performed by the interested party (beneficiary or settlor), not by a platform service; no relay, reminder, or account service is offered.
- A failed broadcast is reported as such and the raw transaction is offered for manual broadcast; confirmation counts are shown as a non-blocking status badge rather than gating delivery.
