# Design: QoreDark — Post-Quantum Dark RFQ & Sealed OTC Desk

**Generated:** 2026-11-26
**Status:** APPROVED (Approach C — Phased Modular Core + Vertical-Slice Gate)
**Mode:** Solo Founder / Grant-Viable Product (`Build Before Q-Day` — `Encrypted Apps` Track + Q1 2027 \$10k QOR Association Grant)
**Submission Deadline:** 2 December 2026 at 23:59 UTC (6-day sprint)
**Repository Root:** `/Users/zorak/Downloads/qorechain`

---

## Problem Statement

Validators, DAO treasuries, grant recipients, and regulated RWA issuers on QoreChain cannot execute meaningful block trades on transparent AMMs without suffering severe slippage, MEV front-running, and public intent leakage. Negotiating OTC deals over plaintext Telegram/Discord DMs leaks direction and size to competing desks, leaves counterparties exposed to "wire first and pray" settlement risk, creates zero cryptographic proof of best execution, and exposes archived quote logs to **Harvest Now, Decrypt Later** quantum decryption.

## Demand Evidence & Competitive Gap

- **Live competitive audit (`build.qorechain.io/projects`):** As of 26 Nov 2026, `Encrypted Apps` (2 prize slots: \$1,500 / \$750) already has live submissions covering bug bounties (`Patch3Q`, `Sealed Disclosure`), inheritance (`Last Light`, `Q-Will`), `.env` secrets (`coffer`), milestone escrow (`Haven Escrow`), payroll/accounting (`PaySeal`, `Quaestor`), committee-decrypted auctions (`Peal Sealed Auction`, `Sealed Bid`), whistleblowing (`DeadDrop`), and messaging (`Small Talk`, `Courier`, `Whisper`).
- **Zero direct competitors:** No project in `Encrypted Apps` builds a **bilateral Dark RFQ & Sealed OTC Desk** where competing makers stay cryptographically blind to one another, losing quotes remain quantum-encrypted forever, and winning blocks settle atomically on-chain with verifiable best-execution auditor bundles.
- **Ecosystem pull:** QoreChain is investing heavily in regulated tokenized assets (`@qorechain/asset-kit` ERC-3643/CMTAT) and post-quantum privacy (`@qorechain/qoreseal`), yet lacks a confidential institutional liquidity venue.

## Status Quo

Today, a QoreChain validator, Foundation grant recipient, or treasury manager converting a large `QOR` position into `fUSD`/`fETH`/`fBTC` either:
1. Splits swaps manually across thin native AMM pools (eating price impact + telegraphing every tranche on-chain), or
2. DMs 3–5 OTC desks in plaintext chats (leaking size/direction so desks shade quotes, carrying bilateral settlement trust risk, and producing no auditable best-execution trail).

## Target User & Narrowest Wedge

- **Specific Day-1 User:** A QoreChain validator operator, ecosystem grant recipient, or DAO/RWA treasury desk rebalancing large blocks of `QOR`, `fUSD`, `fETH`, `fBTC`, or ERC-3643 compliant tokens.
- **V1 Wedge:** Always-sealed bilateral Dark RFQ for standard ERC-20s (`QOR`/`fUSD`/`fETH`/`fBTC`) with **optional PQC-gated Institutional/RWA Desk Rooms** (`pqcKeyStatus` + allowlist + rotating `roomEpoch` + quarterly `QoreSeal` Auditor keys) inside one unified settlement contract.

## Honest Cryptographic Threat Model

> [!IMPORTANT]
> `QoreSeal` (`ML-KEM-1024` + X25519 + AES-256-GCM) is post-quantum public-key encryption, **not** a ZK shielded pool. QoreDark states its exact privacy boundary honestly:

| Data Surface | Visibility | Cryptographic Guarantee |
|---|---|---|
| RFQ Request (`pair`, `side`, `size`, `expiry`) | **Hidden from public & non-invited desks** | Multi-recipient `QoreSeal` (`ML-KEM-1024`) to selected Makers (+ optional Auditor); never touches chain if unfilled |
| Competing / Losing Quotes | **Permanently hidden forever** | Sealed strictly to Taker (+ optional Auditor); zero gas, zero on-chain metadata, resistant to Harvest-Now-Decrypt-Later |
| Best-Execution Audit Trail | **Decryptable only by Room Auditor** | Full `{rfq, allQuotes, winningFill}` sealed to Auditor's registered `ML-KEM-1024` key; integrity anchored via `keccak256` hash on-chain |
| Netted Epoch Itemized Fills (Layer 2) | **Individual trade prices & sizes never touch calldata** | Only net balance delta co-signed by both parties via `ML-DSA-87` (`pqcVerify`) settles on-chain |
| Final On-Chain Vault Settlement / Withdrawals | **Public EVM state transitions** | Internal `DarkVault` settlement avoids per-fill ERC-20 `Transfer` logs; `withdrawTo(recipient)` and Layer 2 split tranches casually decouple exit wallets, while net deltas remain observable on EVM |

