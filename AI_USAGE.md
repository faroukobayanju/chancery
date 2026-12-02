# AI Usage & Engineering Methodology (`AI_USAGE.md`) — Chancery

> Submitted for the **Build Before Q-Day — Best AI-Native Build (+$500)** award.
> Every architectural decision, broken invariant, vulnerability catch, and test count below maps directly to verified commits on branch `feat/qoredark-v1` (base `ea823e3` through live Chain `9800` deployment `0xeEB70eda747159DC88dDF5698DD7E6F098469540`, `Chancery` rebrand, and full UI/UX redesign `bebeee2`).

---

## 1. Human vs. AI Division of Labor

QoreDark was directed by solo founder **`@faroukobayanju`** using a structured **Subagent-Driven Development (SDD)** workflow with isolated per-task implementers and independent read-only adversarial code/security reviewers.

### Human Founder Decisions (`@faroukobayanju`)
- **Track & Competitive Positioning:** Selected the `Encrypted Apps` track and targeted a post-hackathon **$10,000 QOR Association Grant** trajectory rather than a disposable weekend prototype.
- **Strategic Pivot Away from Saturated Categories:** After reviewing live `build.qorechain.io/projects` submissions (which were already crowded with bug-bounty portals like `Patch3Q`/`Sealed Disclosure`, `.env` vaults like `coffer`, payroll apps like `PaySeal`/`Quaestor`, and committee auctions like `Peal`), directed the pivot to an uncontested institutional wedge: **bilateral Dark RFQ & Sealed OTC liquidity**.
- **Scope Call (Rejecting Approach A):** Rejected the stripped-down ~250-LoC minimal contract (**Approach A**) and insisted on shipping the full institutional feature set—including **Split-Tranche Stealth Escrow** and **Dual-`ML-DSA-87` Netted Epoch Clearing**—sequenced safely behind a vertical-slice Layer 1 gate (**Approach C: Phased Modular Core**).
- **Honest Threat Model Gate:** Enforced strict honesty about cryptographic boundaries—explicitly forbidding "ZK privacy" marketing claims and documenting where `ML-KEM-1024` off-chain encryption stops and observable Chain `9800` EVM state transitions begin.
- **Architecture & Phase Gates:** Approved [`docs/superpowers/specs/2026-11-26-qoredark-design.md`](docs/superpowers/specs/2026-11-26-qoredark-design.md) and [`docs/superpowers/plans/2026-11-26-qoredark-implementation-plan.md`](docs/superpowers/plans/2026-11-26-qoredark-implementation-plan.md) plus every milestone transition across Tasks 1–9.

### AI Engineering Execution (Under Human Constraints)
- **Live Chain & SDK Grounding:** Executed live JSON-RPC / REST / `eth_call` probes against QoreChain Diana (`9800`) and published npm kits *before* drafting Solidity interfaces.
- **Adversarial Architecture Stress-Testing:** Ran structured design critique (**YC Office Hours / Grill-Me**) and an **Independent Cross-Model Second Opinion** prior to implementation.
- **Strict TDD & Isolated Adversarial Review:** Each of Tasks 1–9 ran with an implementer enforcing **RED -> GREEN** verification, followed by a separate read-only adversarial reviewer inspecting diffs, invariants, race conditions, and economic exploits before merge.

---

## 2. AI Workflow Pipeline

```text
[1. Live Competitive Audit]
   └── build.qorechain.io/projects scan -> bilateral Dark RFQ wedge
         │
[2. YC Office Hours + Grill-Me + Independent Cross-Model Second Opinion]
   └── Caught 2 broken invariants pre-code -> redesigned slashing & fill-rate model
         │
[3. Phased Plan (Approach C) + Pre-Flight Cross-Task Interface Matrix]
   └── Pinned canonical ABI, Room 0 compatibility, quoteHash/nettedBatchHash parity vectors
         │
[4. Subagent-Driven Development (Tasks 1–9)]
   ├── Live SDK & Precompile Probe (Task 1)
   ├── Per-Task TDD Implementer (RED fail -> minimal GREEN pass)
   └── Read-Only Adversarial Reviewer (caught Critical/Important bugs -> Fix Rounds -> Re-Review)
         │
[5. Live QoreScan CBOM + Whole-Branch Adversarial Audit & Clean Verification Gate]
   └── Foundry (41/41) + Vitest (37 offline + 1 opt-in live Chain 9800 probe = 38) + clean-checkout tsc + Next.js build + CycloneDX 1.6 CBOM
```

