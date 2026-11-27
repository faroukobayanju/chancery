import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { encodeFunctionResult, getAddress, toFunctionSelector, toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAIN_CONFIG,
  PQC_CONSTANTS,
  PROTOCOL_CONSTANTS,
  QORE_DARK_DESK_ABI,
  TOKENS,
  computeNetDeltas,
  hashQuote,
  signAndSealQuote,
  unsealAndVerifyQuote,
  type NettedEpochBatch,
  type NettingProposalPayload,
  type Quote,
  type RfqPayload,
} from '@qoredark/shared';
import { sealKeysFromSeed, recipientOf } from '@qorechain/qoreseal';
import {
  DarkMakerClient,
  InsufficientInventoryError,
  PricingEngine,
  buildCliClientOptions,
  deriveMakerKeysFromSeed,
  loadCliConfigFromEnv,
} from '../index';

function deterministicSeed(tag: number): Uint8Array {
  const seed = new Uint8Array(32);
  seed.fill(tag);
  return seed;
}

function makeRfq(overrides: Partial<RfqPayload> & { nowSec?: number } = {}): RfqPayload {
  const nowSec = overrides.nowSec ?? 1_750_000_000;
  const takerKem = sealKeysFromSeed(deterministicSeed(99));
  return {
    rfqId: (overrides.rfqId ?? `0x${'11'.repeat(32)}`) as Hex,
    roomId: overrides.roomId ?? 0n,
    roomEpoch: overrides.roomEpoch ?? 0n,
    taker: overrides.taker ?? ('0x2222222222222222222222222222222222222222' as Address),
    takerToken: overrides.takerToken ?? TOKENS.QOR.address,
    takerAmount: overrides.takerAmount ?? 25_000n * 10n ** 18n, // 25,000 QOR (~$50k)
    makerToken: overrides.makerToken ?? TOKENS.fUSD.address,
    deadline: overrides.deadline ?? BigInt(nowSec + 300),
    takerKemRecipient: overrides.takerKemRecipient ?? recipientOf(takerKem),
  };
}

