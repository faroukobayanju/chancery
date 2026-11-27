# QoreDark Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build and deploy **QoreDark**, a Post-Quantum Dark RFQ & Sealed OTC Desk on QoreChain testnet (`qorechain-diana`, Chain ID `9800`) for the `Encrypted Apps` track and Q1 2027 \$10k QOR Association Grant, before 2 December 2026 at 23:59 UTC.

**Architecture:** Approach C (Phased Modular Core + Vertical-Slice Gate). A single modular Solidity contract (`QoreDarkDesk.sol`) manages pre-funded internal vault balances, fail-closed `pqcVerify` (`0x...0A01`) and `pqcKeyStatus` (`0x...0A02`) verification, non-griefable `groupConsumed` Maker bond slashing, Institutional Desk Rooms (`roomEpoch`), and tamper-proof Auditor bundle hash anchoring. A zero-trust blind WebSocket relay (`apps/relay`) shuttles `@qorechain/qoreseal` (`ML-KEM-1024`) RFQ/quote envelopes between Takers (`apps/web`) and 3 live autonomous testnet Makers (`packages/maker-sdk`). Layer 2 plugs split-tranche stealth escrow (`openTrancheEscrow`/`releaseTranche`) and dual-`ML-DSA-87` co-signed netted epoch clearing (`settleNettedEpoch`) onto the same vault balances only after Layer 1 passes live Chain 9800 E2E verification.

**Tech Stack:** Solidity `^0.8.24` + Foundry (`forge`, `cast`); TypeScript + pnpm workspaces; `@qorechain/qoreseal`, `@qorechain/qoresign`, `@qorechain/sdk`, `@qorechain/qorex-rainbowkit`, `@qorechain/qorescan`; `viem`, `wagmi`; Hono + `ws` (blind relay + multi-desk bot runner); Next.js 15 + React + Tailwind CSS; Vitest.

**Spec:** `docs/superpowers/specs/2026-11-26-qoredark-design.md`

---

## Global Constraints

- **Standalone Repository:** Build inside `/Users/zorak/Downloads/qorechain` as a standalone MIT-licensed git repository.
- **Network Constants:** Cosmos Chain ID `qorechain-diana`, EVM Chain ID `9800` (`0x2648`), EVM RPC `https://evm-testnet.qore.host`, Tendermint RPC `https://rpc-testnet.qore.host`, REST `https://api-testnet.qore.host`, Explorer `https://explore.qore.network/`.
- **Verified Token & Precompile Addresses:** `fUSD` = `0x97143B771D34ddb9130b807b135Ae675A5a963CA` (6 decimals); `fETH` & `fBTC` EVM addresses queried and pinned in Task 1; `PQC_VERIFY_PRECOMPILE` = `0x0000000000000000000000000000000000000A01`; `PQC_KEY_STATUS_PRECOMPILE` = `0x0000000000000000000000000000000000000A02`.
- **Cryptographic Exactness:** `ML-DSA-87` public key length = `2592` bytes; `ML-DSA-87` signature length = `4627` bytes; `PqcLib` MUST fail closed whenever `returndata.length == 0` or byte lengths do not match.
- **Zero-Trust Relay Invariant:** `apps/relay` MUST hold zero decryption keys, zero signing keys, and no database; it stores only opaque ciphertext envelopes with TTL eviction (`300s` for RFQs/quotes, `86400s` for encrypted Auditor bundles).
- **Bond Safety Invariant:** `MAX_QUOTE_TTL = 300` seconds (5 min); `BOND_WITHDRAW_COOLDOWN = 360` seconds (strictly `> MAX_QUOTE_TTL` so a Maker cannot front-run slashing).
- **Hard Layer-1 Gate:** Do NOT begin Task 7 or Task 8 (Layer 2) until Task 6 passes a real end-to-end settled trade + Auditor verification on `qorechain-diana` (Chain ID `9800`) (or verified local/forked execution if testnet faucet funding awaits user key drop, explicitly tracked in the ledger).
- **Submission Discipline:** Every QoreChain kit used MUST be real imported code (verified by fest scanner), MIT `LICENSE` at repo root, `AI_USAGE.md` updated throughout build for **+\$500 Best AI-Native Build**, deadline **2 Dec 2026 23:59 UTC**.

---

## Review Focus