### Independent Cross-Model Second Opinion: Two Broken Invariants Caught Pre-Code

Before writing a single line of Solidity or TypeScript, a cold-read adversarial review caught two fatal design flaws in the initial OTC spec:

1. **Griefable Slashing on Shared Liquidity (`inventoryGroupId` + `groupConsumed`):**
   - *Broken initial assumption:* Slash any Maker whose vault balance drops below a quoted amount before TTL expiry.
   - *Why it fails:* An honest Maker quoting 3 concurrent Takers against the same vault inventory becomes slashable by Takers #2 and #3 the moment Taker #1 fills first—enabling instant liquidity griefing.
   - *Mathematical fix:* Concurrent quotes backed by shared inventory tag the same `uint64 inventoryGroupId`. Settling the first fill sets `groupConsumed[maker][groupId] = true` so sibling quotes revert cleanly (`GroupAlreadyConsumed()`), while pulling liquidity when `groupConsumed == false` slashes `500 bps` (`5%`) of the Maker's bond (`BOND_WITHDRAW_COOLDOWN = 360s > MAX_QUOTE_TTL = 300s`).
2. **On-Chain Fill-Rate Leakage:**
   - *Broken initial assumption:* Track Maker quote-to-fill ratios on-chain or in the relay to reward committed Takers and penalize serial pingers.
   - *Why it fails:* Logging unfilled quotes anywhere public leaks Taker directional intent and Maker quoting frequency.
   - *Architectural fix:* On-chain `QoreDarkDesk.takerStats` records *only* trustless settled metrics (`settledFills`, `trancheAborts`, `settledNotional`), while per-Taker quote-to-fill ratios (`-4 bps` tightener vs `+15..+30 bps` pinger surcharge) stay strictly inside each `PricingEngine` instance's private RAM (`packages/maker-sdk/src/pricing.ts`).

---

## 3. Concrete Bugs Caught & Fixed by Adversarial AI Probing & Reviewers

Every entry below reflects an actual bug or vulnerability caught during probing or adversarial review and resolved in a verified commit:

