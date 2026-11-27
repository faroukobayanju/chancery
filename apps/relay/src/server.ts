import type { Server as HttpServer } from 'node:http';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  EnvelopeValidationError,
  PROTOCOL_CONSTANTS,
  computeKemKeyHash,
  computePqcKeyHash,
  deserializeEnvelope,
  deserializeKemRecipient,
  type MakerDirectoryEntry,
  type RelayWsMessage,
  type SerializedSealedEnvelope,
} from '@qoredark/shared';

const BYTES32_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;
const DEFAULT_MAX_AUDIT_BYTES = 256 * 1024; // 256 KB
const DEFAULT_MAX_WS_PAYLOAD_BYTES = 512 * 1024; // 512 KB
const DEFAULT_MAX_ACTIVE_RFQS = 1000;
const DEFAULT_MAX_AUDIT_BUNDLES = 1000;
const DEFAULT_WIRETAP_BUFFER_SIZE = 50;
const DEFAULT_SWEEP_INTERVAL_MS = 15_000;

class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export type WiretapEvent = Extract<RelayWsMessage, { type: 'wiretap:event' }>;

export type RelayInboundMessage =
  | RelayWsMessage
  | { type: 'rfq:broadcast'; envelope: SerializedSealedEnvelope; expiresAt?: number }
  | { type: 'quote:deliver'; envelope: SerializedSealedEnvelope; expiresAt?: number }
  | { type: 'netting:propose'; envelope: SerializedSealedEnvelope; expiresAt?: number }
  | { type: 'netting:cosign'; envelope: SerializedSealedEnvelope; expiresAt?: number }
  | { type: 'taker:register'; taker?: string; takerAddress?: string; kemKeyHash?: string }
  | { type: 'wiretap:subscribe'; enabled?: boolean };

export interface CreateRelayServerOptions {
  port?: number;
  hostname?: string;
  rfqQuoteTtlSeconds?: number;
  auditBundleTtlSeconds?: number;
  maxAuditBytes?: number;
  maxWsPayloadBytes?: number;
  maxActiveRfqs?: number;
  maxAuditBundles?: number;
  wiretapBufferSize?: number;
  sweepIntervalMs?: number;
  now?: () => number;
  demoRouter?: Hono;
}

export interface RelayServerHandle {
  app: Hono;
  server: HttpServer;
  wss: WebSocketServer;
  port: number;
  hostname: string;
  httpUrl: string;
  wsUrl: string;
  close: () => Promise<void>;
}

interface SocketSession {
  ws: WebSocket;
  maker?: MakerDirectoryEntry;
  takerAddress?: string;
  takerKemKeyHash?: string;
  wiretapSubscribed: boolean;
}

interface StoredRfqRecord {
  takerSocket: WebSocket;
  envelope: SerializedSealedEnvelope;
  expiresAtMs: number;
}

interface StoredNettingProposalRecord {
  takerSocket: WebSocket;
  envelope: SerializedSealedEnvelope;
  expiresAtMs: number;
}

interface StoredAuditRecord {
  envelope: SerializedSealedEnvelope;
  expiresAtMs: number;
}

function toTimestampMs(value: number): number {
  return value < 1e12 ? value * 1000 : value;
}

function computeExpiryMs(
  msg: Record<string, unknown>,
  envelope: SerializedSealedEnvelope,
  ttlMs: number,
  nowMs: number,
): number {
  const createdAtMs = toTimestampMs(envelope.createdAt);
  const maxByCreatedAt = createdAtMs + ttlMs;
  const maxByNow = nowMs + ttlMs;

  const rawExpiresAt =
    msg.expiresAt !== undefined
      ? msg.expiresAt
      : (envelope as unknown as Record<string, unknown>).expiresAt;

  if (rawExpiresAt !== undefined) {
    if (typeof rawExpiresAt !== 'number' || !Number.isFinite(rawExpiresAt)) {
      return 0;
    }
    const explicitMs = toTimestampMs(rawExpiresAt);
    return Math.min(explicitMs, maxByCreatedAt, maxByNow);
  }

  return Math.min(maxByCreatedAt, maxByNow);
}

