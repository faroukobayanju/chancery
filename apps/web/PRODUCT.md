# Chancery — Product Truth (`PRODUCT.md`)

- **Name:** **Chancery** (on-chain contract `QoreDarkDesk` deployed live on QoreChain Diana `9800` at `0xeEB70eda747159DC88dDF5698DD7E6F098469540`)
- **Category:** Post-Quantum Dark RFQ & Sealed OTC Settlement Desk (`Encrypted Apps` track, QoreChain Developer Fest)
- **Users:** Institutional OTC desks, market makers, crypto treasuries, RWA issuers, compliance auditors, and hackathon/grant judges
- **Core Workflows:**
  1. Connect QoreX Wallet or activate 1-Click Demo Taker session (`ML-KEM-1024` CSPRNG session key + `ML-DSA-87` key).
  2. Manage pre-funded internal vault balances (`QOR`, `fUSD`, `fETH`, `fBTC`) and stealth withdrawals (`withdrawTo`).
  3. Seal & broadcast bilateral multi-recipient RFQs (`@qorechain/qoreseal`) across Open Room `0` or `0x...0a02`-gated Institutional RWA Room `1`.
  4. Compare decrypted, `ML-DSA-87`-verified firm quotes and settle via **Instant Atomic DvP**, **Split-Tranche Stealth Escrow**, or **Dual-`ML-DSA-87` Netted Epoch Clearing**.
  5. Prove cryptographic boundaries live via the **3-Perspective Inspector** (`Taker`, `Rival Wiretap`, `Compliance Auditor` + 1-byte tamper test) and **Rogue Maker Slash** demo.
- **Mode:** `Operate` (precision institutional trading terminal — scanability, restraint, tabular clarity, zero decoration).
