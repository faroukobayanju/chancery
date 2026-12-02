# Chancery

![Chancery — Post-Quantum Sealed OTC Desk](docs/cover.png)

> **Institutional OTC block trades sealed against Q-Day: rival desks can't read your quote, rogue makers get slashed on-chain, and auditors verify every fill.**

*Chancery* — historically the office of the Keeper of the Great Seal, where binding bilateral instruments were wax-sealed, verified, and archived for audit. Built for **Build Before Q-Day (`Encrypted Apps` Track)** on **QoreChain Diana Testnet (Chain `9800`)**.

**Not a mock — live on Chain `9800` (Block `11091241`):**

| Component | What Runs Live & Where the Proof Is |
|---|---|
| **Live App (Vercel)** | [`https://chancery-rho.vercel.app`](https://chancery-rho.vercel.app) — connected directly to Chain `9800` contract `0xeEB70e...9540` |
| **Settlement Contract (`QoreDarkDesk`)** | Deployed at [`0xeEB70eda747159DC88dDF5698DD7E6F098469540`](https://explore.qore.network/address/0xeEB70eda747159DC88dDF5698DD7E6F098469540) (deploy tx [`0xfeffa2...3b75b`](https://explore.qore.network/tx/0xfeffa2fb2ec26a23f10b738d2c7c7676f5b51156a2c643180430ded7b513b75b), Room #1 tx [`0x6ed639...31d4e9`](https://explore.qore.network/tx/0x6ed6399ee0e627346f046275d2b4d9e3bc867caf847d8fa31acc81f36c31d4e9)) |
| **3 Live Quantum-Ready Maker Desks** | `Atlas`, `Bastion`, and `Vanguard` registered Cosmos `ML-DSA-87` keys (`0x...0a02`), opened EVM windows, bound desk keys, deposited `QOR`, and posted slashable bonds — **15 live on-chain txs** logged in [`docs/evidence/chain-9800-deployment.json`](docs/evidence/chain-9800-deployment.json) |
| **Post-Quantum Crypto (`ML-KEM-1024` + `ML-DSA-87`)** | Real `@qorechain/qoreseal` multi-recipient envelopes + `@qorechain/qoresign` raw digests verified on-chain via `0x...0a01` (`pqcVerify`) and `0x...0a02` (`pqcKeyStatus`); **78 deterministic tests passing** (`41` Foundry + `37` Vitest) |
| **Cryptographic Inventory & AI Ledger** | Real CycloneDX 1.6 CBOM ([`docs/cbom.json`](docs/cbom.json)) via `@qorechain/qorescan` + commit-backed [`AI_USAGE.md`](AI_USAGE.md) |

## Why Chancery Exists

When a DAO treasury, validator, or RWA fund needs to move **$2M of `QOR` or `fETH`**, they hit two broken options:
1. **Public DEX** — severe slippage, MEV sandwich attacks, and public mempool intent leakage.
2. **Telegram / Discord OTC** — plaintext order size leaked to rival desks ("desk shading"), makers ghosting after quoting, zero cryptographic audit trail, and permanent Harvest-Now-Decrypt-Later (HNDL) exposure.

**Chancery** is the third option: RFQs seal to selected makers in `ML-KEM-1024`, competing quotes stay **cryptographically blind to rival desks**, winning fills settle atomically via `ML-DSA-87` (`0x...0a01`) across Instant DvP / Split-Tranche Stealth Escrow / Netted Epoch Clearing, rogue makers who pull liquidity get **slashed 5% on-chain**, and Compliance Auditors decrypt a hash-anchored Best-Execution Bundle.

---

## Architecture Overview

```mermaid
sequenceDiagram
    participant T as Taker Browser (QoreX + QoreSeal)
    participant R as Blind Relay (Zero Keys, TTL Memory)
    participant M1 as Maker 1 (maker-sdk)
    participant M2 as Maker 2 (maker-sdk)
    participant C as QoreDarkDesk.sol (Chain 9800)
    participant A as Compliance Auditor

    T->>C: Lookup registered ML-DSA-87 status (0x...0a02) & Room epoch
    T->>R: Broadcast multi-recipient QoreSeal RFQ (M1, M2, Auditor)
    R-->>M1: Forward ciphertext envelope (<200ms)
    R-->>M2: Forward ciphertext envelope (<200ms)
    M1->>R: Gasless blind quote (ML-DSA-87 signed, QoreSeal to Taker+Auditor)
    M2->>R: Gasless blind quote (ML-DSA-87 signed, QoreSeal to Taker+Auditor)
    Note over M1,M2: M1 cannot decrypt M2's quote (cryptographic blindness)
    T->>T: Decrypt quotes locally, rank best fill, seal Auditor Bundle
    T->>C: fillQuote / openTrancheEscrow / settleNettedEpoch + auditBundleHash
    C->>C: pqcVerify (0x...0a01) + pqcKeyStatus (0x...0a02) + atomic DvP
    T->>R: Cache encrypted Auditor Bundle ciphertext (POST /api/audits/:tradeId)
    A->>R: Fetch Auditor Bundle ciphertext (GET /api/audits/:tradeId)
    A->>C: Verify keccak256(ciphertext) == anchoredAudits[tradeId]
    A->>A: Decrypt locally with Auditor ML-KEM-1024 key
```

---

## Honest Cryptographic Threat Model

> [!IMPORTANT]
> `QoreSeal` (`ML-KEM-1024` + `X25519` + `AES-256-GCM`) is **post-quantum hybrid public-key encryption**, **not** a zero-knowledge shielded pool. QoreDark states its exact cryptographic boundary honestly:

| Data Surface | Visibility | Cryptographic Guarantee |
|---|---|---|
| **RFQ Request (`pair`, `side`, `size`, `expiry`)** | Hidden from public & non-invited desks | Multi-recipient `QoreSeal` (`ML-KEM-1024` + `X25519`) sealed to invited Makers (+ optional Room Auditor); never touches chain if unfilled |
| **Competing / Losing Quotes** | **Permanently hidden forever** | Sealed strictly to the Taker's CSPRNG session key (+ optional Room Auditor); zero gas, zero on-chain footprint, resistant to Harvest-Now-Decrypt-Later |
| **Best-Execution Audit Trail** | Decryptable **only** by the Room Auditor | Full `{rfq, allQuotes, winningFill}` payload sealed to the Auditor's `ML-KEM-1024` key; ciphertext integrity anchored on-chain via `keccak256` (`anchoredAudits[tradeId]`) |
| **Netted Epoch Itemized Fills (Layer 2)** | Individual fill prices & sizes never touch calldata | `2..64` bilateral fills compress off-chain into `<=16` net `NetDelta` balance transfers co-signed via `ML-DSA-87` by both parties (`settleNettedEpoch`) |
| **Final On-Chain Settlement & Exits** | **Public EVM state transitions** | Internal `DarkVault` settlement avoids per-fill ERC-20 `Transfer` logs; `withdrawTo(recipient)` and Layer 2 `openTrancheEscrow` split tranches decouple exit wallets, while net balance deltas remain observable on EVM |

---

## Core Protocol Capabilities

### 1. Three Settlement Modes on One Unified `DarkVault` (`contracts/src/QoreDarkDesk.sol`)

1. **Instant Atomic DvP (`fillQuote`):**
   - Verifies Taker authorization (`msg.sender == q.taker`), unexpired TTL (`<= 300s`), unique Maker nonce, unused `inventoryGroupId`, Room eligibility, and bound `ML-DSA-87` signature via `PqcLib.verifyMlDsa87` (`0x...0a01`).
   - Atomically debits/credits internal `balances[party][token]` (`QOR` via `address(0)` sentinel + ERC-20s via `SafeERC20`), deducts optional `protocolFeeBps` (`<= 100 bps`), updates `takerStats`, anchors `anchoredAudits[tradeId] = auditBundleHash`, and emits `QuoteFilled` with zero ERC-20 `Transfer` events.
2. **Split-Tranche Stealth Escrow (`openTrancheEscrow` / `releaseTranche`):**
   - Locks both counterparties' vault liquidity upfront and splits delivery across `2..5` unequal chunks (`chunkBps` summing to `10,000 bps` with exact remainder allocation on the final tranche for zero dust).
   - Enforces `minBlockInterval` (`1..1000` blocks) between releases, sends proceeds directly to a fresh `takerStealthRecipient` and a Maker-authorized `makerStealthRecipient` (`setMakerStealthRecipient`), allows **permissionless** `releaseTranche(escrowId)` cranking so neither party can grief mid-schedule, and uses a bounded `30,000`-gas native `QOR` transfer fallback (`TrancheFallbackCredited`) if a stealth address reverts.
3. **Dual-`ML-DSA-87` Netted Epoch Clearing (`settleNettedEpoch`):**
   - Offsets `2..64` bidirectional fills between `partyA` and `partyB` into at most `16` net token transfers (`NetDelta[]`), co-signed over `nettedBatchHash(batch)` via `ML-DSA-87` by both parties (`_verifyBoundMlDsa87`).
   - Commits to `ConsumedQuoteRef[]` (`{ maker, nonce, inventoryGroupId }`) inside `NETTED_BATCH_TYPEHASH` and atomically marks every constituent quote's `usedNonces` and `groupConsumed` on-chain so settled fills cannot be replayed or slashed post-netting.
   - Individual fill prices, timestamps, and sizes stay inside the Auditor-encrypted bundle while `settleNettedEpoch` settles only the net delta on-chain.

### 2. Non-Griefable Maker Bond Slashing & Anti-Sybil Defenses

- **Shared-Inventory Protection (`inventoryGroupId` + `groupConsumed`):** Makers quoting multiple concurrent RFQs against the same vault inventory tag sibling quotes with the same `uint64 inventoryGroupId`. Settling the first quote flips `groupConsumed[maker][groupId] = true`, so remaining sibling quotes revert `GroupAlreadyConsumed()` instead of unfairly slashing an honest Maker.
- **Deterministic Default Slashing (`slashMakerDefault`):** If *no* sibling quote filled and the Maker pulled vault balance before quote expiry (`MAX_QUOTE_TTL = 300s`), a genuinely funded Taker (`balances[q.taker][q.takerToken] >= q.takerAmount`) submits the unexpired `ML-DSA-87` quote to slash `500 bps` (`5%`) of the Maker's bond.
- **Anti-Sybil & Anti-Evasion Hardening:**
  - Bond withdrawals enforce `BOND_WITHDRAW_COOLDOWN = 360s` (`> 300s` max quote TTL).
  - Slashed bonds split **50/50** (`SLASH_TAKER_SHARE_BPS = 5000`) between the victim Taker and protocol treasury (`feeRecipient`) so a Maker cannot Sybil-slash themselves (`M -> M2`) to bypass the 360s withdrawal cooldown.
  - Rotating `registerDeskPqcKey` preserves `previousDeskPqcKeyHash` for `360s` (`KeyRotationCooldownActive()` on rapid double-rotation) so Makers cannot evade slashing by rotating signing keys.
  - `_validateRoomForSlash` prevents a defaulting Maker from gaining slash immunity via room revocation or epoch rotation.

### 3. Institutional RWA Rooms (`roomId >= 1`) & 3-Perspective Inspector

- **Open Room (`roomId == 0`) vs. Institutional Rooms (`createRoom` / `setRoomMember`):** Room `0` is permanently permissionless. Institutional Rooms enforce member allowlists, on-chain PQC readiness via `pqcKeyStatus` (`0x...0a02`: `registered && algorithmId == 1 && pubkey.length == 2592`), room-specific `auditorKemKeyHash`, and immediate `roomEpoch` rotation on member revocation (bound into QoreSeal AAD `qoredark:...:v1:${roomId}:${roomEpoch}` so revoked members fail `StaleRoomEpochError` before decryption).
- **3-Perspective Cryptographic Inspector (`apps/web`):**
  1. **Taker Desk:** Decrypted quote ladder ranked by BigInt cross-multiplied effective price, `ML-DSA-87` status, TTL countdown, and settlement receipts.
  2. **Rival Maker / Wiretap:** Live `ML-KEM-1024` wiretap feed + interactive **"Attempt Decrypt as Rival Maker"** proving Rival Maker B fails to decrypt Maker A's sealed quote.
  3. **Compliance Auditor:** Client-side Auditor bundle decryption + on-chain `keccak256` hash verification + interactive **"Flip 1 Ciphertext Byte (Tamper Test)"** firing `AuditHashMismatchError` before decryption.

---

## Verified Chain `9800` (`qorechain-diana`) Constants & Desk Identities

### Network, Precompiles & Testnet Assets

| Parameter | Verified Value |
|---|---|
| **Cosmos Chain ID** | `qorechain-diana` |
| **EVM Chain ID** | `9800` (`0x2648`) |
| **EVM JSON-RPC / WS** | `https://evm-testnet.qore.host` / `wss://evm-ws-testnet.qore.host` |
| **Tendermint RPC / REST** | `https://rpc-testnet.qore.host` / `https://api-testnet.qore.host` |
| **Block Explorer** | `https://explore.qore.network` |
| **Live `QoreDarkDesk` (Chain `9800`)** | [`0xeEB70eda747159DC88dDF5698DD7E6F098469540`](https://explore.qore.network/address/0xeEB70eda747159DC88dDF5698DD7E6F098469540) (Block `11091241`, deploy tx `0xfeffa2...3b75b`) |
| **Precompile: `pqcVerify`** | `0x0000000000000000000000000000000000000a01` (selector `0xf52bde0a`, `(bytes pubkey, bytes signature, bytes message) -> bool`) |
| **Precompile: `pqcKeyStatus`** | `0x0000000000000000000000000000000000000a02` (selector `0x850dfe51`, `(address) -> (bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)`) |
| **Native `QOR` Sentinel** | `0x0000000000000000000000000000000000000000` (`18` decimals on EVM; `uqor` on Cosmos) |
| **`fUSD` (`Fest USD`)** | `0x97143B771D34ddb9130b807b135Ae675A5a963CA` (`6` decimals) |
| **`fETH` (`Fest ETH`)** | `0x02292293c13880a26242690eb70a0e42B8E91c28` (`18` decimals) |
| **`fBTC` (`Fest BTC`)** | `0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A` (`8` decimals) |

### Deterministic Compliance Auditor & 3 Autonomous Maker Desks

Verified directly via `pnpm --filter @qoredark/relay seed:testnet`:

- **Default Room #1 Auditor (`DEFAULT_AUDITOR_SEED_LABEL = 'qoredark:default-auditor-ml-kem-1024-v1'`):**
  - `auditorKemKeyHash`: `0xb68f990d406195d2dd4588616c78df2e61c273d1b786c06031b42aa52bf9cca3`

| Autonomous Maker Desk | Base Spread & Rooms | EVM Address | `ML-KEM-1024` Key Hash | `ML-DSA-87` Key Hash |
|---|---|---|---|---|
| **Atlas Tight Desk** | `12 bps`, Rooms `[0, 1]`, `$10–$100k` | `0x05b98DeeC47485aD582e9326aBFB4366F2d3a222` | `0x560faf29ec2a648040da2375d671be16dbb1e5470f7ceaaed857c8a550471e8c` | `0x40ee237c012026c86a5e27a280a0cd3b0bf1ac5827d0d1a573d533c71b444c8f` |
| **Bastion Block Desk** | `22 bps`, Rooms `[0, 1]`, `$10–$5M` | `0x03214b3600bC44795d1080b750b3Dab5B2442CDF` | `0x83f8112b5991b5cbbc883968d146805e3dc4ea14c741a7b6a47dcdd5bbb5b36b` | `0x2264974f686352b987bf2d4c9c85d68bfb20b00db0001cc1663dfca6b940c5af` |
| **Vanguard RWA Desk** | `18 bps`, Rooms `[1, 0]`, `$10–$1M` | `0xb87C8808caF7Df4d9EC26f888D48036041412625` | `0xd9d0e74fb981d73780e8a81cb92c04c25e424357b6281f7262ab5d6f3798df4d` | `0x3dff439e4cbe64155a2b1ec4cdfab5604ffc4f23796924592af6857c22c30600` |

> **Live Chain `9800` Deployment:** `QoreDarkDesk` is deployed live on `qorechain-diana` (Chain `9800`) at **`0xeEB70eda747159DC88dDF5698DD7E6F098469540`** (Block `11091241`, deployer `0x814D1ca4467B747e1b0e46293d107689F0646960` / `qor1s9x3efzx0d68uxcwgc5n6yrk38cxg6tqky06h3`, Institutional RWA Room #1 initialized in tx `0x6ed6399ee0e627346f046275d2b4d9e3bc867caf847d8fa31acc81f36c31d4e9`). Re-deploying or re-seeding takes any funded `DEPLOYER_PRIVATE_KEY` (`pnpm --filter @qoredark/relay open-evm-window` opens the PQC EVM authorisation window when needed).
>
> **Cryptographic Inventory (CBOM):** [`docs/cbom.json`](docs/cbom.json) contains the real CycloneDX 1.6 CBOM generated via `@qorechain/qorescan` against live `qorechain-diana`, `evm-testnet.qore.host:443` TLS, and `contracts/src/`.

---

## Monorepo Layout

```text
qorechain/
├── contracts/                  # Foundry smart contracts (Solidity 0.8.24, Cancun EVM)
│   ├── src/QoreDarkDesk.sol    # Unified DarkVault, Instant DvP, Slashing, Rooms, Split Tranches & Netting
│   ├── src/libraries/PqcLib.sol# Fail-closed 0x...0a01 & 0x...0a02 wrappers
│   ├── src/interfaces/         # Verified IPqcPrecompiles.sol
│   ├── script/                 # DeployQoreDark.s.sol & SmokeTestnet.s.sol
│   └── test/                   # PqcLib.t.sol, Core.t.sol, SlashingRooms.t.sol, Layer2.t.sol
├── packages/shared/            # @qoredark/shared — Chain 9800 constants, ABI, hashing, QoreSeal & ML-DSA-87 helpers
├── packages/maker-sdk/         # @qoredark/maker-sdk — PricingEngine (private fill-rate), DarkMakerClient, CLI
├── apps/relay/                 # @qoredark/relay — Zero-key blind WS/HTTP relay, 3 autonomous desks, seed-testnet.ts
├── apps/web/                   # @qoredark/web — Next.js 15 Dark OTC Terminal, QoreX RainbowKit & 3-Perspective Inspector
└── docs/                       # Design spec, QoreScan CBOM (cbom.json), and 16:9 cover (cover.png)
```

---

## Quickstart & Deployment Guide

### Prerequisites

- **Node.js 24+** (`v24.11.1` tested) and **pnpm 11+** (`11.9.0` tested)
- **Foundry** (`forge` / `cast` — Cancun EVM enabled)

### 1. Clone, Install & Run Full Verification

```bash
git clone --recurse-submodules <REPO_URL>
cd qorechain
pnpm install

# Smart contracts (Foundry)
cd contracts
forge build --force
forge lint
forge test -vv
cd ..

# TypeScript packages & apps (Vitest offline suite + TypeScript + Next.js production build)
pnpm typecheck
pnpm build
pnpm -r test                              # 37 deterministic offline tests (skips live RPC probe)

# Optional live Chain 9800 RPC + PQC precompile (0x...0a01 / 0x...0a02) probe:
QORE_LIVE_PROBE=1 pnpm --filter @qoredark/shared test
```

### 2. Run Locally (Blind Relay + 3 Maker Desks + Web Terminal)

Terminal 1 — start the zero-key blind relay and the 3 autonomous Maker desks on `http://localhost:8787` / `ws://localhost:8787/ws`:

```bash
pnpm --filter @qoredark/relay dev
```

Terminal 2 — start the Next.js institutional terminal on `http://localhost:3000`:

```bash
pnpm --filter @qoredark/web dev
```

### 3. Deploy `QoreDarkDesk` & Institutional Room #1 to Chain `9800` (`qorechain-diana`)

```bash
cd contracts
export DEPLOYER_PRIVATE_KEY=0x...
export AUDITOR_KEM_KEY_HASH=0xb68f990d406195d2dd4588616c78df2e61c273d1b786c06031b42aa52bf9cca3
# Optional comma-separated institutional allowlist members:
export INITIAL_ROOM_MEMBERS=0x05b98DeeC47485aD582e9326aBFB4366F2d3a222,0x03214b3600bC44795d1080b750b3Dab5B2442CDF,0xb87C8808caF7Df4d9EC26f888D48036041412625

forge script script/DeployQoreDark.s.sol:DeployQoreDark \
  --rpc-url https://evm-testnet.qore.host \
  --broadcast -vvv
```

Seed the 3 Maker desks on Chain `9800` (binds `ML-DSA-87` keys via `registerDeskPqcKey`, deposits balances, posts slashable bonds, and allowlists Room #1 members):

```bash
DESK_ADDRESS=0x<DEPLOYED_DESK_ADDRESS> \
DEPLOYER_PRIVATE_KEY=0x... \
pnpm --filter @qoredark/relay seed:testnet
```

> **Maker Gas & Deposit Funding Requirement:** `seed:testnet` submits `registerDeskPqcKey`, `depositNative` (`1 QOR` when funded > `1.5 QOR`), `postMakerBondNative` (`0.5 QOR`), and ERC-20 `approve`/`deposit`/`postMakerBond` transactions directly from the 3 Maker desk accounts (`Atlas`: `0x05b98DeeC47485aD582e9326aBFB4366F2d3a222`, `Bastion`: `0x03214b3600bC44795d1080b750b3Dab5B2442CDF`, `Vanguard`: `0xb87C8808caF7Df4d9EC26f888D48036041412625`). Before broadcasting, either fund those 3 deterministic Maker addresses with testnet `QOR` (and optional `fUSD`/`fETH`/`fBTC`) or override them with your own funded private keys via `ATLAS_PRIVATE_KEY`, `BASTION_PRIVATE_KEY`, and `VANGUARD_PRIVATE_KEY`.
>
> **Open Room `0` vs. Institutional RWA Room `1` (`0x...0a02` Prerequisite):** The web terminal defaults to **Open Room `0`**, which works immediately on Chain `9800` after `seed:testnet` binds Maker keys via `registerDeskPqcKey`. **Institutional RWA Room `1`** enforces strict on-chain `pqcKeyStatus` (`0x...0a02`) checks on both counterparties, so any Maker or Taker settling live in Room `1` must also have its `ML-DSA-87` key registered at the Cosmos layer (`MsgRegisterPQCKeyV2`, e.g., via QoreX wallet) and be allowlisted in Room `1`.

Then start the relay & frontend against your live deployment:

```bash
# Terminal 1 (Relay + Maker Desks against Chain 9800)
DESK_ADDRESS=0x<DEPLOYED_DESK_ADDRESS> pnpm --filter @qoredark/relay dev

# Terminal 2 (Web UI pointed at Chain 9800 desk)
NEXT_PUBLIC_DESK_ADDRESS=0x<DEPLOYED_DESK_ADDRESS> \
NEXT_PUBLIC_RELAY_HTTP_URL=http://localhost:8787 \
NEXT_PUBLIC_RELAY_WS_URL=ws://localhost:8787/ws \
pnpm --filter @qoredark/web dev
```

### 4. Run an External Market Maker via `@qoredark/maker-sdk` CLI

Any external OTC desk can plug directly into the blind relay with its own inventory, spreads, and keys:

```bash
RELAY_URL=ws://127.0.0.1:8787/ws \
MAKER_NAME="External Treasury Desk" \
MAKER_PRIVATE_KEY=0x... \
DESK_ADDRESS=0x<DEPLOYED_DESK_ADDRESS> \
SPREAD_BPS=14 \
ROOMS=0,1 \
ROOM1_EPOCH=1 \
AUDITOR_MLKEM_PUBLIC_KEY_HEX=0x... \
pnpm --filter @qoredark/maker-sdk start
```

---

## Kit & Dependency Credits

Only QoreChain kits and tooling **directly integrated and verified** in this repository are listed below:

| Kit / Tool | Role in QoreDark |
|---|---|
| **`@qorechain/qoreseal`** (`^0.1.0`) | Hybrid `ML-KEM-1024 + X25519` AEAD multi-recipient envelopes (`seal`, `open`, `generateSealKeys`, `sealKeysFromSeed`, `recipientOf`) for RFQs, blind quotes, netted proposals/co-signs, and Auditor bundles |
| **`@qorechain/qoresign`** (`^0.2.0`) | `ML-DSA-87` key derivation and raw digest signing/verification (`pqKeyFromSeed`, `pqSign`, `pqVerify`, `deriveClassicalKey`, `addressFromPublicKey`, `deriveCanonicalPqKey`) matching precompile `0x...0a01` |
| **`@qorechain/evm`** (`^0.14.0`) | `ERC20_ABI`, `IQORE_PQC_ABI`, `PRECOMPILE_ADDRESSES`, `precompiles`, and `qorechainTestnet` chain helpers |
| **`@qorechain/sdk`** (`^0.14.0`) | Canonical `NETWORKS.testnet` (`qorechain-diana`) RPC, REST, Tendermint, and bech32 network metadata |
| **`@qorechain/qorex-rainbowkit`** (`^0.1.0`) | `qorexWallet` native QoreX connector inside RainbowKit |
| **`@qorechain/qorescan`** (`0.1.0`) | Automated CycloneDX 1.6 Cryptographic Bill of Materials (`docs/cbom.json`) across Chain `9800`, TLS, and Solidity |
| **Foundry & OpenZeppelin (`v5.7.0`)** | Solidity `0.8.24` compilation/lint/testing (`forge-std`, `Ownable`, `ReentrancyGuard`, `SafeERC20`) |
| **TypeScript / Web / Relay Stack** | `Next.js 15`, `React 19`, `Tailwind CSS`, `wagmi`, `viem`, `RainbowKit`, `Hono`, `ws`, `Vitest` |

---

## Q1 2027 $10,000 QOR Association Grant Milestone Roadmap

1. **Milestone 1 — Mainnet Launch & Security Verification (`qorechain-vladi`, Chain `9801`):** Complete independent external smart-contract audit of `QoreDarkDesk.sol`, pass two-stage QCAI verification, and deploy production Open & Institutional OTC Vaults on QoreChain Mainnet.
2. **Milestone 2 — Native RWA Compliance (`QoreChain Asset Kit (ERC-3643 / CMTAT)`):** Integrate QoreChain Asset Kit (ERC-3643 / CMTAT) transfer-compliance checks and ONCHAINID identity claims directly into `QoreDarkDesk` Room creation and automated `roomEpoch` revocation.
3. **Milestone 3 — `@qoredark/maker-sdk` Public Release & Liquidity Onboarding:** Publish `@qoredark/maker-sdk` to npm with hardware-key / KMS signer adapters and onboard the first 3 QoreChain validator & ecosystem treasury desks for live `QOR`/`fUSD`/`fETH`/`fBTC` block liquidity.

---

## Demo Video Script (`<= 2:45` Live Walkthrough)

*Pre-flight: Run `pnpm --filter @qoredark/relay dev` and `pnpm --filter @qoredark/web dev`, open `http://localhost:3000` at `1280×720` or `1440×900`.*

1. **`0:00 – 0:25` — Terminal & Honest Cryptographic Boundary:**
   - Show the header badges (`ML-KEM-1024`, `ML-DSA-87`, `pqcVerify 0x0A01`, `pqcKeyStatus 0x0A02`, `Chain 9800 (Diana)`, `LIVE RELAY (3 Desks)`).
   - Explain the wedge: bilateral Dark RFQ with zero pre-trade intent leakage and permanent HNDL secrecy on losing quotes, while being honest that on-chain net vault settlements remain public EVM state.
2. **`0:25 – 0:50` — Taker Session & Sealed Multi-Recipient RFQ:**
   - Click **`1-Click Demo Taker`** (or connect QoreX via **`ConnectButton`**). Point out the live `DarkVault` balances and `pqcKeyStatus (0x0A02)` badge in the left `VaultPanel`.
   - Select **`10 fETH → fUSD`** preset, confirm all 3 Maker desks are checked (`Atlas Tight Desk`, `Bastion Block Desk`, `Vanguard RWA Desk`), and click **`Seal & Broadcast Dark RFQ (ML-KEM-1024)`**.
3. **`0:50 – 1:30` — Blind Quotes, Atomic DvP & 3-Perspective Inspector:**
   - Point out the 3 decrypted, `ML-DSA-87`-verified quotes ranked `#1 BEST`, each tagged with `invGrp #...` and live TTL countdown.
   - Click **`Execute Atomic DvP with ...`** to settle the winning quote and update `DarkVault` balances.
   - Open **`Rival Maker / Wiretap`** tab -> select a rival desk (`Bastion Block Desk`) -> click **`Attempt Decrypt as Rival Maker`** to prove real `ML-KEM-1024` decryption failure (`NOT_A_RECIPIENT`).
   - Open **`Compliance Auditor`** tab -> decrypt `{rfq, allQuotes, winningFill}` and click **`Flip 1 Ciphertext Byte (Tamper Test)`** to trigger `AuditHashMismatchError` before decryption.
4. **`1:30 – 2:00` — Non-Griefable Slashing & Institutional RWA Room:**
   - Click **`Test Rogue Maker Pull → Slash Bond`** to simulate `Vanguard RWA Desk` withdrawing liquidity before TTL (`POST /api/demo/rogue-withdraw`) and deterministically slashing 5% of its bond (`50/50` Taker/Treasury).
   - Toggle **`Institutional RWA Room — Room 1`** to show `RWA GATING ACTIVE`, `roomEpoch`, `auditorKemKeyHash`, and `0x0A02` gating.
5. **`2:00 – 2:40` — Layer 2 Modes: Split-Tranche Stealth Escrow & Netted Batch Clearing:**
   - Under **4. Settlement Mode**, click **`Split Tranche`**, click **`Fresh Stealth Address`** (highlight RAM-only key reveal/copy), click **`Open Split-Tranche Escrow`**, advance block interval, and click **`Release Next Tranche`**.
   - Switch to **`Netted Batch`**, click **`Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)`**, click **`Open Netted Epoch Clearing Drawer`**, show **`3 fills (6 gross legs) → 2 net deltas · 0 fill prices in calldata`**, request Maker `ML-DSA-87` co-sign, and settle the netted epoch.

---

## License

MIT — see [`LICENSE`](LICENSE).