| Task | Source of Catch | Exact Bug / Vulnerability | Verified Fix & Commit SHA |
|---|---|---|---|
| **Task 1** | Live `eth_call` & Foundry probe against `https://evm-testnet.qore.host` | `@qorechain/evm@0.14.0`'s bundled `IQORE_PQC_ABI` omitted the 4th output (`bool possessionProven`) returned by live `0x...0a02` (`160`-byte tuple); live `fUSD`/`fETH`/`fBTC` reverted `[NotActivated]` under Shanghai EVM; and local Foundry `revm` forks returned `0` bytes for custom Go precompiles. | Defined verified 4-output `QORE_PQC_ABI` in `packages/shared/src/constants.ts`, pinned `evm_version = "cancun"` in `contracts/foundry.toml`, and specified fail-closed length/non-empty return checks (`558b757`). |
| **Task 2** | Design security ruling + Parity verification | Accepting an unbound `makerPubKey` in `fillQuote` would let any attacker generate a fresh `ML-DSA-87` keypair, sign a spoofed quote as `maker`, and drain that Maker's vault. | Implemented `_verifyBoundMlDsa87` enforcing `keccak256(pubKey)` against `deskPqcKeyHash[party]` (`registerDeskPqcKey`) or `0x...0a02` (`pqcKeyStatus`), failing closed on `0x...0a01`/`0x...0a02`; pinned exact `quoteHash` vector `0x85c0...3f42` across Foundry and `viem` (`39a5d36`). |
| **Task 3** | Adversarial Contract Reviewer (Fix Round 1) | 1. **Self-quote bypass:** `q.maker == q.taker` was allowed.<br>2. **Two-address Sybil cooldown bypass:** A Maker could self-slash via an unfunded second wallet `M2` to unlock a bond faster than the 360s cooldown.<br>3. **Revoked-Maker slash immunity:** Sharing `_validateRoomAndEligibility` with `slashMakerDefault` let a defaulting Maker escape slashing if `roomAdmin` revoked them or rotated `roomEpoch`. | Rejected `q.maker == q.taker` (`InvalidParty()`); required funded Taker (`balances[q.taker][q.takerToken] >= q.takerAmount`) and split slashes **50/50** (`SLASH_TAKER_SHARE_BPS = 5000`) between Taker and Treasury (`feeRecipient`); separated `_validateRoomForSlash` and preserved `previousDeskPqcKeyHash` for `360s` (`51ca849` -> `9069549`). |
| **Task 5** | Adversarial Relay & SDK Reviewer (Fix Round 1) | 1. **Cross-token `inventoryGroupId` collision:** Per-token counters in `PricingEngine` collided against global `QoreDarkDesk.groupConsumed[maker][groupId]`.<br>2. **Audit bundle overwrite & unbounded body DoS:** `POST /api/audits/:tradeId` allowed overwriting existing trade bundles and buffered arbitrary payloads when `Content-Length` was omitted.<br>3. **WS directory & RFQ ID hijacking:** Unverified `maker:register` entries and duplicate `rfqId` broadcasts could spoof Maker keys. | Replaced per-token group counters with a single global monotonic `nextGroupId`; added `409 Conflict` on differing audit ciphertext, streaming `readLimitedTextBody` (`413`), `maxActiveRfqs` / `maxAuditBundles` bounds (`503` / `RELAY_AT_CAPACITY`), public-key hash verification, and `MAKER_ALREADY_REGISTERED` / `DUPLICATE_RFQ_ID` guards (`4c9a230` -> `cdc6a4f`). |
| **Task 6** | Adversarial Frontend Security Reviewer (Fix Round 1) | 1. **Predictable QoreX KEM key:** Deriving browser `ML-KEM-1024` keys from the public EVM address let anyone reconstruct the Taker's session secret key.<br>2. **Unverified WS quotes:** Incoming `quote:deliver` messages were accepted without checking RFQ term parity or directory `pqcKeyHash`.<br>3. **Silent signer fallback:** Missing `walletClient` on QoreX live mode could fall through toward sandbox state.<br>4. **Demo balance/replay bugs + stealth key backup:** Missing balance checks, replay tracking, and stealth exit key export. | Replaced deterministic address derivation with CSPRNG `generateSealKeys()` (`createRandomSessionKemIdentity`); enforced `validateDeliveredQuote`, fail-closed `QOREX_SIGNER_UNAVAILABLE_MSG`, `validateDemoSettlement`, `consumedQuoteHashes` replay protection, and RAM-only stealth private key reveal/copy controls (`c989aa6` -> `44ecd4b`). |
| **Task 7** | Adversarial Layer 2 Escrow Reviewer (Fix Round 1) | `executeOpenTrancheEscrow` and `executeReleaseTranche` masked reverted transaction receipts and fell back to computed IDs / tranche index `0` when event logs were absent; `RfqDesk.tsx` tranche preview ignored live `protocolFeeBps`. | Enforced fail-closed `receipt.status !== 'success'` and missing-event-log throws in `apps/web/src/lib/deskClient.ts`, and wired live `readProtocolFeeBps` into `RfqDesk.tsx` preview schedules (`7e33e20` -> `704959e`). |
| **Task 8** | Adversarial Netting Reviewer + Re-Reviewer (2 Fix Rounds) | **Round 1:** Taker could extend an expiring quote's deadline (`batch.deadline > q.deadline`); cross-batch `inventoryGroupId` reuse & missing on-chain `usedNonces`/`groupConsumed` checks in `cosignNettedBatchProposal`; queue room/epoch mismatch & 64-fill cap.<br>**Round 2 (Re-Review):** Discovered an **async RPC TOCTOU race condition** inside `cosignNettedBatchProposal` where concurrent proposals awaited `publicClient.readContract` before committing `usedNonces`/`inventoryGroupId` sets, allowing two concurrent requests to double-cosign. | **Round 1 (`0d22eaa`):** Enforced `batch.deadline <= q.deadline`, persistent `nettedQuoteNonces` / `nettedInventoryGroupIds`, on-chain `usedNonces` & `groupConsumed` RPC checks, room/epoch inheritance (`canQueueQuoteForNetting`, `resolveNettingBatchTarget`).<br>**Round 2 (`2dae50b`):** Added FIFO `cosignLock` async mutex wrapping `executeCosignNettedBatchProposal` plus a concurrent `40ms`-delayed JSON-RPC regression test proving only 1 of 2 racing co-signs succeeds (`d11f198` -> `0d22eaa` -> `2dae50b`). |
| **Final Audit** | Whole-Branch Adversarial Reviewer (`pro`) | **Critical:** `settleNettedEpoch` did not consume constituent quote `usedNonces` or `groupConsumed` on-chain, enabling risk-free post-netting Maker bond slashing and cross-mode `fillQuote` replay.<br>**Important (7):** Unchecked Layer 1 `deskClient.ts` receipts/fallback IDs; repeat rogue slash error after restock; unhandled RPC rejection in `syncChainState`; missing TTL expiry guards & frozen `nowSec` in `NettingDrawer`; stale RFQ/netting state across `activeAddress` switch; default `roomId = 1n` conflicting with `0x...0a02`; clean-checkout `pnpm typecheck` failing before `next build`. | Added `ConsumedQuoteRef[]` committed into `NETTED_BATCH_TYPEHASH` (new pinned Chain `9800` `nettedBatchHash` `0x3898...70e7`), atomic `usedNonces`/`groupConsumed` consumption in `settleNettedEpoch`, 1-to-1 `consumedQuotes` check in `DarkMakerClient.cosignNettedBatchProposal`, fail-closed Layer 1 receipt/log checks, repeat-slash restock cleanup, `syncChainState` catch handler, 1s TTL ticker & expiry validators, `activeAddress` reset, default Open Room `0`, and `next typegen && tsc --noEmit` (`ccb99d1`). |

