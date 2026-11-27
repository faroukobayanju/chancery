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
  computePqcKeyHash,
  deserializeEnvelope,
  deserializeQuoteEnvelope,
  sealRfqEnvelope,
  serializeEnvelope,
  signAndSealQuote,
  unsealAndVerifyQuote,
  verifyAndUnsealAuditBundle,
  type AuditBundlePayload,
  type MakerDirectoryEntry,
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
        pqcPublicKeyHex: toHex(maker1Pq.publicKey),
        pqcKeyHash: computePqcKeyHash(maker1Pq.publicKey),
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
});
