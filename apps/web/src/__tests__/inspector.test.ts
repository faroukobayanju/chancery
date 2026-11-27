import { describe, expect, it } from 'vitest';
import {
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
  encodeAbiParameters,
  encodeEventTopics,
  hexToBytes,
  keccak256,
} from 'viem';
import {
  CHAIN_CONFIG,
  QORE_DARK_DESK_ABI,
  TOKENS,
  buildAndSealAuditBundle,
  computeKemKeyHash,
  computeNetDeltas,
  signAndSealQuote,
  signNettedBatch,
  unsealAndVerifyQuote,
  verifyNettedBatchSignature,
  type AuditBundlePayload,
  type NettedEpochBatch,
  type NettingProposalPayload,
  type Quote,
  type RfqPayload,
  type VerifiedQuote,
} from '@qoredark/shared';
import {
  DEFAULT_AUDITOR_SEED_LABEL,
  DEFAULT_DESK_ADDRESS,
  createRandomSessionKemIdentity,
  deriveDeterministicIdentity,
  getDefaultAuditorIdentity,
  getDemoTakerIdentity,
} from '../lib/qorechain';
import {
  assertQuoteNotConsumed,
  attemptRivalDecryption,
  buildDemoSeededVaultBalances,
  canQueueQuoteForNetting,
  computeTrancheSchedule,
  cosignNettedBatchWithSandboxMaker,
  depositErc20ToVault,
  depositNativeToVault,
  executeFillQuote,
  executeOpenTrancheEscrow,
  executeReleaseTranche,
  executeSettleNettedEpoch,
  executeSlashMakerDefault,
  flipCiphertextByte,
  generateRandomChunkBps,
  getSandboxMakerDirectory,
  inspectAuditBundle,
  pruneConsumedMakerQuotes,
  readProtocolFeeBps,
  resolveNettingBatchTarget,
  runLocalPqcRfqRound,
  sortQuotesByBestPrice,
  validateChunkBps,
  validateDeliveredQuote,
  validateDemoNettedSettlement,
  validateDemoSettlement,
  validateMinBlockInterval,
  withdrawToStealth,
  type DecryptedDeskQuote,
  type NettedBatchQueueEntry,
} from '../lib/deskClient';

function makeStubVerifiedQuote(overrides: {
  maker: Address;
  makerAmount: bigint;
  takerAmount: bigint;
  makerToken?: Address;
  takerToken?: Address;
  deadline?: bigint;
  nonce?: bigint;
  inventoryGroupId?: bigint;
}): VerifiedQuote {
  const quote: Quote = {
    rfqId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    roomId: 1n,
    roomEpoch: 1n,
    maker: overrides.maker,
    taker: '0x2222222222222222222222222222222222222222',
    makerToken: overrides.makerToken ?? TOKENS.fUSD.address,
    makerAmount: overrides.makerAmount,
    takerToken: overrides.takerToken ?? TOKENS.fETH.address,
    takerAmount: overrides.takerAmount,
    deadline: overrides.deadline ?? 1_800_000_300n,
    nonce: overrides.nonce ?? 1n,
    inventoryGroupId: overrides.inventoryGroupId ?? 101n,
  };
  const fakeHash = keccak256(
    new TextEncoder().encode(`${quote.maker}:${quote.makerAmount}:${quote.takerAmount}:${quote.nonce}`),
  );
  return {
    quote,
    quoteHash: fakeHash,
    makerSignature: new Uint8Array(4627),
    makerSignatureHex: `0x${'00'.repeat(4627)}` as Hex,
    makerPublicKey: new Uint8Array(2592),
    makerPublicKeyHex: `0x${'00'.repeat(2592)}` as Hex,
    makerPqcKeyHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  };
}