1. **Silent/empty PQC precompile return (`0x`) or wrong-length ML-DSA-87 bytes** — `PqcLib` must revert fail-closed (`PrecompileInactive`, `InvalidPubKeyLength`, `InvalidSigLength`), never return `true` or pass unchecked. *(Pinned in Task 2)*
2. **Concurrent shared-inventory quote fill vs. genuine Maker liquidity default** — Filling Taker A's quote in `inventoryGroupId = G` flips `groupConsumed[maker][G] = true`, so Taker B calling `slashMakerDefault` MUST revert `GroupAlreadyConsumed` (honest Maker protected); pulling vault balance with `groupConsumed == false` MUST deterministically slash Maker's bond to Taker B. *(Pinned in Task 3)*
3. **Quote replay, field substitution, expired TTL, or wrong Taker caller** — Re-submitting a filled nonce, mutating `auditBundleHash` or `makerAmount`, calling from a third-party address, or settling past `deadline` MUST revert. *(Pinned in Task 2 & Task 3)*
4. **Blind relay ciphertext tampering & rival-Maker isolation** — Flipping 1 byte in a relayed `QoreSeal` envelope or forwarding Maker A's quote to Maker B MUST fail decryption in Maker B's browser and fail `keccak256` verification against on-chain `anchoredAudits[tradeId]` in the Auditor Inspector. *(Pinned in Task 4 & Task 5)*
5. **Institutional Room access revocation & stale `roomEpoch` / missing PQC registration** — A revoked Room member, a wallet returning `false` from `pqcKeyStatus (0x...0A02)`, or a quote signed against an older `roomEpoch` MUST revert on settlement. *(Pinned in Task 3 & Task 4)*

---

## File Structure

```text
/Users/zorak/Downloads/qorechain/
├── LICENSE                                  # MIT License
├── README.md                                # Architecture, threat model, kit credits, $10k grant roadmap
├── AI_USAGE.md                              # Detailed AI-native build log (+$500 special award)
├── package.json                             # pnpm workspace root + scripts
├── pnpm-workspace.yaml
├── .github/workflows/ci.yml                 # Foundry + Vitest CI
├── contracts/
│   ├── foundry.toml
│   ├── src/
│   │   ├── interfaces/IPqcPrecompiles.sol   # Verified 0x...0A01 & 0x...0A02 interfaces
│   │   ├── libraries/PqcLib.sol             # Fail-closed ML-DSA-87 verify & key status wrapper
│   │   ├── QoreDarkDesk.sol                 # Single modular vault + DvP + slashing + rooms + L2 modes
│   │   └── mocks/MockPqcPrecompiles.sol     # Local Foundry test mocks + MockERC20
│   ├── test/
│   │   ├── PqcLib.t.sol                     # Precompile fail-closed & length tests
│   │   ├── QoreDarkDesk.Core.t.sol          # Vault, fillQuote, fees, replay, withdrawTo tests
│   │   ├── QoreDarkDesk.SlashingRooms.t.sol # groupConsumed slashing, cooldown, Rooms & epoch tests
│   │   └── QoreDarkDesk.Layer2.t.sol        # Split-tranche escrow & dual-ML-DSA-87 netted clearing tests
│   └── script/
│       ├── DeployQoreDark.s.sol             # Chain 9800 deploy + seed Open & Institutional Rooms
│       └── SmokeTestnet.s.sol               # Live staticcall probe against 0x...0A01 & 0x...0A02
├── packages/
│   ├── shared/
│   │   ├── package.json
│   │   └── src/
│   │       ├── constants.ts                 # Chain 9800 RPCs, token & precompile addresses, ABI export
│   │       ├── types.ts                     # RfqPayload, FirmQuote, AuditBundle, RelayMessages, NettedBatch
│   │       ├── hashing.ts                   # Canonical quoteHash & nettedBatchHash (byte-matched to Solidity)
│   │       ├── crypto.ts                    # @qorechain/qoreseal seal/unseal + @qorechain/qoresign ML-DSA-87
│   │       └── __tests__/crypto.test.ts     # Round-trip, rival-isolation, tamper, & Solidity hash parity tests
│   └── maker-sdk/
│       ├── package.json
│       └── src/
│           ├── client.ts                    # DarkMakerClient: WS subscribe, unseal RFQ, price, ML-DSA sign, seal quote
│           ├── pricing.ts                   # Inventory-aware spread engine + private local Taker fill-rate tracker
│           ├── cli.ts                       # Reusable CLI entrypoint for external OTC desks ($10k grant artifact)
│           └── __tests__/maker.test.ts      # Pricing, inventoryGroupId tagging, local fill-rate adjustment tests
├── apps/
│   ├── relay/
│   │   ├── package.json
│   │   └── src/
│   │       ├── server.ts                    # Hono HTTP + ws blind ciphertext relay (zero keys, TTL memory store)
│   │       ├── bots.ts                      # 3 live funded testnet Maker desks + Rogue Withdrawal trigger
│   │       └── __tests__/relay.test.ts      # Blind routing, TTL expiry, audit-bundle store/fetch tests
│   └── web/
│       ├── package.json
│       └── src/
│           ├── lib/qorechain.ts             # Chain 9800 viem config, QoreX connector, Demo Taker key loader
│           ├── lib/deskClient.ts            # Contract reads/writes + relay WS hook + audit verification
│           ├── components/VaultPanel.tsx    # Deposit / withdrawTo(stealthRecipient) / balances / bond status
│           ├── components/RfqDesk.tsx       # Open vs RWA Room, seal RFQ, live quote comparison, settlement mode
│           ├── components/InspectorTabs.tsx # 3-Perspective Inspector: Taker | Rival Maker Wiretap | Auditor
│           ├── components/NettingDrawer.tsx # Layer 2: Queue multi-fills & dual-ML-DSA-87 net settlement
│           └── app/page.tsx                 # Main institutional dark terminal layout
└── docs/
    ├── cbom.json                            # Generated via npx @qorechain/qorescan
    └── cover.png                            # 16:9 (>=1200x675) hackathon cover image
```

