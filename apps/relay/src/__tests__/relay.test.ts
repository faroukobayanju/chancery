import { describe, it, expect } from 'vitest';
import WebSocket from 'ws';
import { getAddress, hexToBytes, keccak256, toHex, type Address, type Hex } from 'viem';
import { recipientOf, sealKeysFromSeed } from '@qorechain/qoreseal';
import { pqKeyFromSeed } from '@qorechain/qoresign';
import {
  CHAIN_CONFIG,
  TOKENS,
  buildAndSealAuditBundle,
  computeKemKeyHash,
  computeNetDeltas,
  computePqcKeyHash,
  deserializeEnvelope,
  deserializeQuoteEnvelope,
  hashNettedBatch,
  sealNettingEnvelope,
  sealRfqEnvelope,
  serializeEnvelope,
  signAndSealQuote,
  signNettedBatch,
  unsealAndVerifyQuote,
  unsealNettingEnvelope,
  verifyAndUnsealAuditBundle,
  verifyNettedBatchSignature,
  type AuditBundlePayload,
  type MakerDirectoryEntry,
  type NettedEpochBatch,
  type NettingProposalPayload,
  type Quote,
  type RelayWsMessage,
  type RfqPayload,
  type SerializedSealedEnvelope,
} from '@qoredark/shared';
import { DarkMakerClient, deriveMakerKeysFromSeed } from '@qoredark/maker-sdk';
import { createRelayServer } from '../server';
import {
  createDemoBotRouter,
  createDemoBotRunner,
  DEFAULT_AUDITOR_SEED_LABEL,
  DEMO_DESK_SEEDS,
} from '../bots';

function deterministicSeed(tag: number): Uint8Array {
  const seed = new Uint8Array(32);
  seed.fill(tag);
  seed[31] = (tag * 29) & 0xff;
  return seed;
}

function openWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    ws.once('close', () => resolve());
    ws.close();
  });
}