describe('QoreDark Layer 1 Inspector & Desk Client Logic', () => {
  it('sortQuotesByBestPrice ranks highest makerAmount / takerAmount first across multi-decimal pairs and handles ties cleanly', () => {
    const makerA: Address = '0x1111111111111111111111111111111111111111';
    const makerB: Address = '0x3333333333333333333333333333333333333333';
    const makerC: Address = '0x4444444444444444444444444444444444444444';
    const makerD: Address = '0x5555555555555555555555555555555555555555';

    // Pair: fETH (18 decimals) -> fUSD (6 decimals)
    // Ratio = makerAmount / takerAmount (more fUSD per 1 fETH is better for Taker)
    const lowQuote = makeStubVerifiedQuote({
      maker: makerB,
      takerAmount: 10n * 10n ** 18n, // 10 fETH
      makerAmount: 31_900n * 10n ** 6n, // 3,190 fUSD/fETH
      nonce: 1n,
    });
    const bestQuote = makeStubVerifiedQuote({
      maker: makerA,
      takerAmount: 5n * 10n ** 18n, // 5 fETH
      makerAmount: 16_125n * 10n ** 6n, // 3,225 fUSD/fETH (highest ratio despite smaller raw makerAmount)
      nonce: 2n,
    });
    const tiedFirst = makeStubVerifiedQuote({
      maker: makerC,
      takerAmount: 10n * 10n ** 18n, // 10 fETH
      makerAmount: 32_000n * 10n ** 6n, // 3,200 fUSD/fETH
      nonce: 3n,
    });
    const tiedSecond = makeStubVerifiedQuote({
      maker: makerD,
      takerAmount: 20n * 10n ** 18n, // 20 fETH
      makerAmount: 64_000n * 10n ** 6n, // exact tie: 3,200 fUSD/fETH
      nonce: 4n,
    });

    const input = [lowQuote, tiedFirst, bestQuote, tiedSecond];
    const sorted = sortQuotesByBestPrice(input);

    // Non-mutating
    expect(input[0].quote.maker).toBe(makerB);

    // Ranked highest ratio first, exact ties preserve input order cleanly
    expect(sorted.map((q) => q.quote.maker)).toEqual([makerA, makerC, makerD, makerB]);

    // Also verify 8-decimal fBTC -> 6-decimal fUSD precision with 1 satoshi difference
    const btcBase = makeStubVerifiedQuote({
      maker: makerB,
      takerToken: TOKENS.fBTC.address,
      takerAmount: 1n * 10n ** 8n, // 1.00000000 fBTC
      makerAmount: 95_000_000_000n, // 95,000.000000 fUSD
    });
    const btcTinyBetter = makeStubVerifiedQuote({
      maker: makerA,
      takerToken: TOKENS.fBTC.address,
      takerAmount: 1n * 10n ** 8n,
      makerAmount: 95_000_000_001n, // +0.000001 fUSD
    });
    expect(sortQuotesByBestPrice([btcBase, btcTinyBetter]).map((q) => q.quote.maker)).toEqual([
      makerA,
      makerB,
    ]);
  });

  it('attemptRivalDecryption returns { decrypted: false, error } when a rival Maker tries to unseal another Maker quote', async () => {
    const taker = getDemoTakerIdentity();
    const makerA = deriveDeterministicIdentity('qoredark:maker:atlas-tight-desk-v1');
    const rivalMakerB = deriveDeterministicIdentity('qoredark:maker:bastion-block-desk-v1');
    const auditor = getDefaultAuditorIdentity();

    expect(DEFAULT_AUDITOR_SEED_LABEL).toBe('qoredark:default-auditor-ml-kem-1024-v1');
    expect(auditor.kemKeyHash).toBe(
      '0xb68f990d406195d2dd4588616c78df2e61c273d1b786c06031b42aa52bf9cca3',
    );

    const quote: Quote = {
      rfqId: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
      roomId: 1n,
      roomEpoch: 1n,
      maker: makerA.address,
      taker: taker.address,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 31_961_600_000n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 120),
      nonce: 77n,
      inventoryGroupId: 500n,
    };

    const quoteEnvelope = await signAndSealQuote(
      quote,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      makerA.pqcKeys.secretKey,
      makerA.pqcKeys.publicKey,
      taker.kemRecipient,
      auditor.kemRecipient,
    );

    // Intended Taker decrypts & verifies ML-DSA-87 cleanly
    const takerResult = await attemptRivalDecryption(
      quoteEnvelope,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );
    expect(takerResult.decrypted).toBe(true);
    if (takerResult.decrypted) {
      expect(takerResult.verifiedQuote.quote.makerAmount).toBe(quote.makerAmount);
    }

    // Rival Maker B MUST fail QoreSeal ML-KEM-1024 decryption cleanly with structured error
    const rivalResult = await attemptRivalDecryption(
      quoteEnvelope,
      rivalMakerB.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );
    expect(rivalResult.decrypted).toBe(false);
    if (!rivalResult.decrypted) {
      expect(rivalResult.error.length).toBeGreaterThan(0);
      expect(rivalResult.errorName.length).toBeGreaterThan(0);
    }
  });

  it('inspectAuditBundle & flipCiphertextByte verify valid bundles and fire AuditHashMismatchError on 1-byte tamper', async () => {
    const taker = getDemoTakerIdentity();
    const makerA = deriveDeterministicIdentity('qoredark:maker:atlas-tight-desk-v1');
    const makerB = deriveDeterministicIdentity('qoredark:maker:bastion-block-desk-v1');
    const auditor = getDefaultAuditorIdentity();
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const rfq: RfqPayload = {
      rfqId: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcdefabcd',
      roomId: 1n,
      roomEpoch: 1n,
      taker: taker.address,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      makerToken: TOKENS.fUSD.address,
      deadline: nowSec + 180n,
      takerKemRecipient: taker.kemRecipient,
      createdAt: Number(nowSec),
    };

    const quoteA: Quote = {
      rfqId: rfq.rfqId,
      roomId: 1n,
      roomEpoch: 1n,
      maker: makerA.address,
      taker: taker.address,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 31_961_600_000n,
      takerToken: TOKENS.fETH.address,
      takerAmount: rfq.takerAmount,
      deadline: nowSec + 120n,
      nonce: 10n,
      inventoryGroupId: 201n,
    };
    const quoteB: Quote = {
      ...quoteA,
      maker: makerB.address,
      makerAmount: 31_929_600_000n,
      nonce: 11n,
      inventoryGroupId: 202n,
    };

    const envA = await signAndSealQuote(
      quoteA,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      makerA.pqcKeys.secretKey,
      makerA.pqcKeys.publicKey,
      taker.kemRecipient,
      auditor.kemRecipient,
    );
    const envB = await signAndSealQuote(
      quoteB,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      makerB.pqcKeys.secretKey,
      makerB.pqcKeys.publicKey,
      taker.kemRecipient,
      auditor.kemRecipient,
    );

    const verA = await unsealAndVerifyQuote(envA, taker.kemKeys, CHAIN_CONFIG.evmChainId, DEFAULT_DESK_ADDRESS, 1n);
    const verB = await unsealAndVerifyQuote(envB, taker.kemKeys, CHAIN_CONFIG.evmChainId, DEFAULT_DESK_ADDRESS, 1n);

    const bundlePayload: AuditBundlePayload = {
      version: 1,
      rfq,
      winningQuoteHash: verA.quoteHash,
      allQuotes: [
        {
          quote: verA.quote,
          quoteHash: verA.quoteHash,
          makerSignatureHex: verA.makerSignatureHex,
          makerPublicKeyHex: verA.makerPublicKeyHex,
          selected: true,
        },
        {
          quote: verB.quote,
          quoteHash: verB.quoteHash,
          makerSignatureHex: verB.makerSignatureHex,
          makerPublicKeyHex: verB.makerPublicKeyHex,
          selected: false,
        },
      ],
      settlementMode: 'instant',
      createdAt: Number(nowSec),
    };

    const { envelope, bundleHash } = await buildAndSealAuditBundle(bundlePayload, auditor.kemRecipient);

    // Valid bundle passes hash match and decrypts locally with Auditor ML-KEM-1024 key
    const validInspection = await inspectAuditBundle(envelope, bundleHash, auditor.kemKeys);
    expect(validInspection.hashMatched).toBe(true);
    if (validInspection.hashMatched) {
      expect(validInspection.bundle.winningQuoteHash).toBe(verA.quoteHash);
      expect(validInspection.bundle.allQuotes).toHaveLength(2);
      expect(validInspection.computedHash.toLowerCase()).toBe(bundleHash.toLowerCase());
    }

    // Flip 1 ciphertext byte -> AuditHashMismatchError fires BEFORE decryption
    const tamperedCiphertext = flipCiphertextByte(envelope.ciphertextHex, 4);
    expect(tamperedCiphertext).not.toBe(envelope.ciphertextHex);
    expect(keccak256(hexToBytes(tamperedCiphertext))).not.toBe(bundleHash);

    const tamperedInspection = await inspectAuditBundle(
      { ...envelope, ciphertextHex: tamperedCiphertext },
      bundleHash,
      auditor.kemKeys,
    );
    expect(tamperedInspection.hashMatched).toBe(false);
    if (!tamperedInspection.hashMatched) {
      expect(tamperedInspection.errorName).toBe('AuditHashMismatchError');
      expect(tamperedInspection.error).toContain('AuditHashMismatch');
    }
  });

  it('executes full end-to-end local PQC RFQ -> 3 Maker blind quotes -> Taker settle -> Auditor verify flow', async () => {
    const taker = getDemoTakerIdentity();
    const auditor = getDefaultAuditorIdentity();

    const round = await runLocalPqcRfqRound({
      takerKemKeys: taker.kemKeys,
      takerAddress: taker.address,
      takerTokenSymbol: 'fETH',
      makerTokenSymbol: 'fUSD',
      takerAmountFormatted: '10',
      roomId: 1n,
      roomEpoch: 1n,
      deskAddress: DEFAULT_DESK_ADDRESS,
      chainId: CHAIN_CONFIG.evmChainId,
      auditorKemRecipient: auditor.kemRecipient,
    });

    // 1. Multi-recipient RFQ envelope includes all 3 makers + auditor
    expect(round.rfqEnvelope.kind).toBe('rfq');
    expect(round.rfqEnvelope.recipientKeyHashes).toContain(computeKemKeyHash(auditor.kemRecipient));

    // 2. All 3 autonomous sandbox makers responded with ML-DSA-87 signed + ML-KEM-1024 sealed blind quotes
    expect(round.quotes).toHaveLength(3);
    expect(round.rankedQuotes).toHaveLength(3);
    expect(round.rankedQuotes[0].deskName).toBe('Atlas Tight Desk'); // 12 bps beats 18 bps and 22 bps
    expect(round.rankedQuotes[0].verified.quote.makerAmount).toBeGreaterThan(
      round.rankedQuotes[1].verified.quote.makerAmount,
    );

    // 3. Wiretap captured opaque envelopes (1 RFQ + 3 Quotes) without plaintext leak
    expect(round.wiretapEvents).toHaveLength(4);
    for (const evt of round.wiretapEvents) {
      expect(evt.envelope.ciphertextHex.startsWith('0x')).toBe(true);
    }

    // 4. Rival Maker (Bastion) cryptographically fails to unseal Atlas's winning quote
    const bastionIdentity = deriveDeterministicIdentity('qoredark:maker:bastion-block-desk-v1');
    const rivalAttempt = await attemptRivalDecryption(
      round.rankedQuotes[0].envelope,
      bastionIdentity.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );
    expect(rivalAttempt.decrypted).toBe(false);

    // 5. Auditor seals & verifies Best-Execution bundle with tradeId and tamper resistance
    expect(round.auditInspection.hashMatched).toBe(true);
    if (round.auditInspection.hashMatched) {
      expect(round.auditInspection.bundle.allQuotes).toHaveLength(3);
      expect(round.auditInspection.bundle.allQuotes.filter((q) => q.selected)).toHaveLength(1);
      expect(round.auditInspection.bundle.winningQuoteHash).toBe(
        round.rankedQuotes[0].verified.quoteHash,
      );
    }

    const tampered = await inspectAuditBundle(
      {
        ...round.auditEnvelope,
        ciphertextHex: flipCiphertextByte(round.auditEnvelope.ciphertextHex, 2),
      },
      round.auditBundleHash,
      auditor.kemKeys,
    );
    expect(tampered.hashMatched).toBe(false);
    if (!tampered.hashMatched) {
      expect(tampered.errorName).toBe('AuditHashMismatchError');
    }
  });

  it('createRandomSessionKemIdentity generates distinct unpredictable ML-KEM-1024 keys for the same EVM address', () => {
    const walletAddr: Address = '0x9999999999999999999999999999999999999999';
    const sessionA = createRandomSessionKemIdentity(walletAddr);
    const sessionB = createRandomSessionKemIdentity(walletAddr);

    expect(sessionA.address).toBe(walletAddr);
    expect(sessionB.address).toBe(walletAddr);
    expect(sessionA.kemKeyHash).not.toBe(sessionB.kemKeyHash);
    expect(sessionA.kemKeys.mlkemSecretKey).not.toEqual(sessionB.kemKeys.mlkemSecretKey);
    expect(sessionA.kemKeys.mlkemPublicKey).not.toEqual(sessionB.kemKeys.mlkemPublicKey);

    // Must never match a deterministic address-derived identity
    const addressDerived = deriveDeterministicIdentity(`qoredark:taker-kem:${walletAddr.toLowerCase()}`);
    expect(sessionA.kemKeyHash).not.toBe(addressDerived.kemKeyHash);
  });

  it('validateDeliveredQuote enforces Maker PQC key binding, exact RFQ term parity, and active deadline', async () => {
    const taker = getDemoTakerIdentity();
    const makers = getSandboxMakerDirectory();
    const atlas = deriveDeterministicIdentity('qoredark:maker:atlas-tight-desk-v1');
    const rogue = deriveDeterministicIdentity('qoredark:rogue-impostor-v1');
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const currentRfq: RfqPayload = {
      rfqId: '0x1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
      roomId: 1n,
      roomEpoch: 1n,
      taker: taker.address,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      makerToken: TOKENS.fUSD.address,
      deadline: nowSec + 180n,
      takerKemRecipient: taker.kemRecipient,
    };

    const validQuote: Quote = {
      rfqId: currentRfq.rfqId,
      roomId: currentRfq.roomId,
      roomEpoch: currentRfq.roomEpoch,
      maker: atlas.address,
      taker: currentRfq.taker,
      makerToken: currentRfq.makerToken,
      makerAmount: 31_961_600_000n,
      takerToken: currentRfq.takerToken,
      takerAmount: currentRfq.takerAmount,
      deadline: nowSec + 120n,
      nonce: 500n,
      inventoryGroupId: 99n,
    };

    const validEnv = await signAndSealQuote(
      validQuote,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      atlas.pqcKeys.secretKey,
      atlas.pqcKeys.publicKey,
      taker.kemRecipient,
    );
    const validVerified = await unsealAndVerifyQuote(
      validEnv,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );

    // 1. Valid quote with matching directory entry passes
    const ok = validateDeliveredQuote(validVerified, currentRfq, makers, nowSec);
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.makerEntry.deskName).toBe('Atlas Tight Desk');
    }

    // 2. No active RFQ rejects
    const noRfq = validateDeliveredQuote(validVerified, null, makers, nowSec);
    expect(noRfq.valid).toBe(false);

    // 3. Spoofed Maker address signed with rogue ML-DSA-87 key rejects
    const spoofedEnv = await signAndSealQuote(
      validQuote,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      rogue.pqcKeys.secretKey,
      rogue.pqcKeys.publicKey,
      taker.kemRecipient,
    );
    const spoofedVerified = await unsealAndVerifyQuote(
      spoofedEnv,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );
    const spoofRes = validateDeliveredQuote(spoofedVerified, currentRfq, makers, nowSec);
    expect(spoofRes.valid).toBe(false);

    // 4. Mutated takerAmount rejects
    const mutatedAmountQuote: Quote = { ...validQuote, takerAmount: 999n * 10n ** 18n };
    const mutatedEnv = await signAndSealQuote(
      mutatedAmountQuote,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      atlas.pqcKeys.secretKey,
      atlas.pqcKeys.publicKey,
      taker.kemRecipient,
    );
    const mutatedVerified = await unsealAndVerifyQuote(
      mutatedEnv,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );
    expect(validateDeliveredQuote(mutatedVerified, currentRfq, makers, nowSec).valid).toBe(false);

    // 5. Mutated roomEpoch / expired deadline rejects
    const expiredRes = validateDeliveredQuote(
      validVerified,
      currentRfq,
      makers,
      validQuote.deadline,
    );
    expect(expiredRes.valid).toBe(false);
    expect(
      validateDeliveredQuote(
        validVerified,
        { ...currentRfq, roomEpoch: 2n },
        makers,
        nowSec,
      ).valid,
    ).toBe(false);
  });

  it('validateDemoSettlement & assertQuoteNotConsumed block underfunded fills and replay settles/slashes', () => {
    const balances = buildDemoSeededVaultBalances(); // 80 fETH in vault
    const quoteHash: Hex = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const consumed = new Set<string>();

    const fundedQuote: Quote = {
      rfqId: '0x1111111111111111111111111111111111111111111111111111111111111111',
      roomId: 1n,
      roomEpoch: 1n,
      maker: '0x1111111111111111111111111111111111111111',
      taker: '0x2222222222222222222222222222222222222222',
      makerToken: TOKENS.fUSD.address,
      makerAmount: 32_000n * 10n ** 6n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      deadline: 1_900_000_000n,
      nonce: 1n,
      inventoryGroupId: 1n,
    };

    expect(() =>
      validateDemoSettlement(fundedQuote, quoteHash, balances, consumed),
    ).not.toThrow();

    // Underfunded quote (100 fETH > 80 fETH in vault) MUST throw
    const oversizedQuote: Quote = { ...fundedQuote, takerAmount: 100n * 10n ** 18n };
    expect(() =>
      validateDemoSettlement(oversizedQuote, quoteHash, balances, consumed),
    ).toThrow(/Insufficient DarkVault/i);

    // Consumed quoteHash MUST reject both re-settle and re-slash
    consumed.add(quoteHash.toLowerCase());
    expect(() => assertQuoteNotConsumed(quoteHash, consumed)).toThrow(/already settled or slashed/i);
    expect(() =>
      validateDemoSettlement(fundedQuote, quoteHash, balances, consumed),
    ).toThrow(/already settled or slashed/i);
  });

  it('validateChunkBps & computeTrancheSchedule enforce 2..5 tranches summing to 10_000 bps with zero dust', () => {
    expect(validateChunkBps([3500, 4000, 2500]).valid).toBe(true);
    expect(validateChunkBps([5000, 5000]).valid).toBe(true);
    expect(validateChunkBps([2000, 2000, 2000, 2000, 2000]).valid).toBe(true);

    // Out-of-bounds tranche counts (< 2 or > 5)
    expect(validateChunkBps([10_000]).valid).toBe(false);
    expect(validateChunkBps([]).valid).toBe(false);
    expect(validateChunkBps([2000, 2000, 2000, 2000, 1000, 1000]).valid).toBe(false);

    // Invalid sums & non-positive / fractional bps
    expect(validateChunkBps([3500, 4000, 2000]).valid).toBe(false);
    expect(validateChunkBps([6000, 4001]).valid).toBe(false);
    expect(validateChunkBps([5000, 0, 5000]).valid).toBe(false);
    expect(validateChunkBps([5000.5, 4999.5]).valid).toBe(false);

    // Odd non-divisible totals must sum back with EXACT zero dust
    const makerTotal = 50_000_000_003n;
    const takerTotal = 10_000_000_000_000_000_007n;
    const schedule = computeTrancheSchedule(makerTotal, takerTotal, [3500, 4000, 2500], 0);
    expect(schedule.protocolFee).toBe(0n);
    expect(schedule.netMakerAmount).toBe(makerTotal);
    expect(schedule.makerChunks).toHaveLength(3);
    expect(schedule.takerChunks).toHaveLength(3);
    expect(schedule.makerChunks.reduce((acc, v) => acc + v, 0n)).toBe(makerTotal);
    expect(schedule.takerChunks.reduce((acc, v) => acc + v, 0n)).toBe(takerTotal);

    // With 25 bps protocol fee, fee is deducted upfront and remaining makerChunks sum cleanly
    const feeSchedule = computeTrancheSchedule(10_001_000_000n, 5_000_000_000_000_000_000n, [3500, 4000, 2500], 25);
    expect(feeSchedule.protocolFee).toBe((10_001_000_000n * 25n) / 10_000n);
    expect(feeSchedule.netMakerAmount).toBe(10_001_000_000n - feeSchedule.protocolFee);
    expect(feeSchedule.makerChunks.reduce((acc, v) => acc + v, 0n)).toBe(feeSchedule.netMakerAmount);
    expect(feeSchedule.takerChunks.reduce((acc, v) => acc + v, 0n)).toBe(5_000_000_000_000_000_000n);

    // Invalid config throws cleanly
    expect(() => computeTrancheSchedule(makerTotal, takerTotal, [3500, 3500])).toThrow();
    expect(() => computeTrancheSchedule(1n, takerTotal, [5000, 5000])).toThrow(/zero/i);

    // Random split generator & interval bounds
    for (const count of [2, 3, 4, 5]) {
      const generated = generateRandomChunkBps(count);
      expect(generated).toHaveLength(count);
      expect(validateChunkBps(generated).valid).toBe(true);
    }
    expect(validateMinBlockInterval(0n).valid).toBe(false);
    expect(validateMinBlockInterval(1n).valid).toBe(true);
    expect(validateMinBlockInterval(1000n).valid).toBe(true);
    expect(validateMinBlockInterval(1001n).valid).toBe(false);
  });

  it('executeOpenTrancheEscrow and executeReleaseTranche reject on reverted receipts and missing event logs', async () => {
    const maker: Address = '0x1111111111111111111111111111111111111111';
    const taker: Address = '0x2222222222222222222222222222222222222222';
    const takerStealth: Address = '0x3333333333333333333333333333333333333333';
    const deskAddress: Address = DEFAULT_DESK_ADDRESS;
    const txHash: Hex = '0x9999999999999999999999999999999999999999999999999999999999999999';
    const auditBundleHash: Hex = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
    const escrowId: Hex = '0xdddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd';

    const verifiedQuote = makeStubVerifiedQuote({
      maker,
      makerAmount: 32_000n * 10n ** 6n,
      takerAmount: 10n * 10n ** 18n,
    });

    const walletClient = {
      account: { address: taker, type: 'json-rpc' as const },
      chain: undefined,
      writeContract: async () => txHash,
    } as unknown as WalletClient;

    const makePublicClient = (receipt: {
      status: 'success' | 'reverted';
      blockNumber: bigint;
      logs: unknown[];
    }): PublicClient =>
      ({
        waitForTransactionReceipt: async () => receipt,
      }) as unknown as PublicClient;

    const config = {
      chunkBps: [3500, 4000, 2500],
      minBlockInterval: 2n,
      takerStealthRecipient: takerStealth,
      makerStealthRecipient: maker,
    };

    // 1. Reverted receipt on openTrancheEscrow MUST reject
    await expect(
      executeOpenTrancheEscrow(
        walletClient,
        makePublicClient({ status: 'reverted', blockNumber: 123n, logs: [] }),
        deskAddress,
        verifiedQuote,
        auditBundleHash,
        config,
      ),
    ).rejects.toThrow(/revert/i);

    // 2. Success receipt missing TrancheEscrowOpened log MUST reject (no silent computeTradeId fallback)
    await expect(
      executeOpenTrancheEscrow(
        walletClient,
        makePublicClient({ status: 'success', blockNumber: 123n, logs: [] }),
        deskAddress,
        verifiedQuote,
        auditBundleHash,
        config,
      ),
    ).rejects.toThrow(/TrancheEscrowOpened/i);

    // 3. Reverted receipt on releaseTranche MUST reject
    await expect(
      executeReleaseTranche(
        walletClient,
        makePublicClient({ status: 'reverted', blockNumber: 124n, logs: [] }),
        deskAddress,
        escrowId,
      ),
    ).rejects.toThrow(/revert/i);

    // 4. Success receipt missing TrancheReleased log MUST reject
    await expect(
      executeReleaseTranche(
        walletClient,
        makePublicClient({ status: 'success', blockNumber: 124n, logs: [] }),
        deskAddress,
        escrowId,
      ),
    ).rejects.toThrow(/TrancheReleased/i);

    // 5. Success receipts WITH expected event logs resolve cleanly
    const openTopics = encodeEventTopics({
      abi: QORE_DARK_DESK_ABI,
      eventName: 'TrancheEscrowOpened',
      args: {
        escrowId,
        rfqId: verifiedQuote.quote.rfqId,
        roomId: verifiedQuote.quote.roomId,
      },
    });
    const openData = encodeAbiParameters(
      [
        { type: 'address', name: 'maker' },
        { type: 'address', name: 'taker' },
        { type: 'uint8', name: 'chunkCount' },
        { type: 'uint64', name: 'minBlockInterval' },
        { type: 'bytes32', name: 'auditBundleHash' },
      ],
      [maker, taker, 3, 2n, auditBundleHash],
    );
    const openRes = await executeOpenTrancheEscrow(
      walletClient,
      makePublicClient({
        status: 'success',
        blockNumber: 123n,
        logs: [{ address: deskAddress, topics: openTopics, data: openData }],
      }),
      deskAddress,
      verifiedQuote,
      auditBundleHash,
      config,
    );
    expect(openRes).toEqual({ txHash, escrowId, blockNumber: 123n });

    const releaseTopics = encodeEventTopics({
      abi: QORE_DARK_DESK_ABI,
      eventName: 'TrancheReleased',
      args: {
        escrowId,
        trancheIndex: 0,
        caller: taker,
      },
    });
    const releaseData = encodeAbiParameters(
      [
        { type: 'uint8', name: 'releasedCount' },
        { type: 'uint8', name: 'totalTranches' },
      ],
      [1, 3],
    );
    const releaseRes = await executeReleaseTranche(
      walletClient,
      makePublicClient({
        status: 'success',
        blockNumber: 125n,
        logs: [{ address: deskAddress, topics: releaseTopics, data: releaseData }],
      }),
      deskAddress,
      escrowId,
    );
    expect(releaseRes).toEqual({
      txHash,
      blockNumber: 125n,
      releasedCount: 1,
      totalTranches: 3,
    });

    // 6. readProtocolFeeBps reads protocolFeeBps from QoreDarkDesk and feeds computeTrancheSchedule
    const feeClient = {
      readContract: async (params: { functionName: string }) =>
        params.functionName === 'protocolFeeBps' ? 25n : 0n,
    } as unknown as PublicClient;
    const feeBps = await readProtocolFeeBps(feeClient, deskAddress);
    expect(feeBps).toBe(25);
    const livePreview = computeTrancheSchedule(
      verifiedQuote.quote.makerAmount,
      verifiedQuote.quote.takerAmount,
      config.chunkBps,
      feeBps,
    );
    expect(livePreview.protocolFee).toBe((verifiedQuote.quote.makerAmount * 25n) / 10_000n);
    expect(livePreview.makerChunks.reduce((a, b) => a + b, 0n)).toBe(
      verifiedQuote.quote.makerAmount - livePreview.protocolFee,
    );
  });

  it('executeSettleNettedEpoch fails closed on reverted receipts / missing logs and cosignNettedBatchWithSandboxMaker verifies dual ML-DSA-87', async () => {
    const taker = getDemoTakerIdentity();
    const atlas = deriveDeterministicIdentity('qoredark:maker:atlas-tight-desk-v1');
    const auditor = getDefaultAuditorIdentity();
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const q1: Quote = {
      rfqId: '0x1111111111111111111111111111111111111111111111111111111111111111',
      roomId: 1n,
      roomEpoch: 1n,
      maker: atlas.address,
      taker: taker.address,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 32_000_000_000n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      deadline: nowSec + 180n,
      nonce: 301n,
      inventoryGroupId: 901n,
    };
    const q2: Quote = {
      rfqId: '0x2222222222222222222222222222222222222222222222222222222222222222',
      roomId: 1n,
      roomEpoch: 1n,
      maker: atlas.address,
      taker: taker.address,
      makerToken: TOKENS.fETH.address,
      makerAmount: 6n * 10n ** 18n,
      takerToken: TOKENS.fUSD.address,
      takerAmount: 19_100_000_000n,
      deadline: nowSec + 180n,
      nonce: 302n,
      inventoryGroupId: 902n,
    };

    const env1 = await signAndSealQuote(
      q1,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      atlas.pqcKeys.secretKey,
      atlas.pqcKeys.publicKey,
      taker.kemRecipient,
      auditor.kemRecipient,
    );
    const env2 = await signAndSealQuote(
      q2,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      atlas.pqcKeys.secretKey,
      atlas.pqcKeys.publicKey,
      taker.kemRecipient,
      auditor.kemRecipient,
    );

    const v1 = await unsealAndVerifyQuote(
      env1,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );
    const v2 = await unsealAndVerifyQuote(
      env2,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      1n,
    );

    const calc = computeNetDeltas([v1.quote, v2.quote], taker.address, atlas.address);
    const batchId: Hex = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const auditBundleHash: Hex = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    const batch: NettedEpochBatch = {
      batchId,
      roomId: 1n,
      roomEpoch: 1n,
      partyA: taker.address,
      partyB: atlas.address,
      deadline: nowSec + 150n,
      nonce: 55n,
      fillCount: 2,
      auditBundleHash,
      deltas: calc.deltas,
      consumedQuotes: [
        { maker: v1.quote.maker, nonce: v1.quote.nonce, inventoryGroupId: v1.quote.inventoryGroupId },
        { maker: v2.quote.maker, nonce: v2.quote.nonce, inventoryGroupId: v2.quote.inventoryGroupId },
      ],
    };

    const proposal: NettingProposalPayload = {
      version: 1,
      kind: 'netting-propose',
      batch,
      quotes: [
        {
          quote: v1.quote,
          quoteHash: v1.quoteHash,
          makerSignatureHex: v1.makerSignatureHex,
          makerPublicKeyHex: v1.makerPublicKeyHex,
          selected: true,
        },
        {
          quote: v2.quote,
          quoteHash: v2.quoteHash,
          makerSignatureHex: v2.makerSignatureHex,
          makerPublicKeyHex: v2.makerPublicKeyHex,
          selected: true,
        },
      ],
      takerKemRecipient: taker.kemRecipient,
      createdAt: Number(nowSec),
    };

    await expect(
      cosignNettedBatchWithSandboxMaker(
        {
          ...proposal,
          batch: {
            ...batch,
            consumedQuotes: [{ ...batch.consumedQuotes[0], nonce: 999n }, batch.consumedQuotes[1]],
          },
        },
        taker.kemKeys,
        CHAIN_CONFIG.evmChainId,
        DEFAULT_DESK_ADDRESS,
        auditor.kemRecipient,
      ),
    ).rejects.toThrow(/consumedQuotes/i);

    const cosignRes = await cosignNettedBatchWithSandboxMaker(
      proposal,
      taker.kemKeys,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      auditor.kemRecipient,
    );
    expect(
      verifyNettedBatchSignature(
        batch,
        CHAIN_CONFIG.evmChainId,
        DEFAULT_DESK_ADDRESS,
        cosignRes.cosign.makerSignatureHex,
        cosignRes.cosign.makerPublicKeyHex,
      ),
    ).toBe(true);

    const takerSig = signNettedBatch(
      batch,
      CHAIN_CONFIG.evmChainId,
      DEFAULT_DESK_ADDRESS,
      taker.pqcKeys.secretKey,
      taker.pqcKeys.publicKey,
    );

    const txHash: Hex = '0x9999999999999999999999999999999999999999999999999999999999999999';
    const walletClient = {
      account: { address: taker.address, type: 'json-rpc' as const },
      chain: undefined,
      writeContract: async () => txHash,
    } as unknown as WalletClient;

    const makePublicClient = (receipt: {
      status: 'success' | 'reverted';
      blockNumber: bigint;
      logs: unknown[];
    }): PublicClient =>
      ({
        waitForTransactionReceipt: async () => receipt,
      }) as unknown as PublicClient;

    // 1. Reverted receipt MUST reject
    await expect(
      executeSettleNettedEpoch(
        walletClient,
        makePublicClient({ status: 'reverted', blockNumber: 200n, logs: [] }),
        DEFAULT_DESK_ADDRESS,
        batch,
        takerSig.signatureHex,
        takerSig.publicKeyHex,
        cosignRes.cosign.makerSignatureHex,
        cosignRes.cosign.makerPublicKeyHex,
      ),
    ).rejects.toThrow(/revert/i);

    // 2. Missing NettedEpochSettled event log MUST reject
    await expect(
      executeSettleNettedEpoch(
        walletClient,
        makePublicClient({ status: 'success', blockNumber: 200n, logs: [] }),
        DEFAULT_DESK_ADDRESS,
        batch,
        takerSig.signatureHex,
        takerSig.publicKeyHex,
        cosignRes.cosign.makerSignatureHex,
        cosignRes.cosign.makerPublicKeyHex,
      ),
    ).rejects.toThrow(/NettedEpochSettled/i);

    // 3. Valid receipt with NettedEpochSettled log resolves cleanly
    const settledTopics = encodeEventTopics({
      abi: QORE_DARK_DESK_ABI,
      eventName: 'NettedEpochSettled',
      args: {
        batchId,
        roomId: batch.roomId,
        partyA: batch.partyA,
      },
    });
    const settledData = encodeAbiParameters(
      [
        { type: 'address', name: 'partyB' },
        { type: 'uint32', name: 'fillCount' },
        { type: 'uint8', name: 'deltaCount' },
        { type: 'bytes32', name: 'auditBundleHash' },
      ],
      [batch.partyB, batch.fillCount, batch.deltas.length, batch.auditBundleHash],
    );
    const settledRes = await executeSettleNettedEpoch(
      walletClient,
      makePublicClient({
        status: 'success',
        blockNumber: 200n,
        logs: [{ address: DEFAULT_DESK_ADDRESS, topics: settledTopics, data: settledData }],
      }),
      DEFAULT_DESK_ADDRESS,
      batch,
      takerSig.signatureHex,
      takerSig.publicKeyHex,
      cosignRes.cosign.makerSignatureHex,
      cosignRes.cosign.makerPublicKeyHex,
    );
    expect(settledRes).toEqual({
      txHash,
      batchId,
      blockNumber: 200n,
      fillCount: 2,
      deltaCount: 2,
    });
  });

  it('resolveNettingBatchTarget and canQueueQuoteForNetting preserve roomId/roomEpoch and enforce 64-fill cap', () => {
    const taker = getDemoTakerIdentity();
    const makerA: Address = '0x1111111111111111111111111111111111111111';
    const makerB: Address = '0x3333333333333333333333333333333333333333';
    const baseRfq: RfqPayload = {
      rfqId: '0x1111111111111111111111111111111111111111111111111111111111111111',
      roomId: 0n,
      roomEpoch: 0n,
      taker: taker.address,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      makerToken: TOKENS.fUSD.address,
      deadline: 1_800_000_300n,
      takerKemRecipient: taker.kemRecipient,
    };

    const makeQueueItem = (idx: number, roomId = 0n, roomEpoch = 0n, maker = makerA): NettedBatchQueueEntry => {
      const verified = makeStubVerifiedQuote({
        maker,
        makerAmount: 32_000n * 10n ** 6n,
        takerAmount: 10n * 10n ** 18n,
        nonce: BigInt(idx + 1),
      });
      verified.quote.roomId = roomId;
      verified.quote.roomEpoch = roomEpoch;
      return {
        id: `${verified.quoteHash.toLowerCase()}-${idx}`,
        quoteEntry: {
          id: `q-${idx}`,
          deskName: 'Atlas Tight Desk',
          verified,
          envelope: {} as never,
          receivedAtMs: 1_700_000_000_000,
        },
        rfq: { ...baseRfq, roomId, roomEpoch },
        allQuotesFromRound: [],
      };
    };

    // Empty queue uses UI roomId/roomEpoch
    expect(resolveNettingBatchTarget([], 1n, 3n, 3)).toEqual({ roomId: 1n, roomEpoch: 3n });

    // Non-empty Room 0 queue MUST inherit Room 0 / Epoch 0 even if UI toggled to Room 1 / Epoch 2
    const room0Queue = [makeQueueItem(0, 0n, 0n)];
    expect(resolveNettingBatchTarget(room0Queue, 1n, 2n, 3)).toEqual({
      roomId: 0n,
      roomEpoch: 0n,
    });

    // Queue + 3 sample legs > 64 MUST throw cleanly
    const queue62 = Array.from({ length: 62 }, (_, i) => makeQueueItem(i, 0n, 0n));
    expect(() => resolveNettingBatchTarget(queue62, 0n, 0n, 3)).toThrow(/64/);

    // canQueueQuoteForNetting blocks room mismatch, maker mismatch, and 64-fill cap
    const room1Candidate = makeQueueItem(99, 1n, 1n, makerA).quoteEntry;
    expect(canQueueQuoteForNetting(room0Queue, room1Candidate, new Set()).ok).toBe(false);

    const otherMakerCandidate = makeQueueItem(100, 0n, 0n, makerB).quoteEntry;
    expect(canQueueQuoteForNetting(room0Queue, otherMakerCandidate, new Set()).ok).toBe(false);

    const queue64 = Array.from({ length: 64 }, (_, i) => makeQueueItem(i, 0n, 0n));
    const validExtraCandidate = makeQueueItem(101, 0n, 0n, makerA).quoteEntry;
    expect(canQueueQuoteForNetting(queue64, validExtraCandidate, new Set()).ok).toBe(false);
  });

  it('Layer 1 write helpers fail closed on reverted receipts, missing logs, and spoofed log addresses', async () => {
    const maker: Address = '0x1111111111111111111111111111111111111111';
    const taker: Address = '0x2222222222222222222222222222222222222222';
    const unrelatedContract: Address = '0x9999999999999999999999999999999999999999';
    const deskAddress: Address = DEFAULT_DESK_ADDRESS;
    const txHash: Hex = '0x8888888888888888888888888888888888888888888888888888888888888888';
    const auditBundleHash: Hex = '0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc';
    const tradeId: Hex = '0x7777777777777777777777777777777777777777777777777777777777777777';

    const verifiedQuote = makeStubVerifiedQuote({
      maker,
      makerAmount: 32_000n * 10n ** 6n,
      takerAmount: 10n * 10n ** 18n,
    });

    const walletClient = {
      account: { address: taker, type: 'json-rpc' as const },
      chain: undefined,
      writeContract: async () => txHash,
    } as unknown as WalletClient;

    const makePublicClient = (
      receipts: Array<{ status: 'success' | 'reverted'; blockNumber: bigint; logs: unknown[] }>,
      allowance = 0n,
    ): PublicClient => {
      let idx = 0;
      return {
        readContract: async () => allowance,
        waitForTransactionReceipt: async () => receipts[Math.min(idx++, receipts.length - 1)],
      } as unknown as PublicClient;
    };

    // 1. depositNativeToVault, depositErc20ToVault (approve & deposit), withdrawToStealth revert checks
    await expect(
      depositNativeToVault(
        walletClient,
        makePublicClient([{ status: 'reverted', blockNumber: 1n, logs: [] }]),
        deskAddress,
        10n ** 18n,
      ),
    ).rejects.toThrow(/revert/i);

    await expect(
      depositErc20ToVault(
        walletClient,
        makePublicClient([{ status: 'reverted', blockNumber: 1n, logs: [] }], 0n),
        deskAddress,
        TOKENS.fUSD.address,
        1_000_000n,
      ),
    ).rejects.toThrow(/approve.*revert/i);

    await expect(
      depositErc20ToVault(
        walletClient,
        makePublicClient(
          [
            { status: 'success', blockNumber: 1n, logs: [] },
            { status: 'reverted', blockNumber: 2n, logs: [] },
          ],
          0n,
        ),
        deskAddress,
        TOKENS.fUSD.address,
        1_000_000n,
      ),
    ).rejects.toThrow(/deposit.*revert/i);

    await expect(
      withdrawToStealth(
        walletClient,
        makePublicClient([{ status: 'reverted', blockNumber: 1n, logs: [] }]),
        deskAddress,
        TOKENS.fUSD.address,
        1_000_000n,
        taker,
      ),
    ).rejects.toThrow(/revert/i);

    // 2. executeFillQuote rejects reverted receipt, missing QuoteFilled log, or unrelated emitter
    await expect(
      executeFillQuote(
        walletClient,
        makePublicClient([{ status: 'reverted', blockNumber: 10n, logs: [] }]),
        deskAddress,
        verifiedQuote,
        auditBundleHash,
      ),
    ).rejects.toThrow(/revert/i);

    await expect(
      executeFillQuote(
        walletClient,
        makePublicClient([{ status: 'success', blockNumber: 10n, logs: [] }]),
        deskAddress,
        verifiedQuote,
        auditBundleHash,
      ),
    ).rejects.toThrow(/QuoteFilled/i);

    const fillTopics = encodeEventTopics({
      abi: QORE_DARK_DESK_ABI,
      eventName: 'QuoteFilled',
      args: { tradeId, rfqId: verifiedQuote.quote.rfqId, roomId: verifiedQuote.quote.roomId },
    });
    const fillData = encodeAbiParameters(
      [
        { type: 'address', name: 'maker' },
        { type: 'address', name: 'taker' },
        { type: 'bytes32', name: 'auditBundleHash' },
      ],
      [maker, taker, auditBundleHash],
    );

    await expect(
      executeFillQuote(
        walletClient,
        makePublicClient([
          {
            status: 'success',
            blockNumber: 10n,
            logs: [{ address: unrelatedContract, topics: fillTopics, data: fillData }],
          },
        ]),
        deskAddress,
        verifiedQuote,
        auditBundleHash,
      ),
    ).rejects.toThrow(/QuoteFilled/i);

    const validFill = await executeFillQuote(
      walletClient,
      makePublicClient([
        {
          status: 'success',
          blockNumber: 10n,
          logs: [{ address: deskAddress, topics: fillTopics, data: fillData }],
        },
      ]),
      deskAddress,
      verifiedQuote,
      auditBundleHash,
    );
    expect(validFill).toEqual({ txHash, tradeId });

    // 3. executeSlashMakerDefault rejects reverted receipt, missing MakerSlashed log, or unrelated emitter
    await expect(
      executeSlashMakerDefault(
        walletClient,
        makePublicClient([{ status: 'reverted', blockNumber: 11n, logs: [] }]),
        deskAddress,
        verifiedQuote,
      ),
    ).rejects.toThrow(/revert/i);

    await expect(
      executeSlashMakerDefault(
        walletClient,
        makePublicClient([{ status: 'success', blockNumber: 11n, logs: [] }]),
        deskAddress,
        verifiedQuote,
      ),
    ).rejects.toThrow(/MakerSlashed/i);

    const slashTopics = encodeEventTopics({
      abi: QORE_DARK_DESK_ABI,
      eventName: 'MakerSlashed',
      args: { quoteHash: verifiedQuote.quoteHash, maker, taker },
    });
    const slashData = encodeAbiParameters(
      [
        { type: 'address', name: 'bondToken' },
        { type: 'uint256', name: 'slashedAmount' },
        { type: 'uint256', name: 'takerCompensation' },
        { type: 'uint256', name: 'treasuryShare' },
      ],
      [TOKENS.fUSD.address, 1_600_000_000n, 800_000_000n, 800_000_000n],
    );

    await expect(
      executeSlashMakerDefault(
        walletClient,
        makePublicClient([
          {
            status: 'success',
            blockNumber: 11n,
            logs: [{ address: unrelatedContract, topics: slashTopics, data: slashData }],
          },
        ]),
        deskAddress,
        verifiedQuote,
      ),
    ).rejects.toThrow(/MakerSlashed/i);

    const validSlash = await executeSlashMakerDefault(
      walletClient,
      makePublicClient([
        {
          status: 'success',
          blockNumber: 11n,
          logs: [{ address: deskAddress, topics: slashTopics, data: slashData }],
        },
      ]),
      deskAddress,
      verifiedQuote,
    );
    expect(validSlash.slashedAmount).toBe(1_600_000_000n);
    expect(validSlash.takerCompensation).toBe(800_000_000n);
    expect(validSlash.treasuryShare).toBe(800_000_000n);
  });

  it('validateDemoSettlement, validateDemoNettedSettlement, and pruneConsumedMakerQuotes enforce TTL expiry, consumedQuotes parity, and clean restock pruning', () => {
    const balances = buildDemoSeededVaultBalances();
    const makerA: Address = '0x1111111111111111111111111111111111111111';
    const makerB: Address = '0x3333333333333333333333333333333333333333';
    const taker: Address = '0x2222222222222222222222222222222222222222';
    const nowSec = 1_800_000_000n;

    const v1 = makeStubVerifiedQuote({
      maker: makerA,
      makerToken: TOKENS.fUSD.address,
      takerToken: TOKENS.fETH.address,
      makerAmount: 32_000n * 10n ** 6n,
      takerAmount: 10n * 10n ** 18n,
      deadline: nowSec + 120n,
      nonce: 1n,
      inventoryGroupId: 101n,
    });
    const v2 = makeStubVerifiedQuote({
      maker: makerA,
      makerToken: TOKENS.fETH.address,
      takerToken: TOKENS.fUSD.address,
      makerAmount: 6n * 10n ** 18n,
      takerAmount: 19_100n * 10n ** 6n,
      deadline: nowSec + 120n,
      nonce: 2n,
      inventoryGroupId: 102n,
    });

    // 1. Expired quote rejected by validateDemoSettlement
    expect(() =>
      validateDemoSettlement(
        v1.quote,
        v1.quoteHash,
        balances,
        new Set(),
        v1.quote.deadline,
      ),
    ).toThrow(/expired/i);

    const calc = computeNetDeltas([v1.quote, v2.quote], taker, makerA);
    const validBatch: NettedEpochBatch = {
      batchId: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      roomId: 0n,
      roomEpoch: 0n,
      partyA: taker,
      partyB: makerA,
      deadline: nowSec + 100n,
      nonce: 55n,
      fillCount: 2,
      auditBundleHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      deltas: calc.deltas,
      consumedQuotes: [
        { maker: v1.quote.maker, nonce: v1.quote.nonce, inventoryGroupId: v1.quote.inventoryGroupId },
        { maker: v2.quote.maker, nonce: v2.quote.nonce, inventoryGroupId: v2.quote.inventoryGroupId },
      ],
    };

    const queued = [
      { quote: v1.quote, quoteHash: v1.quoteHash },
      { quote: v2.quote, quoteHash: v2.quoteHash },
    ];

    // 2. Valid unexpired batch passes
    expect(() =>
      validateDemoNettedSettlement(validBatch, balances, queued, new Set(), nowSec),
    ).not.toThrow();

    // 3. Expired batch deadline rejects
    expect(() =>
      validateDemoNettedSettlement(validBatch, balances, queued, new Set(), validBatch.deadline),
    ).toThrow(/expired/i);

    // 4. Expired queued quote rejects
    expect(() =>
      validateDemoNettedSettlement(
        { ...validBatch, deadline: v1.quote.deadline + 10n },
        balances,
        [{ quote: { ...v1.quote, deadline: nowSec }, quoteHash: v1.quoteHash }, queued[1]],
        new Set(),
        nowSec,
      ),
    ).toThrow(/expired/i);

    // 5. Altered consumedQuotes rejects
    expect(() =>
      validateDemoNettedSettlement(
        {
          ...validBatch,
          consumedQuotes: [
            { ...validBatch.consumedQuotes[0], nonce: 999n },
            validBatch.consumedQuotes[1],
          ],
        },
        balances,
        queued,
        new Set(),
        nowSec,
      ),
    ).toThrow(/consumedQuotes/i);

    // 6. pruneConsumedMakerQuotes removes only consumed quotes for target maker & clears selectedQuoteId if pruned
    const vOtherMaker = makeStubVerifiedQuote({
      maker: makerB,
      makerAmount: 31_900n * 10n ** 6n,
      takerAmount: 10n * 10n ** 18n,
      nonce: 3n,
      inventoryGroupId: 103n,
    });
    const list: DecryptedDeskQuote[] = [
      { id: 'v1', deskName: 'Vanguard RWA Desk', verified: v1, envelope: {} as never, receivedAtMs: 1 },
      { id: 'v2', deskName: 'Vanguard RWA Desk', verified: v2, envelope: {} as never, receivedAtMs: 2 },
      { id: 'b1', deskName: 'Bastion Block Desk', verified: vOtherMaker, envelope: {} as never, receivedAtMs: 3 },
    ];
    const consumed = new Set<string>([v1.quoteHash.toLowerCase()]);
    const pruned = pruneConsumedMakerQuotes(list, makerA, consumed, 'v1');
    expect(pruned.quotes.map((q) => q.id)).toEqual(['v2', 'b1']);
    expect(pruned.selectedQuoteId).toBeNull();

    const prunedKeepSel = pruneConsumedMakerQuotes(list, makerA, consumed, 'b1');
    expect(prunedKeepSel.selectedQuoteId).toBe('b1');
  });
});