describe('QoreDark Maker SDK — PricingEngine', () => {
  it('test_LocalFillRateEngineTightensSpreadForHighFillTakersAndWidensForSerialPingers', () => {
    let nowMs = 1_750_000_000_000;
    const engine = new PricingEngine({
      baseSpreadBps: 15,
      now: () => nowMs,
    });

    const neutralTaker = '0x1000000000000000000000000000000000000001' as Address;
    const highFillTaker = '0x2000000000000000000000000000000000000002' as Address;
    const pingerTaker = '0x3000000000000000000000000000000000000003' as Address;

    const inv = 1_000_000n * 10n ** 6n; // 1,000,000 fUSD

    // Neutral taker with zero local history gets base spread (15 bps)
    const neutralQuote = engine.computeQuote(
      makeRfq({ rfqId: `0x${'01'.repeat(32)}`, taker: neutralTaker }),
      undefined,
      inv,
    );
    expect(neutralQuote.effectiveSpreadBps).toBe(15);

    // High-fill taker (4/5 = 80% >= 70%) gets tightened spread (-4 bps -> 11 bps)
    engine.recordFillOutcome(highFillTaker, true);
    engine.recordFillOutcome(highFillTaker, true);
    engine.recordFillOutcome(highFillTaker, true);
    engine.recordFillOutcome(highFillTaker, false);
    engine.recordFillOutcome(highFillTaker, true);

    const highStats = engine.getTakerFillStats(highFillTaker);
    expect(highStats.quotesIssued).toBe(5);
    expect(highStats.fillsSettled).toBe(4);
    expect(highStats.fillRatio).toBeCloseTo(0.8);

    const highFillQuote = engine.computeQuote(
      makeRfq({ rfqId: `0x${'02'.repeat(32)}`, taker: highFillTaker }),
      undefined,
      inv,
    );
    expect(highFillQuote.effectiveSpreadBps).toBe(11);
    expect(highFillQuote.effectiveSpreadBps).toBeLessThan(neutralQuote.effectiveSpreadBps);
    expect(highFillQuote.makerAmount).toBeGreaterThan(neutralQuote.makerAmount);

    // Serial pinger with < 3 quotes (0/2) is NOT penalized prematurely
    engine.recordFillOutcome(pingerTaker, false);
    engine.recordFillOutcome(pingerTaker, false);
    const earlyPingerQuote = engine.computeQuote(
      makeRfq({ rfqId: `0x${'03'.repeat(32)}`, taker: pingerTaker }),
      undefined,
      inv,
    );
    expect(earlyPingerQuote.effectiveSpreadBps).toBe(15);

    // Once >= 3 quotes and < 30% fill rate (0/4 = 0%), anti-free-option surcharge applies (+15..+30 bps)
    engine.recordFillOutcome(pingerTaker, false);
    engine.recordFillOutcome(pingerTaker, false);
    const pingerQuote = engine.computeQuote(
      makeRfq({ rfqId: `0x${'04'.repeat(32)}`, taker: pingerTaker }),
      undefined,
      inv,
    );
    expect(pingerQuote.effectiveSpreadBps).toBeGreaterThanOrEqual(30);
    expect(pingerQuote.effectiveSpreadBps).toBeLessThanOrEqual(45);
    expect(pingerQuote.makerAmount).toBeLessThan(neutralQuote.makerAmount);

    // Explicit takerFillRatio argument works identically for stateless evaluation
    const explicitHigh = engine.computeQuote(
      makeRfq({ rfqId: `0x${'05'.repeat(32)}`, taker: neutralTaker }),
      0.85,
      inv,
    );
    const explicitLow = engine.computeQuote(
      makeRfq({ rfqId: `0x${'06'.repeat(32)}`, taker: neutralTaker }),
      0.1,
      inv,
    );
    expect(explicitHigh.effectiveSpreadBps).toBeLessThan(neutralQuote.effectiveSpreadBps);
    expect(explicitLow.effectiveSpreadBps).toBeGreaterThan(neutralQuote.effectiveSpreadBps);
    expect(explicitHigh.makerAmount).toBeGreaterThan(explicitLow.makerAmount);
  });

  it('test_SharedInventoryQuotesReuseSameInventoryGroupId', () => {
    let nowMs = 1_750_000_000_000;
    const engine = new PricingEngine({
      baseSpreadBps: 12,
      defaultTtlSeconds: 180,
      now: () => nowMs,
    });

    // Maker holds 60,000 fUSD in DarkVault
    const inventoryAvailable = 60_000n * 10n ** 6n;

    // Two concurrent RFQs each wanting ~49,940 fUSD (25,000 QOR * $2 - 12 bps)
    // Total demand = ~99,880 fUSD > 60,000 fUSD available -> MUST reuse same inventoryGroupId
    const q1 = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'a1'.repeat(32)}`,
        taker: '0x1111111111111111111111111111111111111111' as Address,
        takerAmount: 25_000n * 10n ** 18n,
      }),
      undefined,
      inventoryAvailable,
    );
    const q2 = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'a2'.repeat(32)}`,
        taker: '0x2222222222222222222222222222222222222222' as Address,
        takerAmount: 25_000n * 10n ** 18n,
      }),
      undefined,
      inventoryAvailable,
    );

    expect(q1.inventoryGroupId).toBeGreaterThan(0n);
    expect(q2.inventoryGroupId).toBe(q1.inventoryGroupId);
    expect(q1.ttlSeconds).toBeLessThanOrEqual(PROTOCOL_CONSTANTS.maxQuoteTtlSeconds);

    // Once that group is consumed on-chain, the next quote rotates to a new inventoryGroupId
    engine.markGroupConsumed(TOKENS.fUSD.address, q1.inventoryGroupId);
    const q3 = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'a3'.repeat(32)}`,
        taker: '0x3333333333333333333333333333333333333333' as Address,
        takerAmount: 5_000n * 10n ** 18n, // ~9,988 fUSD
      }),
      undefined,
      inventoryAvailable,
    );
    expect(q3.inventoryGroupId).not.toBe(q1.inventoryGroupId);
    expect(q3.inventoryGroupId).toBeGreaterThan(q1.inventoryGroupId);

    // Non-overlapping small quotes within remaining capacity get independent groupIds so both can fill
    const q4 = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'a4'.repeat(32)}`,
        taker: '0x4444444444444444444444444444444444444444' as Address,
        takerAmount: 5_000n * 10n ** 18n,
      }),
      undefined,
      inventoryAvailable,
    );
    expect(q4.inventoryGroupId).not.toBe(q3.inventoryGroupId);

    // Advancing past TTL prunes old reservations
    nowMs += 350_000;
    const qAfterExpiry = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'a5'.repeat(32)}`,
        nowSec: Math.floor(nowMs / 1000),
        takerAmount: 5_000n * 10n ** 18n,
      }),
      undefined,
      inventoryAvailable,
    );
    expect(qAfterExpiry.inventoryGroupId).toBeGreaterThan(q4.inventoryGroupId);

    // Single quote exceeding total inventory throws InsufficientInventoryError
    expect(() =>
      engine.computeQuote(
        makeRfq({
          rfqId: `0x${'a6'.repeat(32)}`,
          nowSec: Math.floor(nowMs / 1000),
          takerAmount: 40_000n * 10n ** 18n, // ~79,904 fUSD > 60,000 fUSD
        }),
        undefined,
        inventoryAvailable,
      ),
    ).toThrow(InsufficientInventoryError);
  });

  it('handles QOR (18), fUSD (6), fETH (18), and fBTC (8) decimals accurately', () => {
    const nowMs = 1_750_000_000_000;
    const engine = new PricingEngine({ baseSpreadBps: 10, now: () => nowMs });

    // 1 fBTC ($95,000, 8 decimals) -> fUSD (6 decimals) at 10 bps spread = 94,905.00 fUSD
    const btcToUsd = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'b1'.repeat(32)}`,
        takerToken: TOKENS.fBTC.address,
        takerAmount: 10n ** 8n,
        makerToken: TOKENS.fUSD.address,
      }),
      undefined,
      1_000_000n * 10n ** 6n,
    );
    expect(btcToUsd.makerAmount).toBe(94_905_000_000n);

    // 1 fETH ($3,200, 18 decimals) -> fBTC (8 decimals) at 10 bps spread
    const ethToBtc = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'b2'.repeat(32)}`,
        takerToken: TOKENS.fETH.address,
        takerAmount: 10n ** 18n,
        makerToken: TOKENS.fBTC.address,
      }),
      undefined,
      100n * 10n ** 8n,
    );
    // floor((3200 / 95000) * 1e8) * 9990 / 10000 = 3365052 satoshis
    expect(ethToBtc.makerAmount).toBe(3_365_052n);

    // 100 fUSD ($100, 6 decimals) -> QOR ($2, 18 decimals) at 10 bps spread = 49.95 QOR
    const usdToQor = engine.computeQuote(
      makeRfq({
        rfqId: `0x${'b3'.repeat(32)}`,
        takerToken: TOKENS.fUSD.address,
        takerAmount: 100n * 10n ** 6n,
        makerToken: TOKENS.QOR.address,
      }),
      undefined,
      1_000n * 10n ** 18n,
    );
    expect(usdToQor.makerAmount).toBe(49_950_000_000_000_000_000n);
  });

  it('constructs directory metadata, tracks local fills, simulates rogue withdraw, and parses CLI env', async () => {
    const id = deriveMakerKeysFromSeed('test:cli-maker-seed');
    const deskAddr = '0x0000000000000000000000000000000000009800' as Address;
    const client = new DarkMakerClient({
      relayUrl: 'http://127.0.0.1:8787',
      deskName: 'CLI Grant Desk',
      makerAddress: id.address,
      deskAddress: deskAddr,
      kemKeys: id.kemKeys,
      pqcKeys: id.pqcKeys,
      supportedRoomIds: [0n, 1n],
      inventory: {
        [TOKENS.fUSD.address]: 250_000n * 10n ** 6n,
      },
    });

    expect(client.relayWsUrl).toBe('ws://127.0.0.1:8787/ws');
    const dir = client.getDirectoryEntry();
    expect(dir.deskName).toBe('CLI Grant Desk');
    expect(dir.kemRecipient.mlkemPublicKeyHex.length).toBe(
      2 + PQC_CONSTANTS.mlKem1024PublicKeyLength * 2,
    );
    expect(dir.pqcPublicKeyHex.length).toBe(2 + PQC_CONSTANTS.mlDsa87PublicKeyLength * 2);

    const taker = '0x4444444444444444444444444444444444444444' as Address;
    client.recordFillOutcome(taker, true, { makerToken: TOKENS.fUSD.address, groupId: 1n });
    client.recordFillOutcome(taker, true);
    expect(client.pricing.getTakerFillStats(taker).fillRatio).toBe(1);

    const withdrawResult = await client.simulateRogueWithdraw(TOKENS.fUSD.address);
    expect(withdrawResult.mode).toBe('simulated');
    expect(withdrawResult.withdrawnAmount).toBe((250_000n * 10n ** 6n).toString());
    expect(client.getInventory(TOKENS.fUSD.address)).toBe(0n);

    client.restockInventory(TOKENS.fUSD.address, 100_000n * 10n ** 6n);
    expect(client.getInventory(TOKENS.fUSD.address)).toBe(100_000n * 10n ** 6n);

    const cliCfg = loadCliConfigFromEnv({
      RELAY_URL: 'wss://relay.qoredark.xyz/ws',
      MAKER_NAME: 'Validator OTC #1',
      MAKER_SEED: 'validator-seed-1',
      SPREAD_BPS: '14',
      ROOMS: '0, 1',
      ROOM1_EPOCH: '3',
    });
    expect(cliCfg.relayUrl).toBe('wss://relay.qoredark.xyz/ws');
    expect(cliCfg.spreadBps).toBe(14);
    expect(cliCfg.supportedRoomIds).toEqual([0n, 1n]);
    expect(cliCfg.room1Epoch).toBe(3n);
  });

  it('assigns globally unique inventoryGroupIds across different makerTokens and across restarts', () => {
    let nowMs = 1_750_000_000_000;
    const engine1 = new PricingEngine({ baseSpreadBps: 12, now: () => nowMs });

    const usdQuote = engine1.computeQuote(
      makeRfq({
        rfqId: `0x${'c1'.repeat(32)}`,
        takerToken: TOKENS.QOR.address,
        takerAmount: 1_000n * 10n ** 18n,
        makerToken: TOKENS.fUSD.address,
      }),
      undefined,
      100_000n * 10n ** 6n,
    );

    const qorQuote = engine1.computeQuote(
      makeRfq({
        rfqId: `0x${'c2'.repeat(32)}`,
        takerToken: TOKENS.fUSD.address,
        takerAmount: 1_000n * 10n ** 6n,
        makerToken: TOKENS.QOR.address,
      }),
      undefined,
      100_000n * 10n ** 18n,
    );

    // Cross-token groupIds MUST NOT collide (QoreDarkDesk.groupConsumed is global per maker across tokens)
    expect(qorQuote.inventoryGroupId).not.toBe(usdQuote.inventoryGroupId);
    expect(qorQuote.inventoryGroupId).toBeGreaterThan(usdQuote.inventoryGroupId);

    // Simulate process restart 10ms later -> groupId continues monotonically without resetting to 1n
    nowMs += 10;
    const engine2 = new PricingEngine({ baseSpreadBps: 12, now: () => nowMs });
    const restartedQuote = engine2.computeQuote(
      makeRfq({
        rfqId: `0x${'c3'.repeat(32)}`,
        nowSec: Math.floor(nowMs / 1000),
        takerToken: TOKENS.QOR.address,
        takerAmount: 1_000n * 10n ** 18n,
        makerToken: TOKENS.fUSD.address,
      }),
      undefined,
      100_000n * 10n ** 6n,
    );
    expect(restartedQuote.inventoryGroupId).toBeGreaterThan(qorQuote.inventoryGroupId);
  });

  it('derives CLI makerAddress from MAKER_PRIVATE_KEY, rejects mismatch, and wires Room #1 Auditor', () => {
    const privateKey = `0x${'42'.repeat(32)}` as Hex;
    const expectedAccount = privateKeyToAccount(privateKey);
    const auditorKeys = sealKeysFromSeed(deterministicSeed(77));
    const auditorRecip = recipientOf(auditorKeys);

    const cliOptions = buildCliClientOptions({
      MAKER_PRIVATE_KEY: privateKey,
      AUDITOR_MLKEM_PUBLIC_KEY_HEX: toHex(auditorRecip.mlkemPublicKey),
      AUDITOR_X25519_PUBLIC_KEY_HEX: auditorRecip.x25519PublicKey
        ? toHex(auditorRecip.x25519PublicKey)
        : undefined,
    });
    expect(cliOptions.makerAddress).toBe(expectedAccount.address);
    expect(cliOptions.evmPrivateKey).toBe(privateKey);
    expect(cliOptions.roomAuditors?.['1']?.mlkemPublicKey).toEqual(auditorRecip.mlkemPublicKey);

    expect(() =>
      loadCliConfigFromEnv({
        MAKER_PRIVATE_KEY: privateKey,
        MAKER_ADDRESS: '0x1111111111111111111111111111111111111111',
      }),
    ).toThrow(/does not match MAKER_PRIVATE_KEY/);
  });

  it('enforces quote deadline cap, inventoryGroupId & batch.nonce exclusion, room/epoch, Maker inventory, and on-chain nonce/group checks in cosignNettedBatchProposal', async () => {
    const id = deriveMakerKeysFromSeed('test:netting-hardening-maker');
    const takerKem = sealKeysFromSeed(deterministicSeed(88));
    const takerAddr = '0x2222222222222222222222222222222222222222' as Address;
    const deskAddr = '0x0000000000000000000000000000000000009800' as Address;
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const makeClient = (opts?: {
      supportedRoomIds?: bigint[];
      roomExpectedEpochs?: Record<string, bigint>;
      inventory?: Partial<Record<Address, bigint>>;
      deskAddress?: Address;
      rpcUrl?: string;
    }) =>
      new DarkMakerClient({
        relayUrl: 'http://127.0.0.1:8787',
        deskName: 'Hardened Netting Maker',
        makerAddress: id.address,
        deskAddress: opts?.deskAddress ?? deskAddr,
        chainId: CHAIN_CONFIG.evmChainId,
        kemKeys: id.kemKeys,
        pqcKeys: id.pqcKeys,
        supportedRoomIds: opts?.supportedRoomIds ?? [0n, 1n],
        roomExpectedEpochs: opts?.roomExpectedEpochs ?? { '1': 1n },
        inventory: opts?.inventory ?? {
          [TOKENS.fUSD.address]: 100_000n * 10n ** 6n,
          [TOKENS.fETH.address]: 50n * 10n ** 18n,
        },
        rpcUrl: opts?.rpcUrl,
      });

    const signQuoteRecord = async (q: Quote, overrideDesk = deskAddr) => {
      const env = await signAndSealQuote(
        q,
        CHAIN_CONFIG.evmChainId,
        overrideDesk,
        id.pqcKeys.secretKey,
        id.pqcKeys.publicKey,
        recipientOf(takerKem),
      );
      const verified = await unsealAndVerifyQuote(
        env,
        takerKem,
        CHAIN_CONFIG.evmChainId,
        overrideDesk,
        q.roomId === 0n ? undefined : q.roomEpoch,
      );
      return {
        quote: verified.quote,
        quoteHash: verified.quoteHash,
        makerSignatureHex: verified.makerSignatureHex,
        makerPublicKeyHex: verified.makerPublicKeyHex,
        selected: true,
      };
    };

    const buildProposal = async (
      q1: Quote,
      q2: Quote,
      batchOverrides: Partial<NettedEpochBatch> = {},
      overrideDesk = deskAddr,
    ): Promise<NettingProposalPayload> => {
      const r1 = await signQuoteRecord(q1, overrideDesk);
      const r2 = await signQuoteRecord(q2, overrideDesk);
      const calc = computeNetDeltas([r1.quote, r2.quote], takerAddr, id.address);
      const batch: NettedEpochBatch = {
        batchId: batchOverrides.batchId ?? (`0x${'a1'.repeat(32)}` as Hex),
        roomId: batchOverrides.roomId ?? q1.roomId,
        roomEpoch: batchOverrides.roomEpoch ?? q1.roomEpoch,
        partyA: takerAddr,
        partyB: getAddress(id.address),
        deadline: batchOverrides.deadline ?? nowSec + 120n,
        nonce: batchOverrides.nonce ?? 700n,
        fillCount: 2,
        auditBundleHash: `0x${'b2'.repeat(32)}` as Hex,
        deltas: batchOverrides.deltas ?? calc.deltas,
        consumedQuotes: batchOverrides.consumedQuotes ?? [
          {
            maker: r1.quote.maker,
            nonce: r1.quote.nonce,
            inventoryGroupId: r1.quote.inventoryGroupId,
          },
          {
            maker: r2.quote.maker,
            nonce: r2.quote.nonce,
            inventoryGroupId: r2.quote.inventoryGroupId,
          },
        ],
      };
      return {
        version: 1,
        kind: 'netting-propose',
        batch,
        quotes: [r1, r2],
        takerKemRecipient: recipientOf(takerKem),
        createdAt: Number(nowSec),
      };
    };

    const baseQ1: Quote = {
      rfqId: `0x${'11'.repeat(32)}`,
      roomId: 1n,
      roomEpoch: 1n,
      maker: id.address,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 32_000n * 10n ** 6n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      deadline: nowSec + 120n,
      nonce: 11n,
      inventoryGroupId: 501n,
    };
    const baseQ2: Quote = {
      rfqId: `0x${'22'.repeat(32)}`,
      roomId: 1n,
      roomEpoch: 1n,
      maker: id.address,
      taker: takerAddr,
      makerToken: TOKENS.fETH.address,
      makerAmount: 6n * 10n ** 18n,
      takerToken: TOKENS.fUSD.address,
      takerAmount: 19_000n * 10n ** 6n,
      deadline: nowSec + 120n,
      nonce: 12n,
      inventoryGroupId: 502n,
    };

    // 1. batch.deadline > q.deadline MUST reject (prevent extending 10s quote into 200s free option)
    const client1 = makeClient();
    const shortDeadlineProp = await buildProposal(
      { ...baseQ1, deadline: nowSec + 10n },
      baseQ2,
      { deadline: nowSec + 200n },
    );
    await expect(client1.cosignNettedBatchProposal(shortDeadlineProp)).rejects.toThrow(/deadline/i);

    // 2. Sibling quotes sharing non-zero inventoryGroupId inside one batch MUST reject
    const sharedGroupProp = await buildProposal(
      { ...baseQ1, inventoryGroupId: 777n },
      { ...baseQ2, inventoryGroupId: 777n },
    );
    await expect(client1.cosignNettedBatchProposal(sharedGroupProp)).rejects.toThrow(/inventoryGroupId/i);

    // 3. Unsupported roomId and stale roomEpoch MUST reject directly on cosignNettedBatchProposal
    const unsupportedRoomClient = makeClient({ supportedRoomIds: [0n] });
    const room1Prop = await buildProposal(baseQ1, baseQ2);
    await expect(unsupportedRoomClient.cosignNettedBatchProposal(room1Prop)).rejects.toThrow(
      /room/i,
    );

    const staleEpochClient = makeClient({ supportedRoomIds: [1n], roomExpectedEpochs: { '1': 2n } });
    await expect(staleEpochClient.cosignNettedBatchProposal(room1Prop)).rejects.toThrow(
      /epoch/i,
    );

    // 4. Insufficient Maker inventory for outgoing net delta (13,000 fUSD > 5,000 fUSD) MUST reject
    const lowInvClient = makeClient({
      inventory: {
        [TOKENS.fUSD.address]: 5_000n * 10n ** 6n,
        [TOKENS.fETH.address]: 50n * 10n ** 18n,
      },
    });
    await expect(lowInvClient.cosignNettedBatchProposal(room1Prop)).rejects.toThrow(/inventory/i);

    // 5. Valid co-sign succeeds, then reusing inventoryGroupId OR batch.nonce OR q.nonce in a second batch MUST reject
    const validRes = await client1.cosignNettedBatchProposal(room1Prop);
    expect(validRes.cosignPayload.batchId).toBe(room1Prop.batch.batchId);

    const reusedGroupProp = await buildProposal(
      { ...baseQ1, nonce: 21n, inventoryGroupId: 501n },
      { ...baseQ2, nonce: 22n, inventoryGroupId: 503n },
      { batchId: `0x${'a2'.repeat(32)}` as Hex, nonce: 701n },
    );
    await expect(client1.cosignNettedBatchProposal(reusedGroupProp)).rejects.toThrow(
      /inventoryGroupId/i,
    );

    const reusedBatchNonceProp = await buildProposal(
      { ...baseQ1, nonce: 23n, inventoryGroupId: 504n },
      { ...baseQ2, nonce: 24n, inventoryGroupId: 505n },
      { batchId: `0x${'a3'.repeat(32)}` as Hex, nonce: 700n },
    );
    await expect(client1.cosignNettedBatchProposal(reusedBatchNonceProp)).rejects.toThrow(
      /nonce/i,
    );

    // 6. On-chain usedNonces / groupConsumed check via RPC rejects already-consumed on-chain quote
    const deployedDesk = '0x1234567890123456789012345678901234567890' as Address;
    const usedNoncesAbi = QORE_DARK_DESK_ABI.find(
      (e) => e.type === 'function' && e.name === 'usedNonces',
    )!;
    const groupConsumedAbi = QORE_DARK_DESK_ABI.find(
      (e) => e.type === 'function' && e.name === 'groupConsumed',
    )!;
    const usedNoncesSelector = toFunctionSelector(usedNoncesAbi);
    const groupConsumedSelector = toFunctionSelector(groupConsumedAbi);

    let mockGroupConsumed = false;
    let mockUsedNonce = true;
    const rpcServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as
          | { id: number; method: string; params?: unknown[] }
          | Array<{ id: number; method: string; params?: unknown[] }>;
        const handleOne = (rpc: { id: number; method: string; params?: unknown[] }) => {
          if (rpc.method === 'eth_chainId') {
            return { jsonrpc: '2.0', id: rpc.id, result: '0x2648' };
          }
          if (rpc.method === 'eth_getCode') {
            return { jsonrpc: '2.0', id: rpc.id, result: '0x6080604052' };
          }
          if (rpc.method === 'eth_call') {
            const callObj = rpc.params?.[0] as { data?: Hex } | undefined;
            const selector = callObj?.data?.slice(0, 10).toLowerCase();
            if (selector === usedNoncesSelector.toLowerCase()) {
              return {
                jsonrpc: '2.0',
                id: rpc.id,
                result: encodeFunctionResult({
                  abi: QORE_DARK_DESK_ABI,
                  functionName: 'usedNonces',
                  result: mockUsedNonce,
                }),
              };
            }
            if (selector === groupConsumedSelector.toLowerCase()) {
              return {
                jsonrpc: '2.0',
                id: rpc.id,
                result: encodeFunctionResult({
                  abi: QORE_DARK_DESK_ABI,
                  functionName: 'groupConsumed',
                  result: mockGroupConsumed,
                }),
              };
            }
          }
          return { jsonrpc: '2.0', id: rpc.id, result: '0x' };
        };
        const out = Array.isArray(parsed) ? parsed.map(handleOne) : handleOne(parsed);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out));
      });
    });

    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    const port = (rpcServer.address() as { port: number }).port;
    const rpcUrl = `http://127.0.0.1:${port}`;

    try {
      const rpcClient = makeClient({ deskAddress: deployedDesk, rpcUrl });
      const rpcProp = await buildProposal(
        { ...baseQ1, nonce: 31n, inventoryGroupId: 601n },
        { ...baseQ2, nonce: 32n, inventoryGroupId: 602n },
        { batchId: `0x${'a4'.repeat(32)}` as Hex, nonce: 702n },
        deployedDesk,
      );

      // usedNonces == true MUST reject
      await expect(rpcClient.cosignNettedBatchProposal(rpcProp)).rejects.toThrow(/on-chain/i);

      // usedNonces == false, groupConsumed == true MUST reject
      mockUsedNonce = false;
      mockGroupConsumed = true;
      await expect(rpcClient.cosignNettedBatchProposal(rpcProp)).rejects.toThrow(/on-chain/i);

      // Both false -> co-signs cleanly
      mockGroupConsumed = false;
      const rpcRes = await rpcClient.cosignNettedBatchProposal(rpcProp);
      expect(rpcRes.cosignPayload.batchId).toBe(rpcProp.batch.batchId);
      // Confirm hashQuote still matches expectations
      expect(hashQuote(CHAIN_CONFIG.evmChainId, deployedDesk, rpcProp.quotes[0].quote)).toBe(
        rpcProp.quotes[0].quoteHash,
      );
    } finally {
      await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    }
  });

  it('serializes concurrent cosignNettedBatchProposal calls across async RPC latency to prevent TOCTOU double-cosigning', async () => {
    const id = deriveMakerKeysFromSeed('test:netting-toctou-maker');
    const takerKem = sealKeysFromSeed(deterministicSeed(89));
    const takerAddr = '0x2222222222222222222222222222222222222222' as Address;
    const deployedDesk = '0x1234567890123456789012345678901234567890' as Address;
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const usedNoncesAbi = QORE_DARK_DESK_ABI.find(
      (e) => e.type === 'function' && e.name === 'usedNonces',
    )!;
    const groupConsumedAbi = QORE_DARK_DESK_ABI.find(
      (e) => e.type === 'function' && e.name === 'groupConsumed',
    )!;
    const usedNoncesSelector = toFunctionSelector(usedNoncesAbi).toLowerCase();
    const groupConsumedSelector = toFunctionSelector(groupConsumedAbi).toLowerCase();

    const rpcServer = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as
          | { id: number; method: string; params?: unknown[] }
          | Array<{ id: number; method: string; params?: unknown[] }>;
        const handleOne = (rpc: { id: number; method: string; params?: unknown[] }) => {
          if (rpc.method === 'eth_chainId') {
            return { jsonrpc: '2.0', id: rpc.id, result: '0x2648' };
          }
          if (rpc.method === 'eth_getCode') {
            return { jsonrpc: '2.0', id: rpc.id, result: '0x6080604052' };
          }
          if (rpc.method === 'eth_call') {
            const callObj = rpc.params?.[0] as { data?: Hex } | undefined;
            const selector = callObj?.data?.slice(0, 10).toLowerCase();
            if (selector === usedNoncesSelector) {
              return {
                jsonrpc: '2.0',
                id: rpc.id,
                result: encodeFunctionResult({
                  abi: QORE_DARK_DESK_ABI,
                  functionName: 'usedNonces',
                  result: false,
                }),
              };
            }
            if (selector === groupConsumedSelector) {
              return {
                jsonrpc: '2.0',
                id: rpc.id,
                result: encodeFunctionResult({
                  abi: QORE_DARK_DESK_ABI,
                  functionName: 'groupConsumed',
                  result: false,
                }),
              };
            }
          }
          return { jsonrpc: '2.0', id: rpc.id, result: '0x' };
        };

        // Deliberate async RPC delay so concurrent calls overlap without cosignLock
        setTimeout(() => {
          const out = Array.isArray(parsed) ? parsed.map(handleOne) : handleOne(parsed);
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(out));
        }, 40);
      });
    });

    await new Promise<void>((resolve) => rpcServer.listen(0, '127.0.0.1', resolve));
    const port = (rpcServer.address() as { port: number }).port;
    const rpcUrl = `http://127.0.0.1:${port}`;

    try {
      const client = new DarkMakerClient({
        relayUrl: 'http://127.0.0.1:8787',
        deskName: 'Concurrent RPC Maker',
        makerAddress: id.address,
        deskAddress: deployedDesk,
        chainId: CHAIN_CONFIG.evmChainId,
        kemKeys: id.kemKeys,
        pqcKeys: id.pqcKeys,
        supportedRoomIds: [0n, 1n],
        roomExpectedEpochs: { '1': 1n },
        inventory: {
          [TOKENS.fUSD.address]: 200_000n * 10n ** 6n,
          [TOKENS.fETH.address]: 100n * 10n ** 18n,
        },
        rpcUrl,
      });

      const makeSignedRecord = async (q: Quote) => {
        const env = await signAndSealQuote(
          q,
          CHAIN_CONFIG.evmChainId,
          deployedDesk,
          id.pqcKeys.secretKey,
          id.pqcKeys.publicKey,
          recipientOf(takerKem),
        );
        const verified = await unsealAndVerifyQuote(
          env,
          takerKem,
          CHAIN_CONFIG.evmChainId,
          deployedDesk,
          q.roomId === 0n ? undefined : q.roomEpoch,
        );
        return {
          quote: verified.quote,
          quoteHash: verified.quoteHash,
          makerSignatureHex: verified.makerSignatureHex,
          makerPublicKeyHex: verified.makerPublicKeyHex,
          selected: true,
        };
      };

      const buildProp = async (
        q1: Quote,
        q2: Quote,
        batchId: Hex,
        batchNonce: bigint,
        deadline = nowSec + 120n,
      ): Promise<NettingProposalPayload> => {
        const r1 = await makeSignedRecord(q1);
        const r2 = await makeSignedRecord(q2);
        const calc = computeNetDeltas([r1.quote, r2.quote], takerAddr, id.address);
        return {
          version: 1,
          kind: 'netting-propose',
          batch: {
            batchId,
            roomId: 1n,
            roomEpoch: 1n,
            partyA: takerAddr,
            partyB: getAddress(id.address),
            deadline,
            nonce: batchNonce,
            fillCount: 2,
            auditBundleHash: `0x${'c2'.repeat(32)}` as Hex,
            deltas: calc.deltas,
            consumedQuotes: [
              {
                maker: r1.quote.maker,
                nonce: r1.quote.nonce,
                inventoryGroupId: r1.quote.inventoryGroupId,
              },
              {
                maker: r2.quote.maker,
                nonce: r2.quote.nonce,
                inventoryGroupId: r2.quote.inventoryGroupId,
              },
            ],
          },
          quotes: [r1, r2],
          takerKemRecipient: recipientOf(takerKem),
          createdAt: Number(nowSec),
        };
      };

      const sharedQuote: Quote = {
        rfqId: `0x${'31'.repeat(32)}`,
        roomId: 1n,
        roomEpoch: 1n,
        maker: id.address,
        taker: takerAddr,
        makerToken: TOKENS.fUSD.address,
        makerAmount: 32_000n * 10n ** 6n,
        takerToken: TOKENS.fETH.address,
        takerAmount: 10n * 10n ** 18n,
        deadline: nowSec + 120n,
        nonce: 901n,
        inventoryGroupId: 9001n,
      };
      // Second proposal uses a fresh second leg & distinct batchId/batch.nonce, but shares the same quote nonce/group
      const siblingQuote1: Quote = {
        rfqId: `0x${'32'.repeat(32)}`,
        roomId: 1n,
        roomEpoch: 1n,
        maker: id.address,
        taker: takerAddr,
        makerToken: TOKENS.fETH.address,
        makerAmount: 6n * 10n ** 18n,
        takerToken: TOKENS.fUSD.address,
        takerAmount: 19_000n * 10n ** 6n,
        deadline: nowSec + 120n,
        nonce: 902n,
        inventoryGroupId: 9002n,
      };
      const sharedQuoteReusedNonceGroup: Quote = {
        ...sharedQuote,
        rfqId: `0x${'33'.repeat(32)}`,
        makerAmount: 31_500n * 10n ** 6n,
      };
      const siblingQuote2: Quote = {
        ...siblingQuote1,
        rfqId: `0x${'34'.repeat(32)}`,
        nonce: 903n,
        inventoryGroupId: 9003n,
      };

      const batch1 = await buildProp(sharedQuote, siblingQuote1, `0x${'d1'.repeat(32)}` as Hex, 1001n);
      const batch2 = await buildProp(
        sharedQuoteReusedNonceGroup,
        siblingQuote2,
        `0x${'d2'.repeat(32)}` as Hex,
        1002n,
      );

      const results = await Promise.allSettled([
        client.cosignNettedBatchProposal(batch1),
        client.cosignNettedBatchProposal(batch2),
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      // Lock must also be cleanly released after rejection so an unrelated batch still co-signs
      const independent1: Quote = { ...sharedQuote, rfqId: `0x${'35'.repeat(32)}`, nonce: 904n, inventoryGroupId: 9004n };
      const independent2: Quote = { ...siblingQuote1, rfqId: `0x${'36'.repeat(32)}`, nonce: 905n, inventoryGroupId: 9005n };
      const batch3 = await buildProp(independent1, independent2, `0x${'d3'.repeat(32)}` as Hex, 1003n);
      const res3 = await client.cosignNettedBatchProposal(batch3);
      expect(res3.cosignPayload.batchId).toBe(batch3.batch.batchId);
    } finally {
      await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    }
  });

  it('rejects netted batch proposal when consumedQuotes omits, reorders, or alters constituent quote nonce/inventoryGroupId', async () => {
    const id = deriveMakerKeysFromSeed('test:netting-consumed-refs-maker');
    const takerKem = sealKeysFromSeed(deterministicSeed(91));
    const takerAddr = '0x2222222222222222222222222222222222222222' as Address;
    const deskAddr = '0x0000000000000000000000000000000000009800' as Address;
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    const client = new DarkMakerClient({
      relayUrl: 'http://127.0.0.1:8787',
      deskName: 'Strict ConsumedRefs Maker',
      makerAddress: id.address,
      deskAddress: deskAddr,
      chainId: CHAIN_CONFIG.evmChainId,
      kemKeys: id.kemKeys,
      pqcKeys: id.pqcKeys,
      supportedRoomIds: [0n],
      inventory: {
        [TOKENS.fUSD.address]: 200_000n * 10n ** 6n,
        [TOKENS.fETH.address]: 50n * 10n ** 18n,
      },
    });

    const q1: Quote = {
      rfqId: `0x${'41'.repeat(32)}`,
      roomId: 0n,
      roomEpoch: 0n,
      maker: id.address,
      taker: takerAddr,
      makerToken: TOKENS.fUSD.address,
      makerAmount: 32_000n * 10n ** 6n,
      takerToken: TOKENS.fETH.address,
      takerAmount: 10n * 10n ** 18n,
      deadline: nowSec + 120n,
      nonce: 101n,
      inventoryGroupId: 801n,
    };
    const q2: Quote = {
      rfqId: `0x${'42'.repeat(32)}`,
      roomId: 0n,
      roomEpoch: 0n,
      maker: id.address,
      taker: takerAddr,
      makerToken: TOKENS.fETH.address,
      makerAmount: 6n * 10n ** 18n,
      takerToken: TOKENS.fUSD.address,
      takerAmount: 19_000n * 10n ** 6n,
      deadline: nowSec + 120n,
      nonce: 102n,
      inventoryGroupId: 802n,
    };

    const signRec = async (q: Quote) => {
      const env = await signAndSealQuote(
        q,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        id.pqcKeys.secretKey,
        id.pqcKeys.publicKey,
        recipientOf(takerKem),
      );
      const verified = await unsealAndVerifyQuote(
        env,
        takerKem,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
      );
      return {
        quote: verified.quote,
        quoteHash: verified.quoteHash,
        makerSignatureHex: verified.makerSignatureHex,
        makerPublicKeyHex: verified.makerPublicKeyHex,
        selected: true,
      };
    };

    const r1 = await signRec(q1);
    const r2 = await signRec(q2);
    const calc = computeNetDeltas([r1.quote, r2.quote], takerAddr, id.address);

    const validBatch: NettedEpochBatch = {
      batchId: `0x${'e1'.repeat(32)}` as Hex,
      roomId: 0n,
      roomEpoch: 0n,
      partyA: takerAddr,
      partyB: getAddress(id.address),
      deadline: nowSec + 120n,
      nonce: 1100n,
      fillCount: 2,
      auditBundleHash: `0x${'f1'.repeat(32)}` as Hex,
      deltas: calc.deltas,
      consumedQuotes: [
        { maker: r1.quote.maker, nonce: r1.quote.nonce, inventoryGroupId: r1.quote.inventoryGroupId },
        { maker: r2.quote.maker, nonce: r2.quote.nonce, inventoryGroupId: r2.quote.inventoryGroupId },
      ],
    };

    const makeProposal = (batch: NettedEpochBatch): NettingProposalPayload => ({
      version: 1,
      kind: 'netting-propose',
      batch,
      quotes: [r1, r2],
      takerKemRecipient: recipientOf(takerKem),
      createdAt: Number(nowSec),
    });

    // 1. Omitted ref (length 1 != 2)
    await expect(
      client.cosignNettedBatchProposal(
        makeProposal({ ...validBatch, consumedQuotes: [validBatch.consumedQuotes[0]] }),
      ),
    ).rejects.toThrow(/consumedQuotes/i);

    // 2. Altered nonce
    await expect(
      client.cosignNettedBatchProposal(
        makeProposal({
          ...validBatch,
          consumedQuotes: [
            { ...validBatch.consumedQuotes[0], nonce: 999999n },
            validBatch.consumedQuotes[1],
          ],
        }),
      ),
    ).rejects.toThrow(/consumedQuotes/i);

    // 3. Altered inventoryGroupId
    await expect(
      client.cosignNettedBatchProposal(
        makeProposal({
          ...validBatch,
          consumedQuotes: [
            validBatch.consumedQuotes[0],
            { ...validBatch.consumedQuotes[1], inventoryGroupId: 0n },
          ],
        }),
      ),
    ).rejects.toThrow(/consumedQuotes/i);

    // 4. Reordered refs
    await expect(
      client.cosignNettedBatchProposal(
        makeProposal({
          ...validBatch,
          consumedQuotes: [validBatch.consumedQuotes[1], validBatch.consumedQuotes[0]],
        }),
      ),
    ).rejects.toThrow(/consumedQuotes/i);

    // 5. Valid exact match co-signs cleanly
    const ok = await client.cosignNettedBatchProposal(makeProposal(validBatch));
    expect(ok.cosignPayload.batchId).toBe(validBatch.batchId);
  });
});