## Fixed Game-Theory Invariants

Addressing two critical flaws caught during the independent cold-read review:
1. **Non-Griefable Maker Bond Slashing (`inventoryGroupId` + `groupConsumed`):** Makers quoting multiple concurrent RFQs against shared vault inventory tag those quotes with the same `uint64 inventoryGroupId`. Once the first quote in that group fills, `groupConsumed[maker][groupId]` flips `true`, so sibling quotes revert cleanly (`GroupAlreadyConsumed`) instead of slashing an honest Maker. If **no** sibling quote filled and the Maker withdrew vault balance before TTL to ghost a trade, Taker submits the unexpired `ML-DSA-87` quote to `slashMakerDefault` and deterministically slashes the Maker's bond. Maker bond withdrawals enforce a cooldown strictly greater than max quote TTL (`MAX_QUOTE_TTL + 60s`).
2. **Privacy-Preserving Fill-Rate:** On-chain `QoreDarkDesk` records only **trustless settled stats** (`fills`, `settledVolume`, `aborts` — zero unfilled RFQ leakage and zero centralized relay oracle). Per-Taker quote-to-fill ratios are tracked **privately in each Maker SDK instance's local memory** to tighten/widen spreads dynamically.

## Architecture Overview

```mermaid
sequenceDiagram
    participant T as Taker Browser (QoreX + QoreSeal)
    participant R as Blind Relay (Zero Keys, TTL Memory)
    participant M1 as Maker 1 (maker-sdk)
    participant M2 as Maker 2 (maker-sdk)
    participant C as QoreDarkDesk.sol (Chain 9800)
    participant A as Compliance Auditor

    T->>C: Lookup registered ML-KEM-1024 keys & Room epoch
    T->>R: Broadcast multi-recipient QoreSeal RFQ (M1, M2, Auditor)
    R-->>M1: Deliver ciphertext envelope (<200ms)
    R-->>M2: Deliver ciphertext envelope (<200ms)
    M1->>R: Gasless blind quote (ML-DSA-87 signed, QoreSeal to Taker+Auditor)
    M2->>R: Gasless blind quote (ML-DSA-87 signed, QoreSeal to Taker+Auditor)
    Note over M1,M2: M1 cannot decrypt M2's quote (cryptographic blindness)
    T->>T: Decrypt quotes locally, pick best fill, build Auditor Bundle
    T->>C: fillQuote / openTrancheEscrow / settleNettedEpoch + auditBundleHash
    C->>C: pqcVerify (0x...0A01) + pqcKeyStatus (0x...0A02) + atomic DvP
    T->>R: Cache encrypted Auditor Bundle ciphertext
    A->>R: Fetch Auditor Bundle ciphertext
    A->>C: Verify keccak256(bundle) == anchoredAudits[tradeId]
    A->>A: Decrypt locally with Auditor ML-KEM-1024 key
```

## Constraints

- **Solo developer** with deadline **2 Dec 2026 at 23:59 UTC**.
- **License:** MIT (`LICENSE` file in root of standalone public GitHub repo).
- **Network:** QoreChain Testnet `qorechain-diana` (EVM Chain ID `9800` / `0x2648`, RPC `https://evm-testnet.qore.host`, Tendermint RPC `https://rpc-testnet.qore.host`, REST `https://api-testnet.qore.host`).
- **Precompiles:** `pqcVerify` at `0x0000000000000000000000000000000000000A01` and `pqcKeyStatus` at `0x0000000000000000000000000000000000000A02` — both MUST fail closed on empty return data (`0x`).
- **ML-DSA-87 Sizes:** Public key = `2592` bytes, Signature = `4627` bytes.
- **Testnet Assets:** Native `QOR` (sentinel `address(0)`), `fUSD` (`0x97143B771D34ddb9130b807b135Ae675A5a963CA`, 6 decimals), `fETH`, `fBTC`.
- **Mandatory Submission Artifacts:** Public GitHub repo with MIT license + QoreChain Build GitHub App installed, comprehensive `README.md` crediting all kits, `AI_USAGE.md` (stacking **+\$500 Best AI-Native Build**), 16:9 cover image (≥1200×675), ≤3-minute live working demo video, and active `qor1...` testnet addresses.