---

## PHASE 1 — LAYER 1 SHIP-READY CORE (Days 1–3)

### Task 1: Monorepo Bootstrap, Verified QoreChain SDK/Precompile Probe & Testnet Config

**Files:**
- Create: `/Users/zorak/Downloads/qorechain/package.json`
- Create: `/Users/zorak/Downloads/qorechain/pnpm-workspace.yaml`
- Create: `/Users/zorak/Downloads/qorechain/LICENSE`
- Create: `/Users/zorak/Downloads/qorechain/contracts/foundry.toml`
- Create: `/Users/zorak/Downloads/qorechain/packages/shared/package.json`
- Create: `/Users/zorak/Downloads/qorechain/packages/shared/src/constants.ts`
- Create: `/Users/zorak/Downloads/qorechain/contracts/script/SmokeTestnet.s.sol`
- Test: `/Users/zorak/Downloads/qorechain/packages/shared/src/__tests__/sdk-probe.test.ts`

**Interfaces:**
- Consumes: `@qorechain/qoreseal`, `@qorechain/qoresign`, `@qorechain/sdk`, live `qorechain-diana` RPC (`https://evm-testnet.qore.host`, `https://api-testnet.qore.host`).
- Produces: Verified `CHAIN_CONFIG`, `TOKENS` (`QOR`, `fUSD`, `fETH`, `fBTC` addresses & decimals), `PRECOMPILES` (`pqcVerify`, `pqcKeyStatus`), and exact verified `pqcVerify`/`pqcKeyStatus` selector ABI documented in `contracts/src/interfaces/IPqcPrecompiles.sol`.

- [ ] **Step 1: Initialize standalone git repo, MIT license, pnpm workspaces, and Foundry**
  Initialize `/Users/zorak/Downloads/qorechain` on a dedicated feature branch `feat/qoredark-v1` (with `git init`), add MIT `LICENSE`, initialize `contracts/` with Foundry, and configure `pnpm-workspace.yaml` for `packages/*` and `apps/*`.

- [ ] **Step 2: Install official QoreChain kits and inspect exact exported APIs**
  Install `@qorechain/qoreseal`, `@qorechain/qoresign`, `@qorechain/sdk`, `viem`, `vitest`, `typescript` in `packages/shared`. Inspect installed `.d.ts` definitions for `@qorechain/qoreseal` and `@qorechain/qoresign` so every downstream task uses real, verified exports.

- [ ] **Step 3: Query `qorechain-diana` REST/EVM RPC for exact `fETH` & `fBTC` ERC-20 addresses and live precompile selectors**
  Query `https://api-testnet.qore.host` bank/erc20 token-pairs endpoint and `cast call` against `0x0000000000000000000000000000000000000A01` and `0x0000000000000000000000000000000000000A02` on `https://evm-testnet.qore.host` to verify exact byte encoding and live `returndata`.

- [ ] **Step 4: Write failing SDK + live Chain 9800 probe test (`sdk-probe.test.ts`)**
  ```ts
  import { describe, it, expect } from 'vitest';
  import { CHAIN_CONFIG, TOKENS, PRECOMPILES } from '../constants';

  describe('QoreChain Diana Testnet Config', () => {
    it('exports valid Chain 9800 constants and verified EVM addresses', () => {
      expect(CHAIN_CONFIG.evmChainId).toBe(9800);
      expect(TOKENS.fUSD.address).toBe('0x97143B771D34ddb9130b807b135Ae675A5a963CA');
      expect(TOKENS.fETH.address).toMatch(/^0x[a-fA-F0-9]{40}$/);
      expect(TOKENS.fBTC.address).toMatch(/^0x[a-fA-F0-9]{40}$/);
      expect(PRECOMPILES.pqcVerify).toBe('0x0000000000000000000000000000000000000A01');
      expect(PRECOMPILES.pqcKeyStatus).toBe('0x0000000000000000000000000000000000000A02');
    });
  });
  ```

- [ ] **Step 5: Run test to verify failure, then populate `constants.ts` and `SmokeTestnet.s.sol` with verified addresses**
  Run: `pnpm --filter @qoredark/shared test` -> Expected: FAIL before `constants.ts` exists -> implement `constants.ts` -> re-run -> Expected: PASS.

- [ ] **Step 6: Commit**
  ```bash
  git add . && git commit -m "chore: bootstrap qoredark monorepo and pin verified Chain 9800 constants"
  ```

---

### Task 2: `PqcLib.sol` & `QoreDarkDesk.sol` Core — Pre-Funded Vault, Fail-Closed `pqcVerify` Atomic DvP & Audit Anchoring

**Files:**
- Create: `contracts/src/interfaces/IPqcPrecompiles.sol`
- Create: `contracts/src/libraries/PqcLib.sol`
- Create: `contracts/src/QoreDarkDesk.sol`
- Create: `contracts/src/mocks/MockPqcPrecompiles.sol`
- Test: `contracts/test/PqcLib.t.sol`
- Test: `contracts/test/QoreDarkDesk.Core.t.sol`