function waitForMessage<T extends RelayWsMessage = RelayWsMessage>(
  ws: WebSocket,
  predicate: (msg: RelayWsMessage) => msg is T,
  timeoutMs = 5_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for WS message`));
    }, timeoutMs);
    timer.unref?.();

    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as RelayWsMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(parsed);
      }
    };
    ws.on('message', onMessage);
  });
}

describe('QoreDark Blind Relay + Autonomous Maker Desks', () => {
  const deskAddr: Address = '0x0000000000000000000000000000000000009800';
  const takerAddr: Address = '0x2222222222222222222222222222222222222222';
  const rfqId: Hex = `0x${'55'.repeat(32)}`;

  it('test_BlindRelayRoutesCiphertextWithoutReadingOrModifyingPayload', async () => {
    const relay = await createRelayServer({ port: 0 });
    const takerKem = sealKeysFromSeed(deterministicSeed(10));
    const maker1Kem = sealKeysFromSeed(deterministicSeed(11));
    const maker2Kem = sealKeysFromSeed(deterministicSeed(12));
    const maker1Pq = pqKeyFromSeed(deterministicSeed(13));
    const maker2Pq = pqKeyFromSeed(deterministicSeed(14));

    const maker1Addr: Address = '0x1111111111111111111111111111111111111111';
    const maker2Addr: Address = '0x3333333333333333333333333333333333333333';

    const maker1Ws = await openWs(relay.wsUrl);
    const maker2Ws = await openWs(relay.wsUrl);
    const takerWs = await openWs(relay.wsUrl);
    const wiretapWs = await openWs(relay.wsUrl);

    try {
      // Health check + CORS
      const healthRes = await fetch(`${relay.httpUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBe('*');
      expect(await healthRes.json()).toEqual({
        ok: true,
        makers: 0,
        activeRfqs: 0,
        storedAudits: 0,
      });

      const maker1Entry: MakerDirectoryEntry = {
        makerAddress: maker1Addr,
        deskName: 'Maker One',
        kemRecipient: { mlkemPublicKeyHex: toHex(maker1Kem.mlkemPublicKey) },
        kemKeyHash: computeKemKeyHash(recipientOf(maker1Kem)),
        pqcPublicKeyHex: toHex(maker1Pq.publicKey),
        pqcKeyHash: computePqcKeyHash(maker1Pq.publicKey),
        supportedRoomIds: ['0', '1'],
        supportedTokens: [TOKENS.QOR.address, TOKENS.fUSD.address],
        updatedAt: Math.floor(Date.now() / 1000),
      };
      const maker2Entry: MakerDirectoryEntry = {
        makerAddress: maker2Addr,
        deskName: 'Maker Two',
        kemRecipient: { mlkemPublicKeyHex: toHex(maker2Kem.mlkemPublicKey) },
        kemKeyHash: computeKemKeyHash(recipientOf(maker2Kem)),
        pqcPublicKeyHex: toHex(maker2Pq.publicKey),
        pqcKeyHash: computePqcKeyHash(maker2Pq.publicKey),
        supportedRoomIds: ['0', '1'],
        supportedTokens: [TOKENS.QOR.address, TOKENS.fUSD.address],
        updatedAt: Math.floor(Date.now() / 1000),
      };

      const dirPromise1 = waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'maker:directory' }> =>
          m.type === 'maker:directory' && m.makers.length === 2,
      );

      maker1Ws.send(JSON.stringify({ type: 'maker:register', maker: maker1Entry }));
      maker2Ws.send(JSON.stringify({ type: 'maker:register', maker: maker2Entry }));
      wiretapWs.send(JSON.stringify({ type: 'wiretap:subscribe' }));
      await dirPromise1;

      const makersRes = await fetch(`${relay.httpUrl}/api/makers`);
      expect(makersRes.status).toBe(200);
      const makersBody = (await makersRes.json()) as { makers: MakerDirectoryEntry[] };
      expect(makersBody.makers).toHaveLength(2);

      // Seal RFQ strictly to Maker 1 (NOT Maker 2)
      const nowSec = Math.floor(Date.now() / 1000);
      const rfq: RfqPayload = {
        rfqId,
        roomId: 0n,
        roomEpoch: 0n,
        taker: takerAddr,
        takerToken: TOKENS.QOR.address,
        takerAmount: 10n * 10n ** 18n,
        makerToken: TOKENS.fUSD.address,
        deadline: BigInt(nowSec + 180),
        takerKemRecipient: recipientOf(takerKem),
        createdAt: nowSec,
      };
      const rfqEnv = serializeEnvelope(await sealRfqEnvelope(rfq, [recipientOf(maker1Kem)]));

      let maker2ReceivedRfq = false;
      maker2Ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as RelayWsMessage;
        if (msg.type === 'rfq:broadcast') maker2ReceivedRfq = true;
      });

      const maker1RfqPromise = waitForMessage(
        maker1Ws,
        (m): m is Extract<RelayWsMessage, { type: 'rfq:broadcast' }> => m.type === 'rfq:broadcast',
      );
      const wiretapRfqPromise = waitForMessage(
        wiretapWs,
        (m): m is Extract<RelayWsMessage, { type: 'wiretap:event' }> =>
          m.type === 'wiretap:event' && m.channel === 'rfq',
      );

      takerWs.send(JSON.stringify({ type: 'rfq:broadcast', envelope: rfqEnv }));

      const [deliveredRfq, wiretapRfq] = await Promise.all([maker1RfqPromise, wiretapRfqPromise]);
      expect(deliveredRfq.envelope).toEqual(rfqEnv);
      expect(deliveredRfq.envelope.ciphertextHex).toBe(rfqEnv.ciphertextHex);
      expect(wiretapRfq.envelope).toEqual(rfqEnv);

      // Confirm uninvited Maker 2 did NOT receive rfq:broadcast
      await new Promise((r) => setTimeout(r, 50));
      expect(maker2ReceivedRfq).toBe(false);

      // Maker 1 signs & seals blind quote back to Taker
      const quote: Quote = {
        rfqId,
        roomId: 0n,
        roomEpoch: 0n,
        maker: maker1Addr,
        taker: takerAddr,
        makerToken: TOKENS.fUSD.address,
        makerAmount: 19_970_000n,
        takerToken: TOKENS.QOR.address,
        takerAmount: 10n * 10n ** 18n,
        deadline: BigInt(nowSec + 180),
        nonce: 1n,
        inventoryGroupId: 1n,
      };
      const quoteEnv = serializeEnvelope(
        await signAndSealQuote(
          quote,
          CHAIN_CONFIG.evmChainId,
          deskAddr,
          maker1Pq.secretKey,
          maker1Pq.publicKey,
          recipientOf(takerKem),
        ),
      );

      const takerQuotePromise = waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'quote:deliver' }> => m.type === 'quote:deliver',
      );
      const wiretapQuotePromise = waitForMessage(
        wiretapWs,
        (m): m is Extract<RelayWsMessage, { type: 'wiretap:event' }> =>
          m.type === 'wiretap:event' && m.channel === 'quote',
      );

      maker1Ws.send(JSON.stringify({ type: 'quote:deliver', envelope: quoteEnv }));
      const [deliveredQuote, wiretapQuote] = await Promise.all([
        takerQuotePromise,
        wiretapQuotePromise,
      ]);
      expect(deliveredQuote.envelope).toEqual(quoteEnv);
      expect(deliveredQuote.envelope.ciphertextHex).toBe(quoteEnv.ciphertextHex);
      expect(wiretapQuote.envelope).toEqual(quoteEnv);

      // GET /api/wiretap ring buffer has both ciphertext events
      const wiretapRes = await fetch(`${relay.httpUrl}/api/wiretap`);
      expect(wiretapRes.status).toBe(200);
      const wiretapJson = (await wiretapRes.json()) as {
        events: Extract<RelayWsMessage, { type: 'wiretap:event' }>[];
      };
      expect(wiretapJson.events).toHaveLength(2);
      expect(wiretapJson.events[0].envelope.ciphertextHex).toBe(rfqEnv.ciphertextHex);
      expect(wiretapJson.events[1].envelope.ciphertextHex).toBe(quoteEnv.ciphertextHex);
    } finally {
      await Promise.all([
        closeWs(maker1Ws),
        closeWs(maker2Ws),
        closeWs(takerWs),
        closeWs(wiretapWs),
      ]);
      await relay.close();
    }
  });

  it('test_RelayRejectsExpiredMessagesAndServesAuditBundleByTradeId', async () => {
    const relay = await createRelayServer({ port: 0 });
    const takerKem = sealKeysFromSeed(deterministicSeed(20));
    const makerKem = sealKeysFromSeed(deterministicSeed(21));
    const auditorKem = sealKeysFromSeed(deterministicSeed(22));
    const makerPq = pqKeyFromSeed(deterministicSeed(23));

    const takerWs = await openWs(relay.wsUrl);
    const makerWs = await openWs(relay.wsUrl);

    try {
      const makerEntry: MakerDirectoryEntry = {
        makerAddress: '0x1111111111111111111111111111111111111111' as Address,
        deskName: 'Expiry Check Maker',
        kemRecipient: { mlkemPublicKeyHex: toHex(makerKem.mlkemPublicKey) },
        kemKeyHash: computeKemKeyHash(recipientOf(makerKem)),
        pqcPublicKeyHex: toHex(makerPq.publicKey),
        pqcKeyHash: computePqcKeyHash(makerPq.publicKey),
        supportedRoomIds: ['0'],
        supportedTokens: [TOKENS.QOR.address, TOKENS.fUSD.address],
        updatedAt: Math.floor(Date.now() / 1000),
      };
      makerWs.send(JSON.stringify({ type: 'maker:register', maker: makerEntry }));
      await waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'maker:directory' }> =>
          m.type === 'maker:directory' && m.makers.length === 1,
      );

      // 1. Expired RFQ via explicit expiresAt in the past
      const oldSec = Math.floor(Date.now() / 1000) - 400;
      const rfq: RfqPayload = {
        rfqId,
        roomId: 0n,
        roomEpoch: 0n,
        taker: takerAddr,
        takerToken: TOKENS.QOR.address,
        takerAmount: 10n * 10n ** 18n,
        makerToken: TOKENS.fUSD.address,
        deadline: BigInt(oldSec + 120),
        takerKemRecipient: recipientOf(takerKem),
        createdAt: oldSec,
      };
      const expiredRfqEnv = serializeEnvelope(
        await sealRfqEnvelope(rfq, [recipientOf(makerKem)]),
      );

      const errPromise1 = waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      takerWs.send(
        JSON.stringify({
          type: 'rfq:broadcast',
          envelope: expiredRfqEnv,
          expiresAt: Date.now() - 5_000,
        }),
      );
      const err1 = await errPromise1;
      expect(err1.code).toBe('EXPIRED_MESSAGE');

      // 2. Expired quote via past expiresAt
      const nowSec = Math.floor(Date.now() / 1000);
      const quote: Quote = {
        rfqId,
        roomId: 0n,
        roomEpoch: 0n,
        maker: makerEntry.makerAddress,
        taker: takerAddr,
        makerToken: TOKENS.fUSD.address,
        makerAmount: 20_000_000n,
        takerToken: TOKENS.QOR.address,
        takerAmount: 10n * 10n ** 18n,
        deadline: BigInt(nowSec + 60),
        nonce: 7n,
        inventoryGroupId: 1n,
      };
      const quoteEnv = serializeEnvelope(
        await signAndSealQuote(
          quote,
          CHAIN_CONFIG.evmChainId,
          deskAddr,
          makerPq.secretKey,
          makerPq.publicKey,
          recipientOf(takerKem),
        ),
      );
      const errPromise2 = waitForMessage(
        makerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      makerWs.send(
        JSON.stringify({
          type: 'quote:deliver',
          envelope: quoteEnv,
          expiresAt: Date.now() - 1_000,
        }),
      );
      const err2 = await errPromise2;
      expect(err2.code).toBe('EXPIRED_MESSAGE');

      // 3. Audit bundle store & fetch by tradeId (HTTP POST / GET)
      const verifiedQuote = await unsealAndVerifyQuote(
        deserializeQuoteEnvelope(quoteEnv),
        takerKem,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
      );
      const tradeId = keccak256(hexToBytes(`0x${'ab'.repeat(32)}`));
      const auditBundle: AuditBundlePayload = {
        version: 1,
        rfq: { ...rfq, deadline: BigInt(nowSec + 120), createdAt: nowSec },
        allQuotes: [
          {
            quote: verifiedQuote.quote,
            quoteHash: verifiedQuote.quoteHash,
            makerSignatureHex: verifiedQuote.makerSignatureHex,
            makerPublicKeyHex: verifiedQuote.makerPublicKeyHex,
            selected: true,
          },
        ],
        winningQuoteHash: verifiedQuote.quoteHash,
        settlementMode: 'instant',
        tradeId,
        createdAt: nowSec,
      };
      const { envelope: auditEnv, bundleHash } = await buildAndSealAuditBundle(
        auditBundle,
        recipientOf(auditorKem),
      );
      const serializedAudit = serializeEnvelope(auditEnv);

      const postRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializedAudit),
      });
      expect(postRes.status).toBe(201);
      expect(await postRes.json()).toEqual({ stored: true, tradeId });

      const getRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId}`);
      expect(getRes.status).toBe(200);
      const fetched = (await getRes.json()) as SerializedSealedEnvelope;
      expect(fetched).toEqual(serializedAudit);

      // Auditor decrypts fetched bundle and verifies hash parity
      const unsealed = await verifyAndUnsealAuditBundle(
        deserializeEnvelope(fetched),
        bundleHash,
        auditorKem,
      );
      expect(unsealed.winningQuoteHash).toBe(verifiedQuote.quoteHash);

      // Missing tradeId returns 404
      const missingRes = await fetch(`${relay.httpUrl}/api/audits/0x${'ff'.repeat(32)}`);
      expect(missingRes.status).toBe(404);

      // Oversized payload (> 256 KB) returns 413
      const oversizedPayload = {
        ...serializedAudit,
        ciphertextHex: `0x${'aa'.repeat(270 * 1024)}`,
      };
      const tooBigRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(oversizedPayload),
      });
      expect(tooBigRes.status).toBe(413);
    } finally {
      await Promise.all([closeWs(takerWs), closeWs(makerWs)]);
      await relay.close();
    }
  });

  it('test_RivalMakerCannotDecryptPeerQuoteReceivedOverWiretapStream', async () => {
    const relay = await createRelayServer({ port: 0 });
    const takerKem = sealKeysFromSeed(deterministicSeed(30));
    const auditorKeys = deriveMakerKeysFromSeed(DEFAULT_AUDITOR_SEED_LABEL);
    const makerAKeys = deriveMakerKeysFromSeed('test:rival-maker-a');
    const makerBKeys = deriveMakerKeysFromSeed('test:rival-maker-b');

    const makerA = new DarkMakerClient({
      relayUrl: relay.wsUrl,
      deskName: 'Atlas Test Desk',
      makerAddress: makerAKeys.address,
      deskAddress: deskAddr,
      chainId: CHAIN_CONFIG.evmChainId,
      kemKeys: makerAKeys.kemKeys,
      pqcKeys: makerAKeys.pqcKeys,
      supportedRoomIds: [0n, 1n],
      roomExpectedEpochs: { '1': 1n },
      auditorKemRecipient: recipientOf(auditorKeys.kemKeys),
      pricing: { baseSpreadBps: 12 },
      inventory: {
        [TOKENS.fUSD.address]: 500_000n * 10n ** 6n,
      },
    });

    const makerB = new DarkMakerClient({
      relayUrl: relay.wsUrl,
      deskName: 'Bastion Test Desk',
      makerAddress: makerBKeys.address,
      deskAddress: deskAddr,
      chainId: CHAIN_CONFIG.evmChainId,
      kemKeys: makerBKeys.kemKeys,
      pqcKeys: makerBKeys.pqcKeys,
      supportedRoomIds: [0n, 1n],
      roomExpectedEpochs: { '1': 1n },
      auditorKemRecipient: recipientOf(auditorKeys.kemKeys),
      pricing: { baseSpreadBps: 22 },
      inventory: {
        [TOKENS.fUSD.address]: 500_000n * 10n ** 6n,
      },
    });

    const takerWs = await openWs(relay.wsUrl);
    const rivalWiretapWs = await openWs(relay.wsUrl);

    try {
      await Promise.all([makerA.connect(), makerB.connect()]);
      rivalWiretapWs.send(JSON.stringify({ type: 'wiretap:subscribe' }));

      // Wait until both makers appear in directory
      const makersRes = await fetch(`${relay.httpUrl}/api/makers`);
      const makersJson = (await makersRes.json()) as { makers: MakerDirectoryEntry[] };
      expect(makersJson.makers).toHaveLength(2);

      // Collect wiretap quote events on rival Maker B's wiretap stream
      const capturedWiretapQuotes: SerializedSealedEnvelope[] = [];
      rivalWiretapWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as RelayWsMessage;
        if (msg.type === 'wiretap:event' && msg.channel === 'quote') {
          capturedWiretapQuotes.push(msg.envelope);
        }
      });

      // Collect 2 firm quotes on Taker socket
      const receivedQuoteEnvelopes: SerializedSealedEnvelope[] = [];
      const twoQuotesPromise = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for 2 quotes')), 5_000);
        timer.unref?.();
        takerWs.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as RelayWsMessage;
          if (msg.type === 'quote:deliver') {
            receivedQuoteEnvelopes.push(msg.envelope);
            if (receivedQuoteEnvelopes.length === 2) {
              clearTimeout(timer);
              resolve();
            }
          }
        });
      });

      const nowSec = Math.floor(Date.now() / 1000);
      const rfq: RfqPayload = {
        rfqId: `0x${'77'.repeat(32)}`,
        roomId: 1n,
        roomEpoch: 1n,
        taker: takerAddr,
        takerToken: TOKENS.QOR.address,
        takerAmount: 25_000n * 10n ** 18n,
        makerToken: TOKENS.fUSD.address,
        deadline: BigInt(nowSec + 200),
        takerKemRecipient: recipientOf(takerKem),
        createdAt: nowSec,
      };
      const rfqEnv = serializeEnvelope(
        await sealRfqEnvelope(
          rfq,
          [recipientOf(makerAKeys.kemKeys), recipientOf(makerBKeys.kemKeys)],
          recipientOf(auditorKeys.kemKeys),
        ),
      );

      takerWs.send(JSON.stringify({ type: 'rfq:broadcast', envelope: rfqEnv }));
      await twoQuotesPromise;
      await new Promise((r) => setTimeout(r, 50));

      // Taker decrypts both quotes and verifies real ML-DSA-87 signatures
      const verifiedQuotes = await Promise.all(
        receivedQuoteEnvelopes.map((env) =>
          unsealAndVerifyQuote(
            deserializeQuoteEnvelope(env),
            takerKem,
            CHAIN_CONFIG.evmChainId,
            deskAddr,
            1n,
          ),
        ),
      );

      const atlasQuote = verifiedQuotes.find(
        (v) => getAddress(v.quote.maker) === getAddress(makerAKeys.address),
      );
      const bastionQuote = verifiedQuotes.find(
        (v) => getAddress(v.quote.maker) === getAddress(makerBKeys.address),
      );
      expect(atlasQuote).toBeDefined();
      expect(bastionQuote).toBeDefined();
      expect(atlasQuote!.quote.makerAmount).toBeGreaterThan(bastionQuote!.quote.makerAmount);

      // Rival Maker B captured both wiretap quote ciphertexts and CANNOT decrypt EITHER of them!
      expect(capturedWiretapQuotes).toHaveLength(2);
      for (const wireQuote of capturedWiretapQuotes) {
        await expect(
          unsealAndVerifyQuote(
            deserializeQuoteEnvelope(wireQuote),
            makerBKeys.kemKeys,
            CHAIN_CONFIG.evmChainId,
            deskAddr,
            1n,
          ),
        ).rejects.toThrow();
      }

      // Room #1 Auditor CAN unseal & audit the captured wiretap quote
      const audited = await unsealAndVerifyQuote(
        deserializeQuoteEnvelope(capturedWiretapQuotes[0]),
        auditorKeys.kemKeys,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        1n,
      );
      expect(audited.quote.rfqId).toBe(rfq.rfqId);
    } finally {
      await Promise.all([
        makerA.disconnect(),
        makerB.disconnect(),
        closeWs(takerWs),
        closeWs(rivalWiretapWs),
      ]);
      await relay.close();
    }
  });

  it('boots 3 autonomous demo Maker desks and handles POST /api/demo/rogue-withdraw', async () => {
    // Verify blind relay without demoRouter does NOT expose /api/demo/rogue-withdraw
    const blindOnlyRelay = await createRelayServer({ port: 0 });
    try {
      const noDemoRes = await fetch(`${blindOnlyRelay.httpUrl}/api/demo/rogue-withdraw`, {
        method: 'POST',
      });
      expect(noDemoRes.status).toBe(404);
    } finally {
      await blindOnlyRelay.close();
    }

    const runner = createDemoBotRunner({ deskAddress: deskAddr });
    const expectedVanguardKey = deriveMakerKeysFromSeed(DEMO_DESK_SEEDS.vanguard).evmPrivateKey;
    expect(
      (runner.vanguard as unknown as { evmPrivateKey?: Hex }).evmPrivateKey,
    ).toBe(expectedVanguardKey);

    const demoRouter = createDemoBotRouter(runner);
    const relay = await createRelayServer({ port: 0, demoRouter });

    try {
      await runner.start(relay.wsUrl);
      const res = await fetch(`${relay.httpUrl}/api/makers`);
      expect(res.status).toBe(200);
      const { makers } = (await res.json()) as { makers: MakerDirectoryEntry[] };
      expect(makers.map((m) => m.deskName).sort()).toEqual([
        'Atlas Tight Desk',
        'Bastion Block Desk',
        'Vanguard RWA Desk',
      ]);

      const rogueRes = await fetch(`${relay.httpUrl}/api/demo/rogue-withdraw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: TOKENS.fUSD.address }),
      });
      expect(rogueRes.status).toBe(200);
      const rogueJson = (await rogueRes.json()) as {
        ok: boolean;
        desk: string;
        mode: string;
        withdrawnAmount: string;
      };
      expect(rogueJson.ok).toBe(true);
      expect(rogueJson.desk).toBe('Vanguard RWA Desk');
      expect(BigInt(rogueJson.withdrawnAmount)).toBeGreaterThan(0n);
      expect(runner.vanguard.getInventory(TOKENS.fUSD.address)).toBe(0n);
    } finally {
      await runner.stop();
      await relay.close();
    }
  });

  it('enforces stale createdAt rejection, actual TTL eviction, 409 conflict, streaming cap, capacity limits, and maker hijack protection', async () => {
    let nowMs = 1_750_000_000_000;
    const relay = await createRelayServer({
      port: 0,
      rfqQuoteTtlSeconds: 10,
      auditBundleTtlSeconds: 20,
      maxAuditBytes: 64 * 1024,
      maxActiveRfqs: 2,
      maxAuditBundles: 2,
      now: () => nowMs,
    });

    const takerKem = sealKeysFromSeed(deterministicSeed(61));
    const makerKem = sealKeysFromSeed(deterministicSeed(62));
    const auditorKem = sealKeysFromSeed(deterministicSeed(63));
    const makerPq = pqKeyFromSeed(deterministicSeed(64));
    const makerAddr: Address = '0x1111111111111111111111111111111111111111';

    const takerWs = await openWs(relay.wsUrl);
    const taker2Ws = await openWs(relay.wsUrl);
    const makerWs = await openWs(relay.wsUrl);
    const hijackerWs = await openWs(relay.wsUrl);

    try {
      const nowSec = Math.floor(nowMs / 1000);

      // 1. Key-hash consistency rejection on maker:register
      const badMakerEntry: MakerDirectoryEntry = {
        makerAddress: makerAddr,
        deskName: 'Bad KeyHash Maker',
        kemRecipient: { mlkemPublicKeyHex: toHex(makerKem.mlkemPublicKey) },
        kemKeyHash: `0x${'00'.repeat(32)}` as Hex,
        pqcPublicKeyHex: toHex(makerPq.publicKey),
        pqcKeyHash: computePqcKeyHash(makerPq.publicKey),
        supportedRoomIds: ['0'],
        supportedTokens: [TOKENS.QOR.address, TOKENS.fUSD.address],
        updatedAt: nowSec,
      };
      const badMakerErrPromise = waitForMessage(
        hijackerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      hijackerWs.send(JSON.stringify({ type: 'maker:register', maker: badMakerEntry }));
      const badMakerErr = await badMakerErrPromise;
      expect(badMakerErr.code).toBe('INVALID_MAKER_ENTRY');

      // 2. Register legitimate maker, then verify hijack attempt is rejected with MAKER_ALREADY_REGISTERED
      const validMakerEntry: MakerDirectoryEntry = {
        ...badMakerEntry,
        deskName: 'Legit Maker',
        kemKeyHash: computeKemKeyHash(recipientOf(makerKem)),
      };
      makerWs.send(JSON.stringify({ type: 'maker:register', maker: validMakerEntry }));
      await waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'maker:directory' }> =>
          m.type === 'maker:directory' && m.makers.length === 1,
      );

      const hijackErrPromise = waitForMessage(
        hijackerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      hijackerWs.send(JSON.stringify({ type: 'maker:register', maker: validMakerEntry }));
      const hijackErr = await hijackErrPromise;
      expect(hijackErr.code).toBe('MAKER_ALREADY_REGISTERED');

      // 3. Stale createdAt (without expiresAt) rejected on rfq:broadcast, quote:deliver, and POST /api/audits
      const staleRfq: RfqPayload = {
        rfqId: `0x${'81'.repeat(32)}`,
        roomId: 0n,
        roomEpoch: 0n,
        taker: takerAddr,
        takerToken: TOKENS.QOR.address,
        takerAmount: 10n * 10n ** 18n,
        makerToken: TOKENS.fUSD.address,
        deadline: BigInt(nowSec + 60),
        takerKemRecipient: recipientOf(takerKem),
        createdAt: nowSec - 11, // older than 10s rfqQuoteTtlSeconds
      };
      const staleRfqEnv = serializeEnvelope(
        await sealRfqEnvelope(staleRfq, [recipientOf(makerKem)]),
      );
      const staleRfqErrPromise = waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      takerWs.send(JSON.stringify({ type: 'rfq:broadcast', envelope: staleRfqEnv }));
      expect((await staleRfqErrPromise).code).toBe('EXPIRED_MESSAGE');

      const freshRfqId = `0x${'82'.repeat(32)}` as Hex;
      const freshRfq: RfqPayload = {
        ...staleRfq,
        rfqId: freshRfqId,
        createdAt: nowSec,
      };
      const freshRfqEnv = serializeEnvelope(
        await sealRfqEnvelope(freshRfq, [recipientOf(makerKem)]),
      );

      const quote: Quote = {
        rfqId: freshRfqId,
        roomId: 0n,
        roomEpoch: 0n,
        maker: makerAddr,
        taker: takerAddr,
        makerToken: TOKENS.fUSD.address,
        makerAmount: 20_000_000n,
        takerToken: TOKENS.QOR.address,
        takerAmount: 10n * 10n ** 18n,
        deadline: BigInt(nowSec + 60),
        nonce: 91n,
        inventoryGroupId: 1n,
      };
      const freshQuoteEnv = serializeEnvelope(
        await signAndSealQuote(
          quote,
          CHAIN_CONFIG.evmChainId,
          deskAddr,
          makerPq.secretKey,
          makerPq.publicKey,
          recipientOf(takerKem),
        ),
      );
      const staleQuoteEnv: SerializedSealedEnvelope = {
        ...freshQuoteEnv,
        createdAt: nowSec - 11,
      };
      const staleQuoteErrPromise = waitForMessage(
        makerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      makerWs.send(JSON.stringify({ type: 'quote:deliver', envelope: staleQuoteEnv }));
      expect((await staleQuoteErrPromise).code).toBe('EXPIRED_MESSAGE');

      // 4. Broadcast fresh RFQ + reject DUPLICATE_RFQ_ID from second socket
      const deliveredRfqPromise = waitForMessage(
        makerWs,
        (m): m is Extract<RelayWsMessage, { type: 'rfq:broadcast' }> => m.type === 'rfq:broadcast',
      );
      takerWs.send(JSON.stringify({ type: 'rfq:broadcast', envelope: freshRfqEnv }));
      await deliveredRfqPromise;

      const dupRfqErrPromise = waitForMessage(
        taker2Ws,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      taker2Ws.send(JSON.stringify({ type: 'rfq:broadcast', envelope: freshRfqEnv }));
      expect((await dupRfqErrPromise).code).toBe('DUPLICATE_RFQ_ID');

      // 5. Enforce maxActiveRfqs cap (2)
      const secondRfqEnv = serializeEnvelope(
        await sealRfqEnvelope({ ...freshRfq, rfqId: `0x${'83'.repeat(32)}` }, [recipientOf(makerKem)]),
      );
      const thirdRfqEnv = serializeEnvelope(
        await sealRfqEnvelope({ ...freshRfq, rfqId: `0x${'84'.repeat(32)}` }, [recipientOf(makerKem)]),
      );
      const secondDelivered = waitForMessage(
        makerWs,
        (m): m is Extract<RelayWsMessage, { type: 'rfq:broadcast' }> => m.type === 'rfq:broadcast',
      );
      takerWs.send(JSON.stringify({ type: 'rfq:broadcast', envelope: secondRfqEnv }));
      await secondDelivered;

      const capErrPromise = waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      takerWs.send(JSON.stringify({ type: 'rfq:broadcast', envelope: thirdRfqEnv }));
      expect((await capErrPromise).code).toBe('RELAY_AT_CAPACITY');

      // 6. Audit bundle stale createdAt, idempotent 200, conflict 409, streamed 413 without Content-Length, and capacity 503
      const verified = await unsealAndVerifyQuote(
        deserializeQuoteEnvelope(freshQuoteEnv),
        takerKem,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
      );
      const tradeId1 = keccak256(hexToBytes(`0x${'c1'.repeat(32)}`));
      const tradeId2 = keccak256(hexToBytes(`0x${'c2'.repeat(32)}`));
      const tradeId3 = keccak256(hexToBytes(`0x${'c3'.repeat(32)}`));
      const bundlePayload: AuditBundlePayload = {
        version: 1,
        rfq: freshRfq,
        allQuotes: [
          {
            quote: verified.quote,
            quoteHash: verified.quoteHash,
            makerSignatureHex: verified.makerSignatureHex,
            makerPublicKeyHex: verified.makerPublicKeyHex,
            selected: true,
          },
        ],
        winningQuoteHash: verified.quoteHash,
        settlementMode: 'instant',
        tradeId: tradeId1,
        createdAt: nowSec,
      };
      const { envelope: auditEnv } = await buildAndSealAuditBundle(
        bundlePayload,
        recipientOf(auditorKem),
      );
      const serializedAudit = serializeEnvelope(auditEnv);

      const staleAuditRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId1}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...serializedAudit, createdAt: nowSec - 21 }),
      });
      expect(staleAuditRes.status).toBe(400);

      // Streamed chunked upload without Content-Length exceeding maxAuditBytes (64 KB) -> 413
      const chunkedStream = new ReadableStream<Uint8Array>({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode('{"ciphertextHex":"0x'));
          controller.enqueue(encoder.encode('aa'.repeat(35 * 1024)));
          controller.enqueue(encoder.encode('"}'));
          controller.close();
        },
      });
      const streamedTooBigRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId1}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chunkedStream,
        duplex: 'half',
      } as RequestInit);
      expect(streamedTooBigRes.status).toBe(413);

      // First store -> 201, idempotent retry -> 200, conflicting ciphertext -> 409
      const createdRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId1}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializedAudit),
      });
      expect(createdRes.status).toBe(201);

      const idempotentRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId1}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializedAudit),
      });
      expect(idempotentRes.status).toBe(200);

      const conflictRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId1}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...serializedAudit,
          ciphertextHex: `${serializedAudit.ciphertextHex.slice(0, -2)}ff` as Hex,
        }),
      });
      expect(conflictRes.status).toBe(409);

      // Capacity cap (maxAuditBundles = 2) -> 2nd succeeds, 3rd returns 503
      const secondStoreRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId2}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializedAudit),
      });
      expect(secondStoreRes.status).toBe(201);

      const capAuditRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId3}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(serializedAudit),
      });
      expect(capAuditRes.status).toBe(503);

      // 7. Actual TTL eviction: advance clock +11s (past 10s RFQ TTL, before 20s Audit TTL)
      nowMs += 11_000;
      const expiredRfqQuoteErrPromise = waitForMessage(
        makerWs,
        (m): m is Extract<RelayWsMessage, { type: 'relay:error' }> => m.type === 'relay:error',
      );
      // Use fresh quote createdAt = nowSec + 11 so the quote itself is unexpired, proving the referenced RFQ was evicted!
      makerWs.send(
        JSON.stringify({
          type: 'quote:deliver',
          envelope: { ...freshQuoteEnv, createdAt: Math.floor(nowMs / 1000) },
        }),
      );
      expect((await expiredRfqQuoteErrPromise).code).toBe('EXPIRED_MESSAGE');

      const healthMid = (await (await fetch(`${relay.httpUrl}/api/health`)).json()) as {
        activeRfqs: number;
        storedAudits: number;
      };
      expect(healthMid.activeRfqs).toBe(0);
      expect(healthMid.storedAudits).toBe(2);

      // Advance clock +10s more (+21s total > 20s Audit TTL) -> audit bundle evicted (404)
      nowMs += 10_000;
      const evictedAuditRes = await fetch(`${relay.httpUrl}/api/audits/${tradeId1}`);
      expect(evictedAuditRes.status).toBe(404);

      const healthFinal = (await (await fetch(`${relay.httpUrl}/api/health`)).json()) as {
        activeRfqs: number;
        storedAudits: number;
      };
      expect(healthFinal.storedAudits).toBe(0);
    } finally {
      await Promise.all([
        closeWs(takerWs),
        closeWs(taker2Ws),
        closeWs(makerWs),
        closeWs(hijackerWs),
      ]);
      await relay.close();
    }
  });

  it('routes blind-relayed netting:propose to targeted Maker, rejects tampered deltas, and returns ML-DSA-87 netting:cosign', async () => {
    const relay = await createRelayServer({ port: 0 });
    const takerKem = sealKeysFromSeed(deterministicSeed(90));
    const takerPq = pqKeyFromSeed(deterministicSeed(91));
    const makerAKeys = deriveMakerKeysFromSeed('test:netting-maker-a');
    const rivalMakerKeys = deriveMakerKeysFromSeed('test:netting-rival-b');

    const makerA = new DarkMakerClient({
      relayUrl: relay.wsUrl,
      deskName: 'Atlas Netting Desk',
      makerAddress: makerAKeys.address,
      deskAddress: deskAddr,
      chainId: CHAIN_CONFIG.evmChainId,
      kemKeys: makerAKeys.kemKeys,
      pqcKeys: makerAKeys.pqcKeys,
      supportedRoomIds: [0n, 1n],
      roomExpectedEpochs: { '1': 1n },
      inventory: {
        [TOKENS.fUSD.address]: 500_000n * 10n ** 6n,
        [TOKENS.fETH.address]: 100n * 10n ** 18n,
      },
    });

    const rivalMaker = new DarkMakerClient({
      relayUrl: relay.wsUrl,
      deskName: 'Rival Netting Desk',
      makerAddress: rivalMakerKeys.address,
      deskAddress: deskAddr,
      chainId: CHAIN_CONFIG.evmChainId,
      kemKeys: rivalMakerKeys.kemKeys,
      pqcKeys: rivalMakerKeys.pqcKeys,
      supportedRoomIds: [0n, 1n],
      roomExpectedEpochs: { '1': 1n },
      inventory: {
        [TOKENS.fUSD.address]: 500_000n * 10n ** 6n,
      },
    });

    const takerWs = await openWs(relay.wsUrl);
    const wiretapWs = await openWs(relay.wsUrl);

    try {
      await Promise.all([makerA.connect(), rivalMaker.connect()]);
      takerWs.send(
        JSON.stringify({
          type: 'taker:register',
          taker: takerAddr,
          kemKeyHash: computeKemKeyHash(recipientOf(takerKem)),
        }),
      );
      wiretapWs.send(JSON.stringify({ type: 'wiretap:subscribe' }));

      const nowSec = Math.floor(Date.now() / 1000);
      const q1: Quote = {
        rfqId: `0x${'11'.repeat(32)}`,
        roomId: 1n,
        roomEpoch: 1n,
        maker: makerAKeys.address,
        taker: takerAddr,
        makerToken: TOKENS.fUSD.address,
        makerAmount: 32_000_000_000n,
        takerToken: TOKENS.fETH.address,
        takerAmount: 10n * 10n ** 18n,
        deadline: BigInt(nowSec + 180),
        nonce: 1001n,
        inventoryGroupId: 501n,
      };
      const q2: Quote = {
        rfqId: `0x${'22'.repeat(32)}`,
        roomId: 1n,
        roomEpoch: 1n,
        maker: makerAKeys.address,
        taker: takerAddr,
        makerToken: TOKENS.fETH.address,
        makerAmount: 6n * 10n ** 18n,
        takerToken: TOKENS.fUSD.address,
        takerAmount: 19_100_000_000n,
        deadline: BigInt(nowSec + 180),
        nonce: 1002n,
        inventoryGroupId: 502n,
      };

      const env1 = await signAndSealQuote(
        q1,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        makerAKeys.pqcKeys.secretKey,
        makerAKeys.pqcKeys.publicKey,
        recipientOf(takerKem),
      );
      const env2 = await signAndSealQuote(
        q2,
        CHAIN_CONFIG.evmChainId,
        deskAddr,
        makerAKeys.pqcKeys.secretKey,
        makerAKeys.pqcKeys.publicKey,
        recipientOf(takerKem),
      );
      const v1 = await unsealAndVerifyQuote(env1, takerKem, CHAIN_CONFIG.evmChainId, deskAddr, 1n);
      const v2 = await unsealAndVerifyQuote(env2, takerKem, CHAIN_CONFIG.evmChainId, deskAddr, 1n);

      const calc = computeNetDeltas([v1.quote, v2.quote], takerAddr, makerAKeys.address);
      const batchId = keccak256(hexToBytes(`0x${'dd'.repeat(32)}`));
      const auditBundleHash = keccak256(hexToBytes(`0x${'ee'.repeat(32)}`));

      const validBatch: NettedEpochBatch = {
        batchId,
        roomId: 1n,
        roomEpoch: 1n,
        partyA: getAddress(takerAddr),
        partyB: getAddress(makerAKeys.address),
        deadline: BigInt(nowSec + 120),
        nonce: 77n,
        fillCount: 2,
        auditBundleHash,
        deltas: calc.deltas,
        consumedQuotes: [
          {
            maker: v1.quote.maker,
            nonce: v1.quote.nonce,
            inventoryGroupId: v1.quote.inventoryGroupId,
          },
          {
            maker: v2.quote.maker,
            nonce: v2.quote.nonce,
            inventoryGroupId: v2.quote.inventoryGroupId,
          },
        ],
      };

      const quotesRecords = [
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
      ];

      // 1. Tampered delta proposal (inflated fUSD payout to Taker) MUST be rejected by Maker SDK!
      const makerErrors: Error[] = [];
      makerA.onError((err) => makerErrors.push(err));
      const tamperedBatch: NettedEpochBatch = {
        ...validBatch,
        batchId: keccak256(hexToBytes(`0x${'dc'.repeat(32)}`)),
        deltas: validBatch.deltas.map((d) =>
          d.token.toLowerCase() === TOKENS.fUSD.address.toLowerCase()
            ? { ...d, amount: d.amount + 500_000_000n }
            : d,
        ),
      };
      const tamperedProposal: NettingProposalPayload = {
        version: 1,
        kind: 'netting-propose',
        batch: tamperedBatch,
        quotes: quotesRecords,
        takerKemRecipient: recipientOf(takerKem),
        createdAt: nowSec,
      };
      const tamperedEnv = serializeEnvelope(
        await sealNettingEnvelope(tamperedProposal, [recipientOf(makerAKeys.kemKeys)]),
      );
      takerWs.send(JSON.stringify({ type: 'netting:propose', envelope: tamperedEnv }));
      await new Promise((r) => setTimeout(r, 120));
      expect(makerErrors.length).toBeGreaterThanOrEqual(1);

      // 2. Valid proposal succeeds -> Maker co-signs via ML-DSA-87 -> Taker verifies both signatures
      const cosignMsgPromise = waitForMessage(
        takerWs,
        (m): m is Extract<RelayWsMessage, { type: 'netting:cosign' }> => m.type === 'netting:cosign',
      );
      const wiretapProposePromise = waitForMessage(
        wiretapWs,
        (m): m is Extract<RelayWsMessage, { type: 'wiretap:event' }> =>
          m.type === 'wiretap:event' &&
          m.channel === 'netting-propose' &&
          m.envelope.envelopeId.toLowerCase() === batchId.toLowerCase(),
      );
      const wiretapCosignPromise = waitForMessage(
        wiretapWs,
        (m): m is Extract<RelayWsMessage, { type: 'wiretap:event' }> =>
          m.type === 'wiretap:event' && m.channel === 'netting-cosign',
      );

      const validProposal: NettingProposalPayload = {
        version: 1,
        kind: 'netting-propose',
        batch: validBatch,
        quotes: quotesRecords,
        takerKemRecipient: recipientOf(takerKem),
        createdAt: nowSec,
      };
      const validPropEnv = serializeEnvelope(
        await sealNettingEnvelope(validProposal, [recipientOf(makerAKeys.kemKeys)]),
      );
      takerWs.send(JSON.stringify({ type: 'netting:propose', envelope: validPropEnv }));

      const [cosignMsg, wiretapProp, wiretapCosign] = await Promise.all([
        cosignMsgPromise,
        wiretapProposePromise,
        wiretapCosignPromise,
      ]);
      expect(wiretapProp.envelope.ciphertextHex).toBe(validPropEnv.ciphertextHex);
      expect(wiretapCosign.envelope.ciphertextHex).toBe(cosignMsg.envelope.ciphertextHex);

      // Rival Maker CANNOT decrypt either netting proposal or co-sign envelope
      await expect(
        unsealNettingEnvelope(deserializeEnvelope(cosignMsg.envelope), rivalMakerKeys.kemKeys, 1n),
      ).rejects.toThrow();

      // Taker unseals Maker's ML-DSA-87 co-signature and verifies BOTH partyA + partyB signatures
      const cosignPayload = await unsealNettingEnvelope(
        deserializeEnvelope(cosignMsg.envelope),
        takerKem,
        1n,
      );
      expect(cosignPayload.kind).toBe('netting-cosign');
      if (cosignPayload.kind === 'netting-cosign') {
        expect(cosignPayload.batchHash).toBe(
          hashNettedBatch(CHAIN_CONFIG.evmChainId, deskAddr, validBatch),
        );
        expect(
          verifyNettedBatchSignature(
            validBatch,
            CHAIN_CONFIG.evmChainId,
            deskAddr,
            cosignPayload.makerSignatureHex,
            cosignPayload.makerPublicKeyHex,
          ),
        ).toBe(true);

        const takerSig = signNettedBatch(
          validBatch,
          CHAIN_CONFIG.evmChainId,
          deskAddr,
          takerPq.secretKey,
          takerPq.publicKey,
        );
        expect(
          verifyNettedBatchSignature(
            validBatch,
            CHAIN_CONFIG.evmChainId,
            deskAddr,
            takerSig.signatureHex,
            takerSig.publicKeyHex,
          ),
        ).toBe(true);
      }
    } finally {
      await Promise.all([
        makerA.disconnect(),
        rivalMaker.disconnect(),
        closeWs(takerWs),
        closeWs(wiretapWs),
      ]);
      await relay.close();
    }
  });
});
