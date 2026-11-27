import { describe, it, expect } from 'vitest';
import { getAddress, hexToBytes, keccak256, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { recipientOf, sealKeysFromSeed, open, seal } from '@qorechain/qoreseal';
import { pqKeyFromSeed, pqVerify } from '@qorechain/qoresign';
import {
  CHAIN_CONFIG,
  PQC_CONSTANTS,
  PROTOCOL_CONSTANTS,
  TOKENS,
} from '../constants';
import {
  AuditHashMismatchError,
  CONSUMED_QUOTE_REF_TYPEHASH,
  EnvelopeValidationError,
  InvalidQuoteSignatureError,
  NETTED_BATCH_TYPEHASH,
  NET_DELTA_TYPEHASH,
  QORE_DARK_DESK_ABI,
  QUOTE_TYPEHASH,
  StaleRoomEpochError,
  buildAndSealAuditBundle,
  computeKemKeyHash,
  computeNetDeltas,
  computePqcKeyHash,
  deserializeEnvelope,
  deserializeNettedBatch,
  deserializeQuote,
  deserializeQuoteEnvelope,
  hashNettedBatch,
  hashQuote,
  sealNettingEnvelope,
  sealRfqEnvelope,
  serializeEnvelope,
  serializeNettedBatch,
  serializeQuote,
  signAndSealQuote,
  signNettedBatch,
  unsealAndVerifyQuote,
  unsealNettingEnvelope,
  unsealRfqEnvelope,
  verifyAndUnsealAuditBundle,
  verifyNettedBatchSignature,
  type AuditBundlePayload,
  type ConsumedQuoteRef,
  type NettedEpochBatch,
  type NettingCosignPayload,
  type NettingProposalPayload,
  type Quote,
  type RfqPayload,
} from '../index';

function deterministicSeed(tag: number): Uint8Array {
  const seed = new Uint8Array(32);
  seed.fill(tag);
  seed[0] = tag;
  seed[31] = (tag * 17) & 0xff;
  return seed;
}

function flipHexByte(hex: Hex, byteOffsetFromEnd = 2): Hex {
  const bytes = hexToBytes(hex);
  const idx = bytes.length - byteOffsetFromEnd;
  bytes[idx] ^= 0x01;
  return toHex(bytes);
}

describe('QoreDark Shared Crypto Core', () => {
  const deskAddr: Address = '0x0000000000000000000000000000000000009800';
  const makerAAddr: Address = '0x1111111111111111111111111111111111111111';
  const makerBAddr: Address = '0x3333333333333333333333333333333333333333';
  const takerAddr: Address = '0x2222222222222222222222222222222222222222';
  const rfqId: Hex = '0x1111111111111111111111111111111111111111111111111111111111111111';

  it('test_HashQuoteMatchesSolidityQuoteHash', () => {
    expect(QUOTE_TYPEHASH).toBe(
      '0xc1fb374c3028ebc23d870a475af8b5ec650b8e8ce308779db663a4f673f6f1f8',
    );

    const pinnedQuote: Quote = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 50_000_000_000n,
      takerToken: TOKENS.QOR.address,
      takerAmount: 25_000_000_000_000_000_000n,
      deadline: 1_700_000_300n,
      nonce: 42n,
      inventoryGroupId: 7n,
    };

    const digest = hashQuote(CHAIN_CONFIG.evmChainId, deskAddr, pinnedQuote);
    expect(digest).toBe(
      '0x85c0eee7db291a44611c4279c7e0764f7e5eaad0f75bfc1a28a1c6b1f3ea3f42',
    );

    // Verify lowercase / checksummed address equivalence and Quote serialization round-trip
    const digestLower = hashQuote(
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      {
        ...pinnedQuote,
        makerToken: TOKENS.fUSD.address.toLowerCase() as Address,
      },
    );
    expect(digestLower).toBe(digest);

    const serialized = serializeQuote(pinnedQuote);
    expect(() => JSON.stringify(serialized)).not.toThrow();
    const deserialized = deserializeQuote(serialized);
    expect(deserialized).toEqual({
      ...pinnedQuote,
      maker: getAddress(pinnedQuote.maker),
      taker: getAddress(pinnedQuote.taker),
      makerToken: getAddress(pinnedQuote.makerToken),
      takerToken: getAddress(pinnedQuote.takerToken),
    });

    // Verify QORE_DARK_DESK_ABI exports all Task 2 + Task 3 functions, events, and errors
    const fnNames = new Set<string>(
      QORE_DARK_DESK_ABI.filter((entry) => entry.type === 'function').map((entry) => entry.name),
    );
    const eventNames = new Set<string>(
      QORE_DARK_DESK_ABI.filter((entry) => entry.type === 'event').map((entry) => entry.name),
    );
    const errorNames = new Set<string>(
      QORE_DARK_DESK_ABI.filter((entry) => entry.type === 'error').map((entry) => entry.name),
    );

    for (const requiredFn of [
      'fillQuote',
      'slashMakerDefault',
      'deposit',
      'depositNative',
      'withdrawTo',
      'postMakerBond',
      'requestBondWithdrawal',
      'executeBondWithdrawal',
      'registerDeskPqcKey',
      'createRoom',
      'setRoomMember',
      'quoteHash',
      'balances',
      'makerBonds',
      'rooms',
      'roomMembers',
      'takerStats',
      'anchoredAudits',
      'groupConsumed',
    ]) {
      expect(fnNames.has(requiredFn)).toBe(true);
    }
    expect(eventNames.has('QuoteFilled')).toBe(true);
    expect(eventNames.has('MakerSlashed')).toBe(true);
    expect(errorNames.has('StaleRoomEpoch')).toBe(true);
    expect(errorNames.has('GroupAlreadyConsumed')).toBe(true);

    const quoteHashAbiItem = QORE_DARK_DESK_ABI.find(
      (entry) => entry.type === 'function' && entry.name === 'quoteHash',
    );
    expect(quoteHashAbiItem).toBeDefined();
    if (quoteHashAbiItem && quoteHashAbiItem.type === 'function') {
      expect(toFunctionSelector(quoteHashAbiItem)).toBe('0x9f239b37');
    }
  });

  it('test_MultiRecipientRfqEnvelopeDecryptsForInvitedMakersAndFailsForOutsider', async () => {
    const takerKem = sealKeysFromSeed(deterministicSeed(1));
    const maker1Kem = sealKeysFromSeed(deterministicSeed(2));
    const maker2Kem = sealKeysFromSeed(deterministicSeed(3));
    const outsiderKem = sealKeysFromSeed(deterministicSeed(4));
    const auditorKem = sealKeysFromSeed(deterministicSeed(5));

    const rfq: RfqPayload = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      taker: takerAddr,
      takerToken: TOKENS.QOR.address,
      takerAmount: 25_000_000_000_000_000_000n,
      makerToken: TOKENS.fUSD.address,
      deadline: 1_700_000_300n,
      takerKemRecipient: recipientOf(takerKem),
      createdAt: 1_700_000_000,
    };

    const envelope = await sealRfqEnvelope(
      rfq,
      [recipientOf(maker1Kem), recipientOf(maker2Kem)],
      recipientOf(auditorKem),
    );

    expect(envelope.kind).toBe('rfq');
    expect(envelope.purpose).toBe(PROTOCOL_CONSTANTS.rfqSealPurpose);
    expect(envelope.roomId).toBe(1n);
    expect(envelope.roomEpoch).toBe(2n);
    expect(envelope.recipientKeyHashes).toContain(computeKemKeyHash(recipientOf(maker1Kem)));
    expect(envelope.recipientKeyHashes).toContain(computeKemKeyHash(recipientOf(maker2Kem)));
    expect(envelope.recipientKeyHashes).toContain(computeKemKeyHash(recipientOf(auditorKem)));
    expect(envelope.recipientKeyHashes).not.toContain(computeKemKeyHash(recipientOf(outsiderKem)));

    // JSON wire round-trip
    const wire = JSON.stringify(serializeEnvelope(envelope));
    const parsedEnvelope = deserializeEnvelope(JSON.parse(wire));
    expect(parsedEnvelope.roomId).toBe(1n);
    expect(parsedEnvelope.roomEpoch).toBe(2n);

    // Invited Makers & Auditor decrypt identically
    const dec1 = await unsealRfqEnvelope(parsedEnvelope, maker1Kem, 2n);
    const dec2 = await unsealRfqEnvelope(parsedEnvelope, maker2Kem, 2n);
    const decAud = await unsealRfqEnvelope(parsedEnvelope, auditorKem, 2n);

    expect(dec1.rfqId).toBe(rfq.rfqId);
    expect(dec1.takerAmount).toBe(rfq.takerAmount);
    expect(dec1.roomEpoch).toBe(2n);
    expect(dec1.takerKemRecipient.mlkemPublicKey).toEqual(takerKem.mlkemPublicKey);
    expect(dec2).toEqual(dec1);
    expect(decAud).toEqual(dec1);

    // Outsider Maker cannot decrypt
    await expect(unsealRfqEnvelope(parsedEnvelope, outsiderKem, 2n)).rejects.toThrow();
  });

  it('test_BlindQuoteDecryptsForTakerAndFailsForRivalMaker', async () => {
    const takerKem = sealKeysFromSeed(deterministicSeed(10));
    const makerAKem = sealKeysFromSeed(deterministicSeed(11));
    const makerBKem = sealKeysFromSeed(deterministicSeed(12));
    const auditorKem = sealKeysFromSeed(deterministicSeed(13));

    const makerAPq = pqKeyFromSeed(deterministicSeed(21));
    const makerBPq = pqKeyFromSeed(deterministicSeed(22));

    const quoteA: Quote = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 50_000_000_000n,
      takerToken: TOKENS.QOR.address,
      takerAmount: 25_000_000_000_000_000_000n,
      deadline: 1_700_000_300n,
      nonce: 42n,
      inventoryGroupId: 7n,
    };

    const quoteEnvelope = await signAndSealQuote(
      quoteA,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      makerAPq.secretKey,
      makerAPq.publicKey,
      recipientOf(takerKem),
      recipientOf(auditorKem),
    );

    expect(quoteEnvelope.kind).toBe('quote');
    expect(quoteEnvelope.purpose).toBe(PROTOCOL_CONSTANTS.quoteSealPurpose);
    expect(quoteEnvelope.roomId).toBe(1n);
    expect(quoteEnvelope.roomEpoch).toBe(2n);

    // Wire round-trip preserves quote envelope
    const wire = JSON.stringify(serializeEnvelope(quoteEnvelope));
    const decodedEnvelope = deserializeQuoteEnvelope(JSON.parse(wire));

    // Taker decrypts and verifies ML-DSA-87 signature
    const verified = await unsealAndVerifyQuote(
      decodedEnvelope,
      takerKem,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      2n,
    );

    expect(verified.quote).toEqual({
      ...quoteA,
      maker: getAddress(quoteA.maker),
      taker: getAddress(quoteA.taker),
      makerToken: getAddress(quoteA.makerToken),
      takerToken: getAddress(quoteA.takerToken),
    });
    expect(verified.quoteHash).toBe(
      '0x85c0eee7db291a44611c4279c7e0764f7e5eaad0f75bfc1a28a1c6b1f3ea3f42',
    );
    expect(verified.makerSignature.length).toBe(PQC_CONSTANTS.mlDsa87SignatureLength);
    expect(verified.makerPublicKey.length).toBe(PQC_CONSTANTS.mlDsa87PublicKeyLength);
    expect(verified.makerPqcKeyHash).toBe(computePqcKeyHash(makerAPq.publicKey));
    expect(
      pqVerify(verified.makerPublicKey, hexToBytes(verified.quoteHash), verified.makerSignature),
    ).toBe(true);

    // Auditor can also decrypt when passed as optional auditor recipient
    const auditorVerified = await unsealAndVerifyQuote(
      decodedEnvelope,
      auditorKem,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      2n,
    );
    expect(auditorVerified.quoteHash).toBe(verified.quoteHash);

    // Rival Maker B MUST fail decryption
    await expect(
      unsealAndVerifyQuote(decodedEnvelope, makerBKem, CHAIN_CONFIG.evmChainId, deskAddr, 2n),
    ).rejects.toThrow();

    // Even Maker A (not in recipients) cannot decrypt once sealed to Taker + Auditor
    await expect(
      unsealAndVerifyQuote(decodedEnvelope, makerAKem, CHAIN_CONFIG.evmChainId, deskAddr, 2n),
    ).rejects.toThrow();

    // Wrong contract address / chainId fails quote hash / signature verification
    await expect(
      unsealAndVerifyQuote(
        decodedEnvelope,
        takerKem,
        CHAIN_CONFIG.evmChainId,
        '0x0000000000000000000000000000000000009999',
        2n,
      ),
    ).rejects.toThrow(EnvelopeValidationError);

    // Signing with mismatched ML-DSA-87 publicKey/secretKey rejects immediately
    await expect(
      signAndSealQuote(
        quoteA,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        makerAPq.secretKey,
        makerBPq.publicKey,
        recipientOf(takerKem),
      ),
    ).rejects.toThrow(InvalidQuoteSignatureError);

    // Re-sealed envelope carrying a tampered ML-DSA-87 signature rejects with InvalidQuoteSignatureError
    const forgedInner = {
      version: 1,
      quote: serializeQuote(quoteA),
      quoteHash: verified.quoteHash,
      makerSignatureHex: flipHexByte(verified.makerSignatureHex, 10),
      makerPublicKeyHex: verified.makerPublicKeyHex,
    };
    const forgedSealedBytes = seal({
      chainId: CHAIN_CONFIG.cosmosChainId,
      purpose: PROTOCOL_CONSTANTS.quoteSealPurpose,
      recipients: [recipientOf(takerKem)],
      plaintext: new TextEncoder().encode(JSON.stringify(forgedInner)),
      aad: new TextEncoder().encode(`qoredark:quote:v1:${quoteA.roomId}:${quoteA.roomEpoch}`),
      mode: 'hybrid',
    });
    const forgedEnvelope = {
      ...quoteEnvelope,
      ciphertextHex: toHex(forgedSealedBytes),
    };
    await expect(
      unsealAndVerifyQuote(forgedEnvelope, takerKem, CHAIN_CONFIG.evmChainId, deskAddr, 2n),
    ).rejects.toThrow(InvalidQuoteSignatureError);
  });

  it('test_TamperedCiphertextByteFailsUnsealAndAuditHashCheck', async () => {
    const takerKem = sealKeysFromSeed(deterministicSeed(30));
    const auditorKem = sealKeysFromSeed(deterministicSeed(31));
    const makerAPq = pqKeyFromSeed(deterministicSeed(32));
    const makerBPq = pqKeyFromSeed(deterministicSeed(33));

    const rfq: RfqPayload = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      taker: takerAddr,
      takerToken: TOKENS.QOR.address,
      takerAmount: 25_000_000_000_000_000_000n,
      makerToken: TOKENS.fUSD.address,
      deadline: 1_700_000_300n,
      takerKemRecipient: recipientOf(takerKem),
    };

    const quoteA: Quote = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 50_000_000_000n,
      takerToken: TOKENS.QOR.address,
      takerAmount: 25_000_000_000_000_000_000n,
      deadline: 1_700_000_300n,
      nonce: 42n,
      inventoryGroupId: 7n,
    };

    const quoteB: Quote = {
      ...quoteA,
      maker: makerBAddr,
      makerAmount: 49_500_000_000n,
      nonce: 9n,
      inventoryGroupId: 3n,
    };

    const sealedA = await signAndSealQuote(
      quoteA,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      makerAPq.secretKey,
      makerAPq.publicKey,
      recipientOf(takerKem),
      recipientOf(auditorKem),
    );
    const sealedB = await signAndSealQuote(
      quoteB,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      makerBPq.secretKey,
      makerBPq.publicKey,
      recipientOf(takerKem),
      recipientOf(auditorKem),
    );

    const verifiedA = await unsealAndVerifyQuote(
      sealedA,
      takerKem,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      2n,
    );
    const verifiedB = await unsealAndVerifyQuote(
      sealedB,
      takerKem,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      2n,
    );

    const bundle: AuditBundlePayload = {
      version: 1,
      rfq,
      winningQuoteHash: verifiedA.quoteHash,
      allQuotes: [
        {
          quote: verifiedA.quote,
          quoteHash: verifiedA.quoteHash,
          makerSignatureHex: verifiedA.makerSignatureHex,
          makerPublicKeyHex: verifiedA.makerPublicKeyHex,
          selected: true,
        },
        {
          quote: verifiedB.quote,
          quoteHash: verifiedB.quoteHash,
          makerSignatureHex: verifiedB.makerSignatureHex,
          makerPublicKeyHex: verifiedB.makerPublicKeyHex,
          selected: false,
        },
      ],
      settlementMode: 'instant',
      createdAt: 1_700_000_050,
    };

    const { envelope, bundleHash } = await buildAndSealAuditBundle(
      bundle,
      recipientOf(auditorKem),
    );

    expect(bundleHash).toBe(keccak256(hexToBytes(envelope.ciphertextHex)));

    // Auditor unseals cleanly against matching on-chain hash
    const unsealed = await verifyAndUnsealAuditBundle(envelope, bundleHash, auditorKem);
    expect(unsealed.winningQuoteHash).toBe(verifiedA.quoteHash);
    expect(unsealed.allQuotes).toHaveLength(2);
    expect(unsealed.allQuotes[0].selected).toBe(true);
    expect(unsealed.allQuotes[1].selected).toBe(false);
    expect(unsealed.rfq.takerAmount).toBe(rfq.takerAmount);

    // Non-auditor (Taker) cannot decrypt the auditor-only bundle
    await expect(verifyAndUnsealAuditBundle(envelope, bundleHash, takerKem)).rejects.toThrow();

    // Flip 1 byte in ciphertextHex -> MUST fail AuditHashMismatchError BEFORE decryption
    const tamperedEnvelope = {
      ...envelope,
      ciphertextHex: flipHexByte(envelope.ciphertextHex, 3),
    };
    await expect(
      verifyAndUnsealAuditBundle(tamperedEnvelope, bundleHash, auditorKem),
    ).rejects.toThrow(AuditHashMismatchError);

    // Even if passed recomputed hash of tampered ciphertext, QoreSeal AEAD unseal MUST fail
    const recomputedTamperedHash = keccak256(hexToBytes(tamperedEnvelope.ciphertextHex));
    await expect(
      verifyAndUnsealAuditBundle(tamperedEnvelope, recomputedTamperedHash, auditorKem),
    ).rejects.toThrow();

    // Direct low-level QoreSeal open() on the flipped ciphertext also fails
    expect(() =>
      open({
        chainId: tamperedEnvelope.chainId,
        purpose: tamperedEnvelope.purpose,
        envelope: hexToBytes(tamperedEnvelope.ciphertextHex),
        keys: auditorKem,
        aad: new TextEncoder().encode(
          `qoredark:audit:v1:${tamperedEnvelope.roomId}:${tamperedEnvelope.roomEpoch}:${tamperedEnvelope.envelopeId.toLowerCase()}`,
        ),
      }),
    ).toThrow();
  });

  it('test_StaleRoomEpochDetectedBeforeUnseal', async () => {
    const takerKem = sealKeysFromSeed(deterministicSeed(40));
    const maker1Kem = sealKeysFromSeed(deterministicSeed(41));
    const outsiderKem = sealKeysFromSeed(deterministicSeed(42));
    const maker1Pq = pqKeyFromSeed(deterministicSeed(43));

    const rfq: RfqPayload = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      taker: takerAddr,
      takerToken: TOKENS.QOR.address,
      takerAmount: 10_000_000_000_000_000_000n,
      makerToken: TOKENS.fUSD.address,
      deadline: 1_700_000_300n,
      takerKemRecipient: recipientOf(takerKem),
    };

    const rfqEnvelope = await sealRfqEnvelope(rfq, [recipientOf(maker1Kem)]);

    // Using outsiderKem proves StaleRoomEpochError fires BEFORE QoreSeal NOT_A_RECIPIENT check!
    await expect(unsealRfqEnvelope(rfqEnvelope, outsiderKem, 3n)).rejects.toThrow(
      StaleRoomEpochError,
    );
    await expect(unsealRfqEnvelope(rfqEnvelope, maker1Kem, 3n)).rejects.toThrow(
      StaleRoomEpochError,
    );

    // Spoofing envelope.roomEpoch metadata to bypass pre-check fails QoreSeal AAD check
    const spoofedRfqEnvelope = { ...rfqEnvelope, roomEpoch: 3n };
    await expect(unsealRfqEnvelope(spoofedRfqEnvelope, maker1Kem, 3n)).rejects.toThrow();

    const quote: Quote = {
      rfqId,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 20_000_000_000n,
      takerToken: TOKENS.QOR.address,
      takerAmount: 10_000_000_000_000_000_000n,
      deadline: 1_700_000_300n,
      nonce: 55n,
      inventoryGroupId: 11n,
    };

    const quoteEnvelope = await signAndSealQuote(
      quote,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      maker1Pq.secretKey,
      maker1Pq.publicKey,
      recipientOf(takerKem),
    );

    // Outsider + wrong expected epoch proves StaleRoomEpochError fires BEFORE unseal
    await expect(
      unsealAndVerifyQuote(quoteEnvelope, outsiderKem, CHAIN_CONFIG.evmChainId, deskAddr, 3n),
    ).rejects.toThrow(StaleRoomEpochError);

    // Spoofed quoteEnvelope.roomEpoch fails QoreSeal AAD authentication
    const spoofedQuoteEnvelope = { ...quoteEnvelope, roomEpoch: 3n };
    await expect(
      unsealAndVerifyQuote(spoofedQuoteEnvelope, takerKem, CHAIN_CONFIG.evmChainId, deskAddr, 3n),
    ).rejects.toThrow();
  });

  it('test_NettedBatchHashMatchesSolidity', async () => {
    // 1. computeNetDeltas nets 3 offsetting fills (+10 fETH, -6 fETH, +2 fETH -> +6 fETH vs +19,400 fUSD)
    const nowSec = 1_700_000_000n;
    const f1: Quote = {
      rfqId: `0x${'01'.repeat(32)}`,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 32_000_000_000n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10_000_000_000_000_000_000n,
      deadline: nowSec + 180n,
      nonce: 1n,
      inventoryGroupId: 1n,
    };
    const f2: Quote = {
      rfqId: `0x${'02'.repeat(32)}`,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fETH.address,
      makerAmount: 6_000_000_000_000_000_000n,
      takerToken: TOKENS.fUSD.address,
      takerAmount: 19_100_000_000n,
      deadline: nowSec + 180n,
      nonce: 2n,
      inventoryGroupId: 2n,
    };
    const f3: Quote = {
      rfqId: `0x${'03'.repeat(32)}`,
      roomId: 1n,
      roomEpoch: 2n,
      maker: makerAAddr,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 6_500_000_000n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 2_000_000_000_000_000_000n,
      deadline: nowSec + 180n,
      nonce: 3n,
      inventoryGroupId: 3n,
    };

    const calc = computeNetDeltas([f1, f2, f3], takerAddr, makerAAddr);
    expect(calc.fillCount).toBe(3);
    expect(calc.grossLegCount).toBe(6);
    expect(calc.netDeltaCount).toBe(2);
    expect(calc.compressionRatio).toBe(3);
    expect(calc.deltas).toEqual([
      {
        token: getAddress(TOKENS.fETH.address),
        from: getAddress(takerAddr),
        to: getAddress(makerAAddr),
        amount: 6_000_000_000_000_000_000n,
      },
      {
        token: getAddress(TOKENS.fUSD.address),
        from: getAddress(makerAAddr),
        to: getAddress(takerAddr),
        amount: 19_400_000_000n,
      },
    ]);

    // Exact Chain 9800 NettedEpochBatch vector matching QoreDarkDesk.Layer2.t.sol
    const consumedQuotes: ConsumedQuoteRef[] = [
      { maker: makerAAddr, nonce: 1n, inventoryGroupId: 1n },
      { maker: makerAAddr, nonce: 2n, inventoryGroupId: 2n },
      { maker: makerAAddr, nonce: 3n, inventoryGroupId: 3n },
    ];
    const batch: NettedEpochBatch = {
      batchId: `0x${'aa'.repeat(32)}`,
      roomId: 1n,
      roomEpoch: 2n,
      partyA: takerAddr,
      partyB: makerAAddr,
      deadline: 1_700_000_300n,
      nonce: 42n,
      fillCount: 3,
      auditBundleHash: `0x${'bb'.repeat(32)}`,
      deltas: calc.deltas,
      consumedQuotes,
    };

    expect(NET_DELTA_TYPEHASH).toBe(
      keccak256(new TextEncoder().encode('NetDelta(address token,address from,address to,uint256 amount)')),
    );
    expect(CONSUMED_QUOTE_REF_TYPEHASH).toBe(
      keccak256(
        new TextEncoder().encode('ConsumedQuoteRef(address maker,uint64 nonce,uint64 inventoryGroupId)'),
      ),
    );
    expect(NETTED_BATCH_TYPEHASH).toBe(
      keccak256(
        new TextEncoder().encode(
          'NettedEpochBatch(uint256 chainId,address desk,bytes32 batchId,uint256 roomId,uint64 roomEpoch,address partyA,address partyB,bytes32 deltasHash,bytes32 consumedQuotesHash,uint32 fillCount,uint64 nonce,uint64 deadline,bytes32 auditBundleHash)',
        ),
      ),
    );

    const roundTrip = deserializeNettedBatch(serializeNettedBatch(batch));
    expect(roundTrip.consumedQuotes).toEqual(consumedQuotes);

    const batchHash = hashNettedBatch(CHAIN_CONFIG.evmChainId, deskAddr, batch);
    expect(batchHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(batchHash).toBe('0x389868b54e31a784aa0ede72896b0be8322bfe0d15c768b484c57ba3ba6370e7');

    // Dual ML-DSA-87 sign & verify
    const takerPq = pqKeyFromSeed(deterministicSeed(51));
    const makerPq = pqKeyFromSeed(deterministicSeed(52));
    const sigA = signNettedBatch(
      batch,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      takerPq.secretKey,
      takerPq.publicKey,
    );
    const sigB = signNettedBatch(
      batch,
      CHAIN_CONFIG.evmChainId,
      deskAddr,
      makerPq.secretKey,
      makerPq.publicKey,
    );
    expect(
      verifyNettedBatchSignature(
        batch,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        sigA.signatureHex,
        sigA.publicKeyHex,
      ),
    ).toBe(true);
    expect(
      verifyNettedBatchSignature(
        batch,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        sigB.signatureHex,
        sigB.publicKeyHex,
      ),
    ).toBe(true);
    expect(
      verifyNettedBatchSignature(
        { ...batch, nonce: 43n },
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        sigB.signatureHex,
        sigB.publicKeyHex,
      ),
    ).toBe(false);

    // Hybrid QoreSeal netting envelope round-trip + rival rejection
    const takerKem = sealKeysFromSeed(deterministicSeed(53));
    const makerKem = sealKeysFromSeed(deterministicSeed(54));
    const outsiderKem = sealKeysFromSeed(deterministicSeed(55));

    const proposalPayload: NettingProposalPayload = {
      version: 1,
      kind: 'netting-propose',
      batch,
      quotes: [
        {
          quote: f1,
          quoteHash: hashQuote(CHAIN_CONFIG.evmChainId, deskAddr, f1),
          makerSignatureHex: `0x${'11'.repeat(PQC_CONSTANTS.mlDsa87SignatureLength)}`,
          makerPublicKeyHex: toHex(makerPq.publicKey),
          selected: true,
        },
        {
          quote: f2,
          quoteHash: hashQuote(CHAIN_CONFIG.evmChainId, deskAddr, f2),
          makerSignatureHex: `0x${'22'.repeat(PQC_CONSTANTS.mlDsa87SignatureLength)}`,
          makerPublicKeyHex: toHex(makerPq.publicKey),
          selected: true,
        },
      ],
      takerKemRecipient: recipientOf(takerKem),
      createdAt: 1_700_000_010,
    };

    const propEnv = await sealNettingEnvelope(proposalPayload, [recipientOf(makerKem)]);
    const unsealedProp = await unsealNettingEnvelope(propEnv, makerKem, 2n);
    expect(unsealedProp.kind).toBe('netting-propose');
    if (unsealedProp.kind === 'netting-propose') {
      expect(unsealedProp.batch.batchId).toBe(batch.batchId);
      expect(unsealedProp.batch.deltas).toEqual(batch.deltas);
    }
    await expect(unsealNettingEnvelope(propEnv, outsiderKem, 2n)).rejects.toThrow();

    const cosignPayload: NettingCosignPayload = {
      version: 1,
      kind: 'netting-cosign',
      batchId: batch.batchId,
      roomId: batch.roomId,
      roomEpoch: batch.roomEpoch,
      batchHash,
      partyA: batch.partyA,
      partyB: batch.partyB,
      makerSignatureHex: sigB.signatureHex,
      makerPublicKeyHex: sigB.publicKeyHex,
      createdAt: 1_700_000_012,
    };
    const cosignEnv = await sealNettingEnvelope(cosignPayload, [recipientOf(takerKem)]);
    const unsealedCosign = await unsealNettingEnvelope(cosignEnv, takerKem, 2n);
    expect(unsealedCosign.kind).toBe('netting-cosign');

    // ABI includes settleNettedEpoch and nettedBatchHash
    const fnNames = new Set(
      QORE_DARK_DESK_ABI.filter((e) => e.type === 'function').map((e) => e.name),
    );
    expect(fnNames.has('settleNettedEpoch')).toBe(true);
    expect(fnNames.has('nettedBatchHash')).toBe(true);
  });
});