async function readLimitedTextBody(request: Request, maxBytes: number): Promise<string> {
  const body = request.body;
  if (!body) return '';

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PayloadTooLargeError(`Audit bundle exceeds ${maxBytes} byte limit`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(combined);
}

function isValidMakerEntry(raw: unknown): raw is MakerDirectoryEntry {
  if (!raw || typeof raw !== 'object') return false;
  const entry = raw as Partial<MakerDirectoryEntry>;
  if (
    typeof entry.makerAddress !== 'string' ||
    !ADDRESS_REGEX.test(entry.makerAddress) ||
    typeof entry.deskName !== 'string' ||
    entry.deskName.trim().length === 0 ||
    typeof entry.kemKeyHash !== 'string' ||
    !BYTES32_REGEX.test(entry.kemKeyHash) ||
    typeof entry.pqcKeyHash !== 'string' ||
    !BYTES32_REGEX.test(entry.pqcKeyHash) ||
    typeof entry.pqcPublicKeyHex !== 'string' ||
    !entry.kemRecipient ||
    !Array.isArray(entry.supportedRoomIds) ||
    !entry.supportedRoomIds.every((id) => typeof id === 'string' && /^\d+$/.test(id)) ||
    !Array.isArray(entry.supportedTokens) ||
    !entry.supportedTokens.every((tok) => typeof tok === 'string' && ADDRESS_REGEX.test(tok))
  ) {
    return false;
  }

  try {
    const kemRecipient = deserializeKemRecipient(entry.kemRecipient);
    const derivedKemHash = computeKemKeyHash(kemRecipient);
    if (derivedKemHash.toLowerCase() !== entry.kemKeyHash.toLowerCase()) {
      return false;
    }

    const derivedPqcHash = computePqcKeyHash(entry.pqcPublicKeyHex as `0x${string}`);
    if (derivedPqcHash.toLowerCase() !== entry.pqcKeyHash.toLowerCase()) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly zero-key, zero-database blind ciphertext relay.
 * Holds NO ML-KEM secret keys, NO ML-DSA keys, and NO EVM private keys.
 * Routes opaque QoreSeal ciphertexts in ephemeral bounded TTL memory only.
 */
export async function createRelayServer(
  options: CreateRelayServerOptions = {},
): Promise<RelayServerHandle> {
  const hostname = options.hostname ?? '127.0.0.1';
  const requestedPort = options.port ?? 8787;
  const rfqQuoteTtlMs = (options.rfqQuoteTtlSeconds ?? PROTOCOL_CONSTANTS.maxQuoteTtlSeconds) * 1000;
  const auditBundleTtlMs =
    (options.auditBundleTtlSeconds ?? PROTOCOL_CONSTANTS.auditorBundleTtlSeconds) * 1000;
  const maxAuditBytes = options.maxAuditBytes ?? DEFAULT_MAX_AUDIT_BYTES;
  const maxWsPayloadBytes = options.maxWsPayloadBytes ?? DEFAULT_MAX_WS_PAYLOAD_BYTES;
  const maxActiveRfqs = options.maxActiveRfqs ?? DEFAULT_MAX_ACTIVE_RFQS;
  const maxAuditBundles = options.maxAuditBundles ?? DEFAULT_MAX_AUDIT_BUNDLES;
  const wiretapBufferSize = options.wiretapBufferSize ?? DEFAULT_WIRETAP_BUFFER_SIZE;
  const sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());

  const sessions = new Map<WebSocket, SocketSession>();
  const activeRfqs = new Map<string, StoredRfqRecord>();
  const activeNettingProposals = new Map<string, StoredNettingProposalRecord>();
  const auditBundles = new Map<string, StoredAuditRecord>();
  const wiretapBuffer: WiretapEvent[] = [];

  const sweepExpired = (nowMs = now()): void => {
    for (const [id, record] of activeRfqs.entries()) {
      if (record.expiresAtMs <= nowMs) {
        activeRfqs.delete(id);
      }
    }
    for (const [batchId, record] of activeNettingProposals.entries()) {
      if (record.expiresAtMs <= nowMs) {
        activeNettingProposals.delete(batchId);
      }
    }
    for (const [tradeId, record] of auditBundles.entries()) {
      if (record.expiresAtMs <= nowMs) {
        auditBundles.delete(tradeId);
      }
    }
  };

  const getActiveMakers = (): MakerDirectoryEntry[] => {
    const byAddress = new Map<string, MakerDirectoryEntry>();
    for (const session of sessions.values()) {
      if (session.ws.readyState === WebSocket.OPEN && session.maker) {
        byAddress.set(session.maker.makerAddress.toLowerCase(), session.maker);
      }
    }
    return Array.from(byAddress.values()).sort((a, b) => a.deskName.localeCompare(b.deskName));
  };

  const sendJson = (ws: WebSocket, payload: RelayWsMessage): void => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  };

  const broadcastDirectory = (): void => {
    const msg: RelayWsMessage = {
      type: 'maker:directory',
      makers: getActiveMakers(),
    };
    const encoded = JSON.stringify(msg);
    for (const session of sessions.values()) {
      if (session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(encoded);
      }
    }
  };

  const emitWiretap = (
    channel: WiretapEvent['channel'],
    envelope: SerializedSealedEnvelope,
    observedAt: number,
  ): void => {
    const event: WiretapEvent = {
      type: 'wiretap:event',
      channel,
      envelope,
      observedAt,
    };
    wiretapBuffer.push(event);
    if (wiretapBuffer.length > wiretapBufferSize) {
      wiretapBuffer.splice(0, wiretapBuffer.length - wiretapBufferSize);
    }

    const encoded = JSON.stringify(event);
    for (const session of sessions.values()) {
      if (session.wiretapSubscribed && session.ws.readyState === WebSocket.OPEN) {
        session.ws.send(encoded);
      }
    }
  };

  const app = new Hono();

  app.use(
    '*',
    cors({
      origin: '*',
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
    }),
  );

  app.get('/api/health', (c) => {
    sweepExpired();
    return c.json({
      ok: true,
      makers: getActiveMakers().length,
      activeRfqs: activeRfqs.size,
      storedAudits: auditBundles.size,
    });
  });

  app.get('/api/makers', (c) => {
    return c.json({
      makers: getActiveMakers(),
    });
  });

  app.get('/api/wiretap', (c) => {
    return c.json({
      events: [...wiretapBuffer],
    });
  });

  app.post('/api/audits/:tradeId', async (c) => {
    const rawTradeId = c.req.param('tradeId');
    if (!BYTES32_REGEX.test(rawTradeId)) {
      return c.json({ error: 'Invalid tradeId: expected 32-byte 0x-prefixed hex' }, 400);
    }
    const tradeId = rawTradeId.toLowerCase();

    const contentLengthHeader = c.req.header('content-length');
    if (contentLengthHeader !== undefined) {
      const declaredBytes = Number(contentLengthHeader);
      if (Number.isFinite(declaredBytes) && declaredBytes > maxAuditBytes) {
        return c.json({ error: `Audit bundle exceeds ${maxAuditBytes} byte limit` }, 413);
      }
    }

    let rawText: string;
    try {
      rawText = await readLimitedTextBody(c.req.raw, maxAuditBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: 'Invalid UTF-8 request body' }, 400);
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'Invalid JSON body' }, 400);
    }

    let envelopeMeta;
    try {
      envelopeMeta = deserializeEnvelope(parsed as SerializedSealedEnvelope);
    } catch (err) {
      const detail = err instanceof EnvelopeValidationError ? err.message : 'Invalid envelope';
      return c.json({ error: detail }, 400);
    }

    if (envelopeMeta.kind !== 'audit') {
      return c.json({ error: `Expected audit envelope, got ${envelopeMeta.kind}` }, 400);
    }

    const nowMs = now();
    const rawEnvelope = parsed as SerializedSealedEnvelope;
    const expiresAtMs = computeExpiryMs(
      rawEnvelope as unknown as Record<string, unknown>,
      rawEnvelope,
      auditBundleTtlMs,
      nowMs,
    );
    if (expiresAtMs <= nowMs) {
      return c.json({ error: 'Expired audit envelope' }, 400);
    }

    const existing = auditBundles.get(tradeId);
    if (existing) {
      if (existing.expiresAtMs > nowMs) {
        if (existing.envelope.ciphertextHex.toLowerCase() === rawEnvelope.ciphertextHex.toLowerCase()) {
          return c.json({ stored: true, tradeId }, 200);
        }
        return c.json({ error: 'Audit bundle already exists with different ciphertext' }, 409);
      }
      auditBundles.delete(tradeId);
    }

    sweepExpired(nowMs);
    if (auditBundles.size >= maxAuditBundles) {
      return c.json({ error: 'Audit bundle store is at capacity' }, 503);
    }

    auditBundles.set(tradeId, { envelope: rawEnvelope, expiresAtMs });
    emitWiretap('audit', rawEnvelope, nowMs);

    return c.json({ stored: true, tradeId }, 201);
  });

  app.get('/api/audits/:tradeId', (c) => {
    const rawTradeId = c.req.param('tradeId');
    if (!BYTES32_REGEX.test(rawTradeId)) {
      return c.json({ error: 'Invalid tradeId: expected 32-byte 0x-prefixed hex' }, 400);
    }
    const tradeId = rawTradeId.toLowerCase();

    const record = auditBundles.get(tradeId);
    if (!record) {
      return c.json({ error: 'Audit bundle not found' }, 404);
    }
    if (record.expiresAtMs <= now()) {
      auditBundles.delete(tradeId);
      return c.json({ error: 'Audit bundle expired' }, 404);
    }

    return c.json(record.envelope, 200);
  });

  if (options.demoRouter) {
    app.route('/', options.demoRouter);
  }

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxWsPayloadBytes,
  });

  wss.on('connection', (ws: WebSocket) => {
    const session: SocketSession = {
      ws,
      wiretapSubscribed: false,
    };
    sessions.set(ws, session);

    sendJson(ws, { type: 'maker:directory', makers: getActiveMakers() });

    ws.on('message', (raw: RawData) => {
      let msg: RelayInboundMessage;
      try {
        msg = JSON.parse(raw.toString()) as RelayInboundMessage;
      } catch {
        sendJson(ws, {
          type: 'relay:error',
          code: 'INVALID_JSON',
          message: 'Malformed JSON payload',
        });
        return;
      }

      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
        sendJson(ws, {
          type: 'relay:error',
          code: 'INVALID_MESSAGE',
          message: 'Message must contain a valid type field',
        });
        return;
      }

      const nowMs = now();

      switch (msg.type) {
        case 'maker:register': {
          if (!isValidMakerEntry(msg.maker)) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_MAKER_ENTRY',
              message: 'Invalid MakerDirectoryEntry payload or key-hash mismatch',
            });
            return;
          }

          const targetAddr = msg.maker.makerAddress.toLowerCase();
          const targetKemHash = msg.maker.kemKeyHash.toLowerCase();
          for (const other of sessions.values()) {
            if (other.ws === ws || other.ws.readyState !== WebSocket.OPEN || !other.maker) {
              continue;
            }
            if (
              other.maker.makerAddress.toLowerCase() === targetAddr ||
              other.maker.kemKeyHash.toLowerCase() === targetKemHash
            ) {
              sendJson(ws, {
                type: 'relay:error',
                code: 'MAKER_ALREADY_REGISTERED',
                message: 'Maker address or KEM key hash is already registered on an active session',
              });
              return;
            }
          }

          session.maker = msg.maker;
          broadcastDirectory();
          return;
        }

        case 'taker:register': {
          const addr = msg.taker ?? msg.takerAddress;
          if (typeof addr === 'string' && ADDRESS_REGEX.test(addr)) {
            session.takerAddress = addr.toLowerCase();
          }
          if (typeof msg.kemKeyHash === 'string' && BYTES32_REGEX.test(msg.kemKeyHash)) {
            session.takerKemKeyHash = msg.kemKeyHash.toLowerCase();
          }
          return;
        }

        case 'wiretap:subscribe': {
          session.wiretapSubscribed = msg.enabled !== false;
          return;
        }

        case 'rfq:broadcast': {
          let envelopeMeta;
          try {
            envelopeMeta = deserializeEnvelope(msg.envelope);
          } catch (err) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: err instanceof Error ? err.message : 'Invalid RFQ envelope',
            });
            return;
          }
          if (envelopeMeta.kind !== 'rfq') {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: `Expected rfq envelope, got ${envelopeMeta.kind}`,
            });
            return;
          }

          const expiresAtMs = computeExpiryMs(
            msg as unknown as Record<string, unknown>,
            msg.envelope,
            rfqQuoteTtlMs,
            nowMs,
          );
          if (expiresAtMs <= nowMs) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'EXPIRED_MESSAGE',
              message: 'RFQ envelope is expired',
            });
            return;
          }

          const rfqIdLower = msg.envelope.envelopeId.toLowerCase();
          const existingRfq = activeRfqs.get(rfqIdLower);
          if (existingRfq) {
            if (existingRfq.expiresAtMs <= nowMs) {
              activeRfqs.delete(rfqIdLower);
            } else if (
              existingRfq.takerSocket !== ws &&
              existingRfq.takerSocket.readyState === WebSocket.OPEN
            ) {
              sendJson(ws, {
                type: 'relay:error',
                code: 'DUPLICATE_RFQ_ID',
                message: 'RFQ ID is already active on another session',
              });
              return;
            }
          }

          if (!activeRfqs.has(rfqIdLower)) {
            sweepExpired(nowMs);
            if (activeRfqs.size >= maxActiveRfqs) {
              sendJson(ws, {
                type: 'relay:error',
                code: 'RELAY_AT_CAPACITY',
                message: 'Active RFQ store is at capacity',
              });
              return;
            }
          }

          activeRfqs.set(rfqIdLower, {
            takerSocket: ws,
            envelope: msg.envelope,
            expiresAtMs,
          });

          const targetKeyHashes = new Set(
            msg.envelope.recipientKeyHashes.map((h) => h.toLowerCase()),
          );
          const forwardEncoded = JSON.stringify({
            type: 'rfq:broadcast',
            envelope: msg.envelope,
          } satisfies RelayWsMessage);

          for (const target of sessions.values()) {
            if (!target.maker || target.ws.readyState !== WebSocket.OPEN) continue;
            const roomMatch =
              target.maker.supportedRoomIds.length === 0 ||
              target.maker.supportedRoomIds.includes(msg.envelope.roomId);
            if (!roomMatch) continue;
            const keyMatch =
              targetKeyHashes.size === 0 ||
              targetKeyHashes.has(target.maker.kemKeyHash.toLowerCase());
            if (!keyMatch) continue;

            target.ws.send(forwardEncoded);
          }

          emitWiretap('rfq', msg.envelope, nowMs);
          return;
        }

        case 'quote:deliver': {
          let envelopeMeta;
          try {
            envelopeMeta = deserializeEnvelope(msg.envelope);
          } catch (err) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: err instanceof Error ? err.message : 'Invalid quote envelope',
            });
            return;
          }
          if (envelopeMeta.kind !== 'quote') {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: `Expected quote envelope, got ${envelopeMeta.kind}`,
            });
            return;
          }

          const expiresAtMs = computeExpiryMs(
            msg as unknown as Record<string, unknown>,
            msg.envelope,
            rfqQuoteTtlMs,
            nowMs,
          );
          if (expiresAtMs <= nowMs) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'EXPIRED_MESSAGE',
              message: 'Quote envelope is expired',
            });
            return;
          }

          const rfqIdLower = (msg.envelope.rfqId ?? msg.envelope.envelopeId).toLowerCase();
          const rfqRecord = activeRfqs.get(rfqIdLower);
          if (rfqRecord && rfqRecord.expiresAtMs <= nowMs) {
            activeRfqs.delete(rfqIdLower);
            sendJson(ws, {
              type: 'relay:error',
              code: 'EXPIRED_MESSAGE',
              message: 'Referenced RFQ has expired',
            });
            return;
          }

          const targetRecipients = new Set(
            msg.envelope.recipientKeyHashes.map((h) => h.toLowerCase()),
          );
          const recipientSockets = new Set<WebSocket>();
          if (rfqRecord && rfqRecord.takerSocket.readyState === WebSocket.OPEN) {
            recipientSockets.add(rfqRecord.takerSocket);
          }
          for (const candidate of sessions.values()) {
            if (
              candidate.ws.readyState === WebSocket.OPEN &&
              candidate.takerKemKeyHash &&
              targetRecipients.has(candidate.takerKemKeyHash)
            ) {
              recipientSockets.add(candidate.ws);
            }
          }

          const deliverEncoded = JSON.stringify({
            type: 'quote:deliver',
            envelope: msg.envelope,
          } satisfies RelayWsMessage);

          for (const targetWs of recipientSockets) {
            targetWs.send(deliverEncoded);
          }

          emitWiretap('quote', msg.envelope, nowMs);
          return;
        }

        case 'netting:propose': {
          let envelopeMeta;
          try {
            envelopeMeta = deserializeEnvelope(msg.envelope);
          } catch (err) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: err instanceof Error ? err.message : 'Invalid netting proposal envelope',
            });
            return;
          }
          if (envelopeMeta.kind !== 'netting-propose') {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: `Expected netting-propose envelope, got ${envelopeMeta.kind}`,
            });
            return;
          }
          if (msg.envelope.recipientKeyHashes.length === 0) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: 'Netting proposal must target a specific Maker recipient',
            });
            return;
          }

          const expiresAtMs = computeExpiryMs(
            msg as unknown as Record<string, unknown>,
            msg.envelope,
            rfqQuoteTtlMs,
            nowMs,
          );
          if (expiresAtMs <= nowMs) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'EXPIRED_MESSAGE',
              message: 'Netting proposal envelope is expired',
            });
            return;
          }

          const batchIdLower = msg.envelope.envelopeId.toLowerCase();
          const existingProposal = activeNettingProposals.get(batchIdLower);
          if (existingProposal) {
            if (existingProposal.expiresAtMs <= nowMs) {
              activeNettingProposals.delete(batchIdLower);
            } else if (
              existingProposal.takerSocket !== ws &&
              existingProposal.takerSocket.readyState === WebSocket.OPEN
            ) {
              sendJson(ws, {
                type: 'relay:error',
                code: 'DUPLICATE_BATCH_ID',
                message: 'Batch ID is already active on another session',
              });
              return;
            }
          }

          if (!activeNettingProposals.has(batchIdLower)) {
            sweepExpired(nowMs);
            if (activeNettingProposals.size >= maxActiveRfqs) {
              sendJson(ws, {
                type: 'relay:error',
                code: 'RELAY_AT_CAPACITY',
                message: 'Active netting proposal store is at capacity',
              });
              return;
            }
          }

          activeNettingProposals.set(batchIdLower, {
            takerSocket: ws,
            envelope: msg.envelope,
            expiresAtMs,
          });

          const targetKeyHashes = new Set(
            msg.envelope.recipientKeyHashes.map((h) => h.toLowerCase()),
          );
          const forwardEncoded = JSON.stringify({
            type: 'netting:propose',
            envelope: msg.envelope,
          } satisfies RelayWsMessage);

          for (const target of sessions.values()) {
            if (!target.maker || target.ws.readyState !== WebSocket.OPEN) continue;
            const roomMatch =
              target.maker.supportedRoomIds.length === 0 ||
              target.maker.supportedRoomIds.includes(msg.envelope.roomId);
            if (!roomMatch) continue;
            if (!targetKeyHashes.has(target.maker.kemKeyHash.toLowerCase())) continue;
            target.ws.send(forwardEncoded);
          }

          emitWiretap('netting-propose', msg.envelope, nowMs);
          return;
        }

        case 'netting:cosign': {
          let envelopeMeta;
          try {
            envelopeMeta = deserializeEnvelope(msg.envelope);
          } catch (err) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: err instanceof Error ? err.message : 'Invalid netting cosign envelope',
            });
            return;
          }
          if (envelopeMeta.kind !== 'netting-cosign') {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: `Expected netting-cosign envelope, got ${envelopeMeta.kind}`,
            });
            return;
          }
          if (msg.envelope.recipientKeyHashes.length === 0) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'INVALID_ENVELOPE',
              message: 'Netting cosign must target a specific Taker recipient',
            });
            return;
          }

          const expiresAtMs = computeExpiryMs(
            msg as unknown as Record<string, unknown>,
            msg.envelope,
            rfqQuoteTtlMs,
            nowMs,
          );
          if (expiresAtMs <= nowMs) {
            sendJson(ws, {
              type: 'relay:error',
              code: 'EXPIRED_MESSAGE',
              message: 'Netting cosign envelope is expired',
            });
            return;
          }

          const batchIdLower = msg.envelope.envelopeId.toLowerCase();
          const proposalRecord = activeNettingProposals.get(batchIdLower);
          if (proposalRecord && proposalRecord.expiresAtMs <= nowMs) {
            activeNettingProposals.delete(batchIdLower);
            sendJson(ws, {
              type: 'relay:error',
              code: 'EXPIRED_MESSAGE',
              message: 'Referenced netting proposal has expired',
            });
            return;
          }

          const targetRecipients = new Set(
            msg.envelope.recipientKeyHashes.map((h) => h.toLowerCase()),
          );
          const recipientSockets = new Set<WebSocket>();
          if (proposalRecord && proposalRecord.takerSocket.readyState === WebSocket.OPEN) {
            recipientSockets.add(proposalRecord.takerSocket);
          }
          for (const candidate of sessions.values()) {
            if (
              candidate.ws.readyState === WebSocket.OPEN &&
              candidate.takerKemKeyHash &&
              targetRecipients.has(candidate.takerKemKeyHash)
            ) {
              recipientSockets.add(candidate.ws);
            }
          }

          const deliverEncoded = JSON.stringify({
            type: 'netting:cosign',
            envelope: msg.envelope,
          } satisfies RelayWsMessage);
          for (const targetWs of recipientSockets) {
            targetWs.send(deliverEncoded);
          }

          emitWiretap('netting-cosign', msg.envelope, nowMs);
          return;
        }

        default: {
          sendJson(ws, {
            type: 'relay:error',
            code: 'UNSUPPORTED_MESSAGE_TYPE',
            message: `Unsupported message type: ${String((msg as { type: unknown }).type)}`,
          });
        }
      }
    });

    const onDisconnect = () => {
      const existing = sessions.get(ws);
      sessions.delete(ws);
      if (existing?.maker) {
        broadcastDirectory();
      }
    };

    ws.once('close', onDisconnect);
    ws.once('error', onDisconnect);
  });

  const sweepTimer = setInterval(() => {
    sweepExpired();
  }, sweepIntervalMs);
  sweepTimer.unref();

  let server!: HttpServer;
  const boundPort = await new Promise<number>((resolve, reject) => {
    const httpServer = serve(
      {
        fetch: app.fetch,
        port: requestedPort,
        hostname,
      },
      (info) => {
        resolve(info.port);
      },
    ) as HttpServer;

    server = httpServer;

    httpServer.on('upgrade', (req, socket, head) => {
      try {
        const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        if (reqUrl.pathname !== '/ws') {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (upgradedWs) => {
          wss.emit('connection', upgradedWs, req);
        });
      } catch {
        socket.destroy();
      }
    });

    httpServer.once('error', reject);
  });

  const close = async (): Promise<void> => {
    clearInterval(sweepTimer);
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) reject(err);
        else resolve();
      });
    });
  };

  const publicHost = hostname === '0.0.0.0' ? '127.0.0.1' : hostname;

  return {
    app,
    server,
    wss,
    port: boundPort,
    hostname,
    httpUrl: `http://${publicHost}:${boundPort}`,
    wsUrl: `ws://${publicHost}:${boundPort}/ws`,
    close,
  };
}
