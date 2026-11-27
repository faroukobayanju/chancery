import { describe, it, expect } from 'vitest';
import { toHex, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  PQC_CONSTANTS,
  PROTOCOL_CONSTANTS,
  TOKENS,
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
});