**Interfaces:**
- Consumes: Verified precompile selectors from Task 1 (`PQC_VERIFY_PRECOMPILE`, `PQC_KEY_STATUS_PRECOMPILE`).
- Produces:
  - `PqcLib.verifyMlDsa87(address precompile, bytes32 digest, bytes calldata sig, bytes calldata pubKey) internal view returns (bool)`
  - `PqcLib.isQuantumReady(address precompile, address account) internal view returns (bool)`
  - `struct Quote { bytes32 rfqId; uint256 roomId; uint64 roomEpoch; address maker; address taker; address makerToken; uint256 makerAmount; address takerToken; uint256 takerAmount; uint64 deadline; uint64 nonce; uint64 inventoryGroupId; }`
  - `QoreDarkDesk.deposit(address token, uint256 amount) external`
  - `QoreDarkDesk.depositNative() external payable`
  - `QoreDarkDesk.withdrawTo(address token, uint256 amount, address recipient) external`
  - `QoreDarkDesk.quoteHash(Quote calldata q) public view returns (bytes32)`
  - `QoreDarkDesk.fillQuote(Quote calldata q, bytes calldata makerSig, bytes calldata makerPubKey, bytes32 auditBundleHash) external returns (bytes32 tradeId)`
  - State: `balances[user][token]`, `usedNonces[maker][nonce]`, `anchoredAudits[tradeId]`, `protocolFeeBps`.

- [ ] **Step 1: Write failing Foundry tests (`PqcLib.t.sol` & `QoreDarkDesk.Core.t.sol`)**
  Include explicit tests covering Review Focus #1 & #3:
  - `test_VerifyRevertsOnEmptyPrecompileReturn` (empty `0x` return -> reverts `PrecompileInactive`)
  - `test_VerifyRevertsOnInvalidPubKeyOrSigLength` (`pubKey.length != 2592` or `sig.length != 4627` -> reverts)
  - `test_DepositAndWithdrawToCustomStealthRecipient` (deposits `fUSD`, withdraws to distinct `recipient` address)
  - `test_FillQuoteAtomicDvPAndAnchorsAuditHash` (updates 4 internal balance slots, emits `QuoteFilled(tradeId, roomId, auditBundleHash)` without leaking losing quotes, sets `anchoredAudits[tradeId] == auditBundleHash`, deducts `protocolFeeBps` when non-zero)
  - `test_FillQuoteRevertsOnExpiredDeadline` / `test_FillQuoteRevertsOnNonceReplay` / `test_FillQuoteRevertsOnWrongTaker` / `test_FillQuoteRevertsOnTamperedQuoteField` / `test_FillQuoteRevertsOnInsufficientMakerBalance`

- [ ] **Step 2: Run tests to verify failure**
  Run: `cd contracts && forge test --match-path "test/{PqcLib,QoreDarkDesk.Core}.t.sol" -vv`
  Expected: FAIL (contracts not yet implemented).

- [ ] **Step 3: Implement `IPqcPrecompiles.sol`, `PqcLib.sol`, `MockPqcPrecompiles.sol`, and `QoreDarkDesk.sol` core**
  Use OpenZeppelin `SafeERC20` and `ReentrancyGuard`. Accept constructor-injected `pqcVerifyAddr` & `pqcKeyStatusAddr` (defaulting to `0x...0A01` / `0x...0A02` in deploy script, mockable in unit tests). Represent native `QOR` via sentinel `address(0)`. Domain-separate `quoteHash` with `keccak256(abi.encode(QUOTE_TYPEHASH, block.chainid, address(this), ...))`. Enforce `q.deadline <= block.timestamp + MAX_QUOTE_TTL` on quote acceptance/slashing validation.