## Premises (Confirmed)

1. **Honest Cryptography:** Zero pre-trade intent leakage, permanent quantum secrecy of losing quotes, hidden itemized netted fills; final net vault exits are honest public EVM state.
2. **Sharp Competitive Differentiation:** Bilateral Dark RFQ + atomic DvP + permanently encrypted losing quotes + verifiable Auditor bundles cleanly separates QoreDark from `Peal` and `BlindIntent`.
3. **Live Liquidity Proof Is Mandatory:** 3 autonomous live testnet Maker desks (real registered `ML-KEM-1024` + `ML-DSA-87` keys & funded `DarkVault` balances) + 3-Perspective Inspector ship as core scope so judges execute a real trade in 90 seconds.
4. **6-Day Solo Scope (Kept with Fixed Invariants via Approach C):** Ships core DvP + fixed `groupConsumed` slashing + trustless track record + Maker-local fill-rate in Layer 1 (Days 1–3), then plugs in split-tranche stealth escrow & dual-`ML-DSA-87` netted batch clearing in Layer 2 (Days 4–5), keeping Day 6 protected for verification, `AI_USAGE.md`, and video.
5. **Post-Hackathon \$10k Grant Trajectory:** Reusable `packages/maker-sdk` + institutional threat model directly position QoreDark as QoreChain's validator/treasury/RWA OTC liquidity rail for Q1 2027.

## Approaches Considered

- **Approach A — Lean Core (`QoreDarkDesk Minimal`):** ~250-LoC contract, drops slashing, split tranches, and netted batching. *Rejected by founder in favor of keeping full institutional feature set.*
- **Approach B — Full Suite Upfront (Monolith):** Builds everything in parallel from Day 1; high risk of hitting Dec 2 with an unshippable half-wired app. *Rejected.*
- **Approach C — Phased Modular Core + Vertical-Slice Gate (APPROVED):** Layer 1 delivers a complete, shippable, winning submission by Day 3; Layer 2 plugs split-tranche escrow & dual-`ML-DSA-87` netted epoch clearing onto the exact same vault state on Days 4–5; Day 6 is reserved exclusively for verification, `AI_USAGE.md`, and video.

## Success Criteria

1. Real end-to-end trade settled on `qorechain-diana` (Chain ID `9800`) verifiable on `explore.qore.network` using live `@qorechain/qoreseal` ML-KEM-1024 envelopes and `pqcVerify` (`0x...0A01`).
2. Rival Maker / Wiretap Inspector proves cryptographically that Maker B cannot decrypt Maker A's sealed quote.
3. Auditor Inspector decrypts the Best-Execution Bundle client-side and confirms exact `keccak256` hash match against `anchoredAudits[tradeId]` on-chain.
4. Rogue Maker simulation proves deterministic bond slashing when liquidity is pulled with `groupConsumed == false`, while Foundry tests prove honest concurrent-group fills never slash.
5. Layer 2 modes (`Split Tranche` + `Netted Batch`) pass full Foundry + live testnet E2E tests before Dec 2 23:59 UTC.
6. All hackathon submission checks pass (public MIT repo, README, `AI_USAGE.md`, QoreScan CBOM, 16:9 cover, ≤3-min video, `qor1...` addresses).

## Distribution Plan & Q1 2027 \$10k Grant Roadmap

- **Hackathon Deployment:** Web app on Vercel; blind relay + 3 live testnet Maker bots on Fly.io/Railway; standalone public GitHub monorepo with MIT license and GitHub Actions CI (`forge test` + `pnpm test`).
- **Q1 2027 \$10k QOR Association Grant Milestones:**
  1. Mainnet (`qorechain-vladi`, Chain ID `9801`) deployment + external smart-contract audit + two-stage QCAI verification.
  2. Native `@qorechain/asset-kit` ERC-3643/CMTAT transfer-compliance integration & ONCHAINID room automation.
  3. Published `@qoredark/maker-sdk` npm package + onboarding first 3 QoreChain validator/treasury OTC desks.