---

## 4. Commit-Backed Verification Summary

All suites execute **78 deterministic offline tests** (`41` Foundry + `37` Vitest with real `@qorechain/qoreseal` `ML-KEM-1024 + X25519` and `@qorechain/qoresign` `ML-DSA-87` cryptography), alongside **1 opt-in live Chain `9800` RPC probe** (`38` Vitest tests total when `QORE_LIVE_PROBE=1` is enabled):

| Layer | Command | Verified Result |
|---|---|---|
| **Smart Contracts (`contracts/`)** | `forge lint && forge build --force && forge test -vv` | **41 / 41 tests passing** (`PqcLib.t.sol`: 6, `QoreDarkDesk.Core.t.sol`: 13, `QoreDarkDesk.SlashingRooms.t.sol`: 11, `QoreDarkDesk.Layer2.t.sol`: 11); zero lint warnings |
| **Shared Crypto (Offline) & Live Chain 9800 Probe** | `pnpm --filter @qoredark/shared test` / `QORE_LIVE_PROBE=1 pnpm --filter @qoredark/shared test` | **9 / 9 offline passing** (`1` gated live probe skipped cleanly by default); `crypto.test.ts` pins exact Solidity `quoteHash` (`0x85c0...3f42`) & `nettedBatchHash` (`0x3898...70e7`) parity |
| **Maker SDK** | `pnpm --filter @qoredark/maker-sdk test` | **9 / 9 tests passing** (private fill-rate pricing, global `inventoryGroupId` isolation, CLI key wiring, `consumedQuotes` 1-to-1 parity guard, concurrent RPC TOCTOU mutex) |
| **Blind Relay & 3 Demo Desks** | `pnpm --filter @qoredark/relay test` | **6 / 6 tests passing** (zero-key WS routing, TTL eviction, `409` conflict, streaming `413`, capacity/hijack bounds, dual-`ML-DSA-87` netting routing) |
| **Next.js Terminal & Inspector** | `pnpm --filter @qoredark/web test` | **13 / 13 tests passing** (ranking, rival decrypt failure, 1-byte tamper `AuditHashMismatchError`, CSPRNG QoreX KEM keys, WS verification, fail-closed L1/L2 receipts, TTL expiry & netting guards) |
| **Clean-Checkout Typecheck & Build** | `rm -rf apps/web/.next && pnpm typecheck && pnpm build` | **0 TypeScript errors** on a clean `.next`-free tree (`next typegen && tsc --noEmit`); clean Next.js 15 production build (`/` static prerendered) |
| **CycloneDX 1.6 CBOM** | `npx -y @qorechain/qorescan scan --network testnet --solidity contracts/src --tls evm-testnet.qore.host:443 --name QoreDark --out docs/cbom.json` | Valid CycloneDX 1.6 JSON (`docs/cbom.json`) inventorying **21** cryptographic components across live `qorechain-diana`, TLS 1.3 (`X25519MLKEM768`), and Solidity (`ML-DSA-87`, `Keccak-256`) |