- [ ] **Step 4: Run Foundry tests to verify pass**
  Run: `cd contracts && forge test --match-path "test/{PqcLib,QoreDarkDesk.Core}.t.sol" -vv`
  Expected: All tests PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add contracts/ && git commit -m "feat(contracts): add fail-closed PqcLib and QoreDarkDesk core DvP vault"
  ```

---

### Task 3: Non-Griefable Maker Bond Slashing (`groupConsumed`), Institutional Rooms (`roomEpoch` + `pqcKeyStatus`) & Chain 9800 Deploy

**Files:**
- Modify: `contracts/src/QoreDarkDesk.sol`
- Create: `contracts/test/QoreDarkDesk.SlashingRooms.t.sol`
- Create: `contracts/script/DeployQoreDark.s.sol`

**Interfaces:**
- Consumes: `QoreDarkDesk` core balances, `PqcLib`, `Quote` from Task 2.
- Produces:
  - `struct Room { address admin; bool isInstitutional; bytes32 auditorKemKeyHash; uint64 epoch; bool active; }`
  - `struct TakerStats { uint64 settledFills; uint64 trancheAborts; uint256 settledNotional; }`
  - `postMakerBond(address bondToken, uint256 amount) external`
  - `requestBondWithdrawal(address bondToken, uint256 amount) external` (sets `unlockTime = block.timestamp + BOND_WITHDRAW_COOLDOWN`)
  - `executeBondWithdrawal(address bondToken) external`
  - `slashMakerDefault(Quote calldata q, bytes calldata makerSig, bytes calldata makerPubKey) external returns (uint256 slashedAmount)`
  - `createRoom(bool isInstitutional, bytes32 auditorKemKeyHash, address[] calldata initialMembers) external returns (uint256 roomId)`
  - `setRoomMember(uint256 roomId, address member, bool allowed) external` (increments `rooms[roomId].epoch++` whenever `allowed == false`)
  - `groupConsumed[maker][inventoryGroupId]`, `takerStats[taker]`, `rooms[roomId]`, `roomMembers[roomId][member]`.

- [ ] **Step 1: Write failing Foundry tests (`QoreDarkDesk.SlashingRooms.t.sol`)**
  Pin Review Focus #2 & #5:
  - `test_ConcurrentSharedInventoryQuotesCannotSlashHonestMaker`: Maker posts `1000 fUSD` bond + `60_000 fUSD` vault balance, signs Quote A (`50_000 fUSD`, `inventoryGroupId = 7`) and Quote B (`50_000 fUSD`, `inventoryGroupId = 7`). Taker A calls `fillQuote` -> `groupConsumed[maker][7] == true`. Taker B calls `slashMakerDefault` -> MUST revert `GroupAlreadyConsumed`.
  - `test_MakerWithdrawingLiquidityBeforeTTLGetsSlashed`: Maker posts `1000 fUSD` bond + `50_000 fUSD` balance, signs Quote A (`inventoryGroupId = 9`), withdraws `50_000 fUSD` via `withdrawTo` BEFORE TTL with `groupConsumed[maker][9] == false`. Taker A calls `slashMakerDefault` -> transfers slash penalty (`min(bond, 500 bps of makerAmount)`) to Taker A, marks nonce used.
  - `test_BondWithdrawRespectsCooldownGreaterThanMaxTTL`: `executeBondWithdrawal` reverts `CooldownActive` until `block.timestamp >= unlockTime` (`+360s`).
  - `test_InstitutionalRoomEnforcesPqcKeyStatusAndAllowlistAndEpoch`: Reverts `PqcKeyNotRegistered` when `pqcKeyStatus` returns false; reverts `NotRoomMember` after `setRoomMember(id, maker, false)`; reverts `StaleRoomEpoch` when quote carries old `roomEpoch`.
  - `test_TakerStatsIncrementTrustlesslyOnFill`: `takerStats[taker].settledFills == 1` after `fillQuote`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `cd contracts && forge test --match-path test/QoreDarkDesk.SlashingRooms.t.sol -vv`
  Expected: FAIL.

- [ ] **Step 3: Implement slashing, bond cooldown, Institutional Rooms, and `takerStats` in `QoreDarkDesk.sol`, plus `DeployQoreDark.s.sol`**
  In `fillQuote`: when `q.inventoryGroupId != 0`, check `!groupConsumed[q.maker][q.inventoryGroupId]` and set `groupConsumed[q.maker][q.inventoryGroupId] = true`; for `rooms[q.roomId].isInstitutional`, require `PqcLib.isQuantumReady` for both `q.maker` and `q.taker`, `roomMembers[q.roomId][q.maker]`, `roomMembers[q.roomId][q.taker]`, and `q.roomEpoch == rooms[q.roomId].epoch`.

- [ ] **Step 4: Run full Foundry test suite & verify deploy script**
  Run: `cd contracts && forge test -vv` -> Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add contracts/ && git commit -m "feat(contracts): add non-griefable groupConsumed slashing, RWA rooms, and deploy script"
  ```

---

### Task 4: `packages/shared` Crypto Core — `@qorechain/qoreseal` Envelopes, ML-DSA-87 Quote Signing & Auditor Bundles

**Files:**
- Create: `packages/shared/src/types.ts`
- Create: `packages/shared/src/hashing.ts`
- Create: `packages/shared/src/crypto.ts`
- Create: `packages/shared/src/index.ts`
- Test: `packages/shared/src/__tests__/crypto.test.ts`

**Interfaces:**
- Consumes: `CHAIN_CONFIG`, `QoreDarkDesk` ABI & `Quote` struct definition from Task 2/3, `@qorechain/qoreseal`, `@qorechain/qoresign`.
- Produces:
  - `hashQuote(chainId: number, contractAddr: Hex, quote: Quote): Hex` (byte-identical to `QoreDarkDesk.quoteHash`)
  - `sealRfqEnvelope(payload: RfqPayload, recipients: KemRecipient[], auditor?: KemRecipient): Promise<SealedEnvelope>`
  - `unsealRfqEnvelope(envelope: SealedEnvelope, secretKey: KemSecretKey): Promise<RfqPayload>`
  - `signAndSealQuote(quote: Quote, chainId: number, contractAddr: Hex, makerMlDsaPriv: Uint8Array, takerKemPub: KemRecipient, auditor?: KemRecipient): Promise<SealedQuoteEnvelope>`
  - `unsealAndVerifyQuote(envelope: SealedQuoteEnvelope, secretKey: KemSecretKey, chainId: number, contractAddr: Hex): Promise<VerifiedQuote>`
  - `buildAndSealAuditBundle(bundle: AuditBundlePayload, auditorKem: KemRecipient): Promise<{ envelope: SealedEnvelope; bundleHash: Hex }>`
  - `verifyAndUnsealAuditBundle(envelope: SealedEnvelope, onchainHash: Hex, auditorSecret: KemSecretKey): Promise<AuditBundlePayload>`

- [ ] **Step 1: Write failing tests (`packages/shared/src/__tests__/crypto.test.ts`)**
  Pin Review Focus #4 & #5:
  - `test_HashQuoteMatchesSolidityQuoteHash` (pins exact test vector computed by `forge test`)
  - `test_MultiRecipientRfqEnvelopeDecryptsForInvitedMakersAndFailsForOutsider`
  - `test_BlindQuoteDecryptsForTakerAndFailsForRivalMaker` (Maker B attempting `unsealAndVerifyQuote` on Maker A's quote MUST throw)
  - `test_TamperedCiphertextByteFailsUnsealAndAuditHashCheck` (1-byte flip in sealed Auditor bundle fails `verifyAndUnsealAuditBundle` with `AuditHashMismatch`)
  - `test_StaleRoomEpochDetectedBeforeUnseal` (envelope metadata `roomEpoch` mismatch rejected)

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm --filter @qoredark/shared test` -> Expected: FAIL.

- [ ] **Step 3: Implement `types.ts`, `hashing.ts`, `crypto.ts`, and `index.ts`**
  Use real `@qorechain/qoreseal` hybrid `ML-KEM-1024 + X25519` multi-recipient envelope APIs verified in Task 1, and real `@qorechain/qoresign` `ML-DSA-87` signing/verification. Compute `bundleHash = keccak256(canonicalEnvelopeBytes)` deterministically using `viem`'s `keccak256`.

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm --filter @qoredark/shared test` -> Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/shared/ && git commit -m "feat(shared): implement QoreSeal RFQ/quote envelopes, ML-DSA-87 signing, and auditor bundle verification"
  ```

---

### Task 5: `packages/maker-sdk` & `apps/relay` — Blind Relay + 3 Live Autonomous Testnet Maker Desks

**Files:**
- Create: `packages/maker-sdk/package.json`
- Create: `packages/maker-sdk/src/pricing.ts`
- Create: `packages/maker-sdk/src/client.ts`
- Create: `packages/maker-sdk/src/cli.ts`
- Create: `packages/maker-sdk/src/__tests__/maker.test.ts`
- Create: `apps/relay/package.json`
- Create: `apps/relay/src/server.ts`
- Create: `apps/relay/src/bots.ts`
- Create: `apps/relay/src/__tests__/relay.test.ts`

**Interfaces:**
- Consumes: `@qoredark/shared` (`sealQuoteEnvelope`, `unsealRfqEnvelope`, `hashQuote`, types, constants).
- Produces:
  - `DarkMakerClient` class (`connect()`, `onRfq()`, `publishBlindQuote()`, `recordFillOutcome(taker, filled)`)
  - `PricingEngine.computeQuote(rfq, takerFillRatio, inventoryAvailable): { makerAmount, ttlSeconds, inventoryGroupId }`
  - Blind Relay endpoints: `WS /ws` (channels: `rfq:broadcast`, `quote:deliver`, `maker:directory`, `wiretap:event`), `GET /api/makers`, `POST /api/audits/:tradeId`, `GET /api/audits/:tradeId`, `POST /api/demo/rogue-withdraw`.

- [ ] **Step 1: Write failing tests (`maker.test.ts` & `relay.test.ts`)**
  - `test_LocalFillRateEngineTightensSpreadForHighFillTakersAndWidensForSerialPingers`
  - `test_SharedInventoryQuotesReuseSameInventoryGroupId`
  - `test_BlindRelayRoutesCiphertextWithoutReadingOrModifyingPayload`
  - `test_RelayRejectsExpiredMessagesAndServesAuditBundleByTradeId`
  - `test_RivalMakerCannotDecryptPeerQuoteReceivedOverWiretapStream`

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm --filter @qoredark/maker-sdk test && pnpm --filter @qoredark/relay test` -> Expected: FAIL.

- [ ] **Step 3: Implement `packages/maker-sdk` and `apps/relay`**
  - Keep `apps/relay/src/server.ts` strictly zero-knowledge/blind: pure in-memory `Map` with TTL cleanup interval (`300s` RFQs/quotes, `86400s` audit bundles), exposing a read-only `wiretap` feed of raw ciphertext hex blobs so the UI's Rival Maker Inspector shows exact wire bytes.
  - Configure 3 distinct Maker bots in `apps/relay/src/bots.ts` powered by `DarkMakerClient`:
    1. **Atlas Tight Desk** (tightest spread, smaller cap, Open + Institutional Rooms)
    2. **Bastion Block Desk** (deepest block liquidity, medium spread, Open + Institutional Rooms)
    3. **Vanguard RWA Desk** (Institutional Room specialist + testnet-only "Simulate Rogue Liquidity Pull" trigger for live slashing demos).

- [ ] **Step 4: Run tests to verify pass**
  Run: `pnpm --filter @qoredark/maker-sdk test && pnpm --filter @qoredark/relay test` -> Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/maker-sdk/ apps/relay/ && git commit -m "feat(relay,maker-sdk): build zero-trust blind relay, reusable maker SDK, and 3 autonomous maker desks"
  ```

---

### Task 6: `apps/web` Layer 1 — Institutional Dark RFQ UI, QoreX + Demo Taker, & 3-Perspective Inspector *(LAYER 1 SHIPPABLE GATE)*

**Files:**
- Create: `apps/web/package.json`
- Create: `apps/web/src/lib/qorechain.ts`
- Create: `apps/web/src/lib/deskClient.ts`
- Create: `apps/web/src/components/VaultPanel.tsx`
- Create: `apps/web/src/components/RfqDesk.tsx`
- Create: `apps/web/src/components/InspectorTabs.tsx`
- Create: `apps/web/src/app/page.tsx`
- Test: `apps/web/src/__tests__/inspector.test.ts`

**Interfaces:**
- Consumes: `@qoredark/shared`, `apps/relay` WS/HTTP endpoints, deployed `QoreDarkDesk` on Chain `9800`, `@qorechain/qorex-rainbowkit`.
- Produces: Institutional dark trading terminal with QoreX + 1-Click Demo Taker session, VaultPanel (`withdrawTo` custom stealth recipient), RfqDesk (Open vs Institutional RWA Room, multi-recipient seal, live 3-maker quotes, atomic DvP & Rogue Maker slash), and 3-Perspective Inspector (`Taker` | `Rival Maker Wiretap` | `Compliance Auditor`).

- [ ] **Step 1: Write failing UI logic/integration tests (`apps/web/src/__tests__/inspector.test.ts`)**
  Test rival-decryption failure handler, Auditor hash-match verification (pass on exact match, red alert on 1-byte tamper), and RFQ quote sorting by best effective price.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm --filter @qoredark/web test` -> Expected: FAIL.

- [ ] **Step 3: Implement `apps/web` modules and institutional dark-mode UI**
  Build crisp Bloomberg/institutional dark-slate aesthetics (`#0B0F17` canvas, sharp monospace figures, live PQC badges for `ML-KEM-1024`, `ML-DSA-87`, `pqcVerify 0x0A01`, `pqcKeyStatus 0x0A02`).

- [ ] **Step 4: Run tests, typecheck, production build, and execute LAYER 1 GATE verification**
  Run: `pnpm --filter @qoredark/web test && pnpm --filter @qoredark/web build` -> Expected: PASS with 0 errors.

- [ ] **Step 5: Commit**
  ```bash
  git add apps/web/ && git commit -m "feat(web): ship Layer 1 Dark RFQ terminal, QoreX integration, and 3-Perspective Inspector"
  ```

---

## PHASE 2 — LAYER 2 ADVANCED SETTLEMENT PLUG-IN (Days 4–5, gated on Task 6)

### Task 7: Split-Tranche Stealth Escrow (`openTrancheEscrow` / `releaseTranche`) + UI Settlement Mode

**Files:**
- Modify: `contracts/src/QoreDarkDesk.sol`
- Create: `contracts/test/QoreDarkDesk.Layer2.t.sol`
- Modify: `packages/shared/src/types.ts`
- Modify: `apps/web/src/lib/deskClient.ts`
- Modify: `apps/web/src/components/RfqDesk.tsx`

**Interfaces:**
- Consumes: `QoreDarkDesk` vault balances, `PqcLib`, `Quote`, `groupConsumed` from Tasks 2–3.
- Produces:
  - `struct TrancheEscrow { address maker; address taker; address makerToken; address takerToken; address takerStealthRecipient; address makerStealthRecipient; uint256[] makerChunks; uint256[] takerChunks; uint64 minBlockInterval; uint64 lastReleaseBlock; uint8 releasedCount; }`
  - `openTrancheEscrow(Quote calldata q, bytes calldata makerSig, bytes calldata makerPubKey, bytes32 auditBundleHash, address takerStealthRecipient, address makerStealthRecipient, uint16[] calldata chunkBps, uint64 minBlockInterval) external returns (bytes32 escrowId)`
  - `releaseTranche(bytes32 escrowId) external` (permissionless crank once `block.number >= lastReleaseBlock + minBlockInterval`; transfers next chunk directly to stealth recipients so neither party can hold funds hostage).

- [ ] **Step 1: Write failing Foundry tests in `contracts/test/QoreDarkDesk.Layer2.t.sol`**
  - `test_OpenTrancheEscrowLocksBothSidesAndReleasesUnequalChunksToStealthAddresses`: `chunkBps = [3500, 4000, 2500]` (sums to `10000`), verifies `releaseTranche` reverts `IntervalNotElapsed` early, then releases all 3 chunks cleanly across blocks to stealth recipients with zero dust left behind.
  - `test_OpenTrancheEscrowRevertsIfChunkBpsNotEqual10000OrOutOfBounds` (`2..5` tranches only).
  - `test_ReleaseTrancheIsPermissionlessSoNeitherSideCanGrief`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `cd contracts && forge test --match-path test/QoreDarkDesk.Layer2.t.sol -vv` -> Expected: FAIL.

- [ ] **Step 3: Implement `openTrancheEscrow` & `releaseTranche` in `QoreDarkDesk.sol` and wire `Split Tranche` mode in `RfqDesk.tsx`**
  Add settlement-mode selector (`Instant DvP` | `Split Tranche` | `Netted Batch`) in `RfqDesk.tsx`.

- [ ] **Step 4: Run Foundry & web tests to verify pass**
  Run: `cd contracts && forge test -vv && cd .. && pnpm --filter @qoredark/web test && pnpm --filter @qoredark/web build` -> Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add contracts/ packages/shared/ apps/web/ && git commit -m "feat(layer2): add split-tranche stealth escrow settlement and UI mode"
  ```

---

### Task 8: Dual-`ML-DSA-87` Co-Signed Netted Epoch Clearing (`settleNettedEpoch`) + Batch Drawer

**Files:**
- Modify: `contracts/src/QoreDarkDesk.sol`
- Modify: `contracts/test/QoreDarkDesk.Layer2.t.sol`
- Modify: `packages/shared/src/types.ts`
- Modify: `packages/shared/src/hashing.ts`
- Modify: `packages/shared/src/crypto.ts`
- Modify: `packages/maker-sdk/src/client.ts`
- Modify: `apps/web/src/components/NettingDrawer.tsx`
- Modify: `apps/web/src/app/page.tsx`

**Interfaces:**
- Consumes: `QoreDarkDesk` internal balances & `PqcLib` from Task 2; `DarkMakerClient` from Task 5.
- Produces:
  - `struct NetDelta { address token; address from; address to; uint256 amount; }`
  - `struct NettedEpochBatch { bytes32 batchId; uint256 roomId; uint64 roomEpoch; address partyA; address partyB; uint64 deadline; uint64 nonce; uint32 fillCount; bytes32 auditBundleHash; NetDelta[] deltas; }`
  - `QoreDarkDesk.settleNettedEpoch(NettedEpochBatch calldata batch, bytes calldata sigA, bytes calldata pubKeyA, bytes calldata sigB, bytes calldata pubKeyB) external`
  - `hashNettedBatch(...)` in `packages/shared/src/hashing.ts` (byte-identical to Solidity).

- [ ] **Step 1: Write failing Foundry & shared hash-parity tests**
  - `test_SettleNettedEpochVerifiesDualMlDsa87AndMovesOnlyNetDelta`
  - `test_SettleNettedEpochRevertsIfEitherSignatureInvalidOrReplayed`
  - `test_NettedBatchHashMatchesSolidity` in `packages/shared/src/__tests__/crypto.test.ts`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `cd contracts && forge test --match-path test/QoreDarkDesk.Layer2.t.sol -vv && cd .. && pnpm --filter @qoredark/shared test` -> Expected: FAIL.

- [ ] **Step 3: Implement `settleNettedEpoch`, Maker SDK batch co-signing endpoint, and `NettingDrawer.tsx`**

- [ ] **Step 4: Run full monorepo test suite & build**
  Run: `cd contracts && forge test -vv && cd .. && pnpm -r test && pnpm --filter @qoredark/web build` -> Expected: All PASS.

- [ ] **Step 5: Commit**
  ```bash
  git add . && git commit -m "feat(layer2): add dual-ML-DSA-87 netted epoch clearing and batch drawer"
  ```

---

## PHASE 3 — HACKATHON SUBMISSION & \$10K GRANT PACKAGE (Day 6)

### Task 9: QoreScan CBOM, `README.md`, `AI_USAGE.md` (+\$500), CI & Cover Image

**Files:**
- Create: `README.md`
- Create: `AI_USAGE.md`
- Create: `docs/cbom.json`
- Create: `docs/cover.png`
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: Final `QoreDarkDesk` contract & live `qorechain-diana` addresses, Foundry/Vitest test outputs.
- Produces: Complete `Build Before Q-Day` submission repository ready for live demo video & `build.qorechain.io` submission before **2 Dec 2026 23:59 UTC**.

- [ ] **Step 1: Run `npx @qorechain/qorescan` and capture cryptographic inventory (`docs/cbom.json`)**
- [ ] **Step 2: Write `README.md` (with Threat Model, kit credits, $10k grant roadmap) and `AI_USAGE.md` (targeting +\$500 Best AI-Native Build)**
- [ ] **Step 3: Add GitHub Actions CI (`.github/workflows/ci.yml`) and generate 16:9 Cover Image (`docs/cover.png`, ≥1200×675)**
- [ ] **Step 4: Run full verification across contracts, shared, maker-sdk, relay, and web**
- [ ] **Step 5: Commit**
  ```bash
  git add . && git commit -m "docs: add README, AI_USAGE, QoreScan CBOM, CI, and hackathon submission assets"
  ```
