import { keccak256, toHex, type Address, type Hex } from 'viem';
import {
  X25519_KEY_LENGTH,
  open,
  seal,
  validateMlkemPublicKey,
  validateX25519PublicKey,
} from '@qorechain/qoreseal';
import { pqSign, pqVerify } from '@qorechain/qoresign';
import { CHAIN_CONFIG, PQC_CONSTANTS, PROTOCOL_CONSTANTS } from './constants.js';
import {
  assertAddress,
  assertBytes32Hex,
  assertEvenHexBytes,
  assertUint256,
  assertUint32,
  assertUint64,
  computeKemKeyHash,
  computePqcKeyHash,
  hashNettedBatch,
  hashQuote,
  parseBigIntDecimal,
} from './hashing.js';
import {
  AuditHashMismatchError,
  EnvelopeValidationError,
  InvalidQuoteSignatureError,
  StaleRoomEpochError,
  type AuditBundlePayload,
  type AuditQuoteRecord,
  type ConsumedQuoteRef,
  type EnvelopeKind,
  type KemRecipient,
  type KemSecretKey,
  type NetDelta,
  type NettedEpochBatch,
  type NettingCosignPayload,
  type NettingEnvelopePayload,
  type NettingProposalPayload,
  type Quote,
  type RfqPayload,
  type SealedEnvelope,
  type SealedQuoteEnvelope,
  type SerializedAuditBundlePayload,
  type SerializedAuditQuoteRecord,
  type SerializedConsumedQuoteRef,
  type SerializedKemRecipient,
  type SerializedNetDelta,
  type SerializedNettedEpochBatch,
  type SerializedNettingCosignPayload,
  type SerializedNettingProposalPayload,
  type SerializedQuote,
  type SerializedRfqPayload,
  type SerializedSealedEnvelope,
  type SettlementMode,
  type VerifiedQuote,
} from './types.js';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

interface SealedQuotePlaintext {
  version: 1;
  quote: SerializedQuote;
  quoteHash: Hex;
  makerSignatureHex: Hex;
  makerPublicKeyHex: Hex;
}

function buildRfqAad(roomId: bigint, roomEpoch: bigint): Uint8Array {
  return utf8Encoder.encode(`qoredark:rfq:v1:${roomId.toString()}:${roomEpoch.toString()}`);
}

function buildQuoteAad(roomId: bigint, roomEpoch: bigint): Uint8Array {
  return utf8Encoder.encode(`qoredark:quote:v1:${roomId.toString()}:${roomEpoch.toString()}`);
}

function buildAuditAad(roomId: bigint, roomEpoch: bigint, auditRefId: Hex): Uint8Array {
  return utf8Encoder.encode(
    `qoredark:audit:v1:${roomId.toString()}:${roomEpoch.toString()}:${auditRefId.toLowerCase()}`,
  );
}

function buildNettingAad(roomId: bigint, roomEpoch: bigint): Uint8Array {
  return utf8Encoder.encode(`qoredark:netting:v1:${roomId.toString()}:${roomEpoch.toString()}`);
}

function parseJsonObject(bytes: Uint8Array, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decoder.decode(bytes));
  } catch (err) {
    throw new EnvelopeValidationError(
      `Malformed JSON in ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new EnvelopeValidationError(`Expected JSON object for ${label}`);
  }
  return parsed as Record<string, unknown>;
}

function dedupeRecipients(recipients: KemRecipient[]): {
  uniqueRecipients: KemRecipient[];
  recipientKeyHashes: Hex[];
} {
  const seenEntries = new Set<string>();
  const seenHashes = new Set<string>();
  const uniqueRecipients: KemRecipient[] = [];
  const recipientKeyHashes: Hex[] = [];

  for (const r of recipients) {
    const mlkemHash = computeKemKeyHash(r);
    const xHex = r.x25519PublicKey ? toHex(r.x25519PublicKey) : '';
    const entryKey = `${mlkemHash}:${xHex}`;
    if (!seenEntries.has(entryKey)) {
      seenEntries.add(entryKey);
      uniqueRecipients.push(r);
    }
    if (!seenHashes.has(mlkemHash)) {
      seenHashes.add(mlkemHash);
      recipientKeyHashes.push(mlkemHash);
    }
  }

  return { uniqueRecipients, recipientKeyHashes };
}

function assertBaseEnvelope(
  envelope: SealedEnvelope,
  expectedKind: EnvelopeKind,
  expectedPurpose: string,
): void {
  if (!envelope || typeof envelope !== 'object') {
    throw new EnvelopeValidationError('Envelope must be an object');
  }
  if (envelope.version !== 1) {
    throw new EnvelopeValidationError(`Unsupported envelope version: ${String(envelope.version)}`);
  }
  if (envelope.kind !== expectedKind) {
    throw new EnvelopeValidationError(
      `Unexpected envelope kind: expected ${expectedKind}, got ${String(envelope.kind)}`,
    );
  }
  if (envelope.chainId !== CHAIN_CONFIG.cosmosChainId) {
    throw new EnvelopeValidationError(
      `Unexpected envelope chainId: expected ${CHAIN_CONFIG.cosmosChainId}, got ${String(envelope.chainId)}`,
    );
  }
  if (envelope.purpose !== expectedPurpose) {
    throw new EnvelopeValidationError(
      `Unexpected envelope purpose: expected ${expectedPurpose}, got ${String(envelope.purpose)}`,
    );
  }
  assertUint256(envelope.roomId, 'envelope.roomId');
  assertUint64(envelope.roomEpoch, 'envelope.roomEpoch');
  assertBytes32Hex(envelope.envelopeId, 'envelope.envelopeId');
}

export function serializeKemRecipient(recipient: KemRecipient): SerializedKemRecipient {
  if (
    !(recipient.mlkemPublicKey instanceof Uint8Array) ||
    recipient.mlkemPublicKey.length !== PQC_CONSTANTS.mlKem1024PublicKeyLength
  ) {
    throw new EnvelopeValidationError(
      `Invalid ML-KEM-1024 public key length: expected ${PQC_CONSTANTS.mlKem1024PublicKeyLength}, got ${recipient.mlkemPublicKey?.length ?? 0}`,
    );
  }
  validateMlkemPublicKey(recipient.mlkemPublicKey);

  let x25519PublicKeyHex: Hex | undefined;
  if (recipient.x25519PublicKey !== undefined) {
    if (
      !(recipient.x25519PublicKey instanceof Uint8Array) ||
      recipient.x25519PublicKey.length !== X25519_KEY_LENGTH
    ) {
      throw new EnvelopeValidationError(
        `Invalid X25519 public key length: expected ${X25519_KEY_LENGTH}, got ${recipient.x25519PublicKey?.length ?? 0}`,
      );
    }
    validateX25519PublicKey(recipient.x25519PublicKey);
    x25519PublicKeyHex = toHex(recipient.x25519PublicKey);
  }

  return x25519PublicKeyHex
    ? { mlkemPublicKeyHex: toHex(recipient.mlkemPublicKey), x25519PublicKeyHex }
    : { mlkemPublicKeyHex: toHex(recipient.mlkemPublicKey) };
}

export function deserializeKemRecipient(raw: SerializedKemRecipient): KemRecipient {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedKemRecipient must be an object');
  }
  const mlkemPublicKey = assertEvenHexBytes(raw.mlkemPublicKeyHex, 'mlkemPublicKeyHex');
  if (mlkemPublicKey.length !== PQC_CONSTANTS.mlKem1024PublicKeyLength) {
    throw new EnvelopeValidationError(
      `Invalid ML-KEM-1024 public key length: expected ${PQC_CONSTANTS.mlKem1024PublicKeyLength}, got ${mlkemPublicKey.length}`,
    );
  }
  validateMlkemPublicKey(mlkemPublicKey);

  if (raw.x25519PublicKeyHex !== undefined) {
    const x25519PublicKey = assertEvenHexBytes(raw.x25519PublicKeyHex, 'x25519PublicKeyHex');
    if (x25519PublicKey.length !== X25519_KEY_LENGTH) {
      throw new EnvelopeValidationError(
        `Invalid X25519 public key length: expected ${X25519_KEY_LENGTH}, got ${x25519PublicKey.length}`,
      );
    }
    validateX25519PublicKey(x25519PublicKey);
    return { mlkemPublicKey, x25519PublicKey };
  }

  return { mlkemPublicKey };
}

export function serializeQuote(quote: Quote): SerializedQuote {
  return {
    rfqId: assertBytes32Hex(quote.rfqId, 'quote.rfqId'),
    roomId: assertUint256(quote.roomId, 'quote.roomId').toString(),
    roomEpoch: assertUint64(quote.roomEpoch, 'quote.roomEpoch').toString(),
    maker: assertAddress(quote.maker, 'quote.maker'),
    taker: assertAddress(quote.taker, 'quote.taker'),
    makerToken: assertAddress(quote.makerToken, 'quote.makerToken'),
    makerAmount: assertUint256(quote.makerAmount, 'quote.makerAmount').toString(),
    takerToken: assertAddress(quote.takerToken, 'quote.takerToken'),
    takerAmount: assertUint256(quote.takerAmount, 'quote.takerAmount').toString(),
    deadline: assertUint64(quote.deadline, 'quote.deadline').toString(),
    nonce: assertUint64(quote.nonce, 'quote.nonce').toString(),
    inventoryGroupId: assertUint64(quote.inventoryGroupId, 'quote.inventoryGroupId').toString(),
  };
}

export function deserializeQuote(raw: SerializedQuote): Quote {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedQuote must be an object');
  }
  return {
    rfqId: assertBytes32Hex(raw.rfqId, 'quote.rfqId'),
    roomId: assertUint256(parseBigIntDecimal(raw.roomId, 'quote.roomId'), 'quote.roomId'),
    roomEpoch: assertUint64(
      parseBigIntDecimal(raw.roomEpoch, 'quote.roomEpoch'),
      'quote.roomEpoch',
    ),
    maker: assertAddress(raw.maker, 'quote.maker'),
    taker: assertAddress(raw.taker, 'quote.taker'),
    makerToken: assertAddress(raw.makerToken, 'quote.makerToken'),
    makerAmount: assertUint256(
      parseBigIntDecimal(raw.makerAmount, 'quote.makerAmount'),
      'quote.makerAmount',
    ),
    takerToken: assertAddress(raw.takerToken, 'quote.takerToken'),
    takerAmount: assertUint256(
      parseBigIntDecimal(raw.takerAmount, 'quote.takerAmount'),
      'quote.takerAmount',
    ),
    deadline: assertUint64(
      parseBigIntDecimal(raw.deadline, 'quote.deadline'),
      'quote.deadline',
    ),
    nonce: assertUint64(parseBigIntDecimal(raw.nonce, 'quote.nonce'), 'quote.nonce'),
    inventoryGroupId: assertUint64(
      parseBigIntDecimal(raw.inventoryGroupId, 'quote.inventoryGroupId'),
      'quote.inventoryGroupId',
    ),
  };
}

export function serializeRfqPayload(rfq: RfqPayload): SerializedRfqPayload {
  const out: SerializedRfqPayload = {
    rfqId: assertBytes32Hex(rfq.rfqId, 'rfq.rfqId'),
    roomId: assertUint256(rfq.roomId, 'rfq.roomId').toString(),
    roomEpoch: assertUint64(rfq.roomEpoch, 'rfq.roomEpoch').toString(),
    taker: assertAddress(rfq.taker, 'rfq.taker'),
    takerToken: assertAddress(rfq.takerToken, 'rfq.takerToken'),
    takerAmount: assertUint256(rfq.takerAmount, 'rfq.takerAmount').toString(),
    makerToken: assertAddress(rfq.makerToken, 'rfq.makerToken'),
    deadline: assertUint64(rfq.deadline, 'rfq.deadline').toString(),
    takerKemRecipient: serializeKemRecipient(rfq.takerKemRecipient),
  };
  if (rfq.createdAt !== undefined) {
    if (!Number.isFinite(rfq.createdAt) || rfq.createdAt < 0) {
      throw new EnvelopeValidationError('Invalid rfq.createdAt timestamp');
    }
    out.createdAt = rfq.createdAt;
  }
  return out;
}

export function deserializeRfqPayload(raw: SerializedRfqPayload): RfqPayload {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedRfqPayload must be an object');
  }
  const out: RfqPayload = {
    rfqId: assertBytes32Hex(raw.rfqId, 'rfq.rfqId'),
    roomId: assertUint256(parseBigIntDecimal(raw.roomId, 'rfq.roomId'), 'rfq.roomId'),
    roomEpoch: assertUint64(
      parseBigIntDecimal(raw.roomEpoch, 'rfq.roomEpoch'),
      'rfq.roomEpoch',
    ),
    taker: assertAddress(raw.taker, 'rfq.taker'),
    takerToken: assertAddress(raw.takerToken, 'rfq.takerToken'),
    takerAmount: assertUint256(
      parseBigIntDecimal(raw.takerAmount, 'rfq.takerAmount'),
      'rfq.takerAmount',
    ),
    makerToken: assertAddress(raw.makerToken, 'rfq.makerToken'),
    deadline: assertUint64(parseBigIntDecimal(raw.deadline, 'rfq.deadline'), 'rfq.deadline'),
    takerKemRecipient: deserializeKemRecipient(raw.takerKemRecipient),
  };
  if (raw.createdAt !== undefined) {
    if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) {
      throw new EnvelopeValidationError('Invalid rfq.createdAt timestamp');
    }
    out.createdAt = raw.createdAt;
  }
  return out;
}

function serializeAuditQuoteRecord(record: AuditQuoteRecord): SerializedAuditQuoteRecord {
  const sigBytes = assertEvenHexBytes(record.makerSignatureHex, 'record.makerSignatureHex');
  if (sigBytes.length !== PQC_CONSTANTS.mlDsa87SignatureLength) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 signature length in audit record: expected ${PQC_CONSTANTS.mlDsa87SignatureLength}, got ${sigBytes.length}`,
    );
  }
  const pkBytes = assertEvenHexBytes(record.makerPublicKeyHex, 'record.makerPublicKeyHex');
  if (pkBytes.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 public key length in audit record: expected ${PQC_CONSTANTS.mlDsa87PublicKeyLength}, got ${pkBytes.length}`,
    );
  }
  return {
    quote: serializeQuote(record.quote),
    quoteHash: assertBytes32Hex(record.quoteHash, 'record.quoteHash'),
    makerSignatureHex: toHex(sigBytes),
    makerPublicKeyHex: toHex(pkBytes),
    selected: Boolean(record.selected),
  };
}

function deserializeAuditQuoteRecord(raw: SerializedAuditQuoteRecord): AuditQuoteRecord {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedAuditQuoteRecord must be an object');
  }
  const sigBytes = assertEvenHexBytes(raw.makerSignatureHex, 'record.makerSignatureHex');
  if (sigBytes.length !== PQC_CONSTANTS.mlDsa87SignatureLength) {
    throw new EnvelopeValidationError('Invalid ML-DSA-87 signature length in audit record');
  }
  const pkBytes = assertEvenHexBytes(raw.makerPublicKeyHex, 'record.makerPublicKeyHex');
  if (pkBytes.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength) {
    throw new EnvelopeValidationError('Invalid ML-DSA-87 public key length in audit record');
  }
  if (typeof raw.selected !== 'boolean') {
    throw new EnvelopeValidationError('Audit record selected flag must be boolean');
  }
  return {
    quote: deserializeQuote(raw.quote),
    quoteHash: assertBytes32Hex(raw.quoteHash, 'record.quoteHash'),
    makerSignatureHex: toHex(sigBytes),
    makerPublicKeyHex: toHex(pkBytes),
    selected: raw.selected,
  };
}

export function serializeNetDelta(delta: NetDelta): SerializedNetDelta {
  return {
    token: assertAddress(delta.token, 'delta.token'),
    from: assertAddress(delta.from, 'delta.from'),
    to: assertAddress(delta.to, 'delta.to'),
    amount: assertUint256(delta.amount, 'delta.amount').toString(),
  };
}

export function deserializeNetDelta(raw: SerializedNetDelta): NetDelta {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedNetDelta must be an object');
  }
  return {
    token: assertAddress(raw.token, 'delta.token'),
    from: assertAddress(raw.from, 'delta.from'),
    to: assertAddress(raw.to, 'delta.to'),
    amount: assertUint256(parseBigIntDecimal(raw.amount, 'delta.amount'), 'delta.amount'),
  };
}

export function serializeConsumedQuoteRef(ref: ConsumedQuoteRef): SerializedConsumedQuoteRef {
  return {
    maker: assertAddress(ref.maker, 'consumedQuoteRef.maker'),
    nonce: assertUint64(ref.nonce, 'consumedQuoteRef.nonce').toString(),
    inventoryGroupId: assertUint64(
      ref.inventoryGroupId,
      'consumedQuoteRef.inventoryGroupId',
    ).toString(),
  };
}

export function deserializeConsumedQuoteRef(raw: SerializedConsumedQuoteRef): ConsumedQuoteRef {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedConsumedQuoteRef must be an object');
  }
  return {
    maker: assertAddress(raw.maker, 'consumedQuoteRef.maker'),
    nonce: assertUint64(
      parseBigIntDecimal(raw.nonce, 'consumedQuoteRef.nonce'),
      'consumedQuoteRef.nonce',
    ),
    inventoryGroupId: assertUint64(
      parseBigIntDecimal(raw.inventoryGroupId, 'consumedQuoteRef.inventoryGroupId'),
      'consumedQuoteRef.inventoryGroupId',
    ),
  };
}

export function serializeNettedBatch(batch: NettedEpochBatch): SerializedNettedEpochBatch {
  if (!Array.isArray(batch.deltas)) {
    throw new EnvelopeValidationError('batch.deltas must be an array');
  }
  if (!Array.isArray(batch.consumedQuotes)) {
    throw new EnvelopeValidationError('batch.consumedQuotes must be an array');
  }
  return {
    batchId: assertBytes32Hex(batch.batchId, 'batch.batchId'),
    roomId: assertUint256(batch.roomId, 'batch.roomId').toString(),
    roomEpoch: assertUint64(batch.roomEpoch, 'batch.roomEpoch').toString(),
    partyA: assertAddress(batch.partyA, 'batch.partyA'),
    partyB: assertAddress(batch.partyB, 'batch.partyB'),
    deadline: assertUint64(batch.deadline, 'batch.deadline').toString(),
    nonce: assertUint64(batch.nonce, 'batch.nonce').toString(),
    fillCount: assertUint32(batch.fillCount, 'batch.fillCount'),
    auditBundleHash: assertBytes32Hex(batch.auditBundleHash, 'batch.auditBundleHash'),
    deltas: batch.deltas.map(serializeNetDelta),
    consumedQuotes: batch.consumedQuotes.map(serializeConsumedQuoteRef),
  };
}

export function deserializeNettedBatch(raw: SerializedNettedEpochBatch): NettedEpochBatch {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedNettedEpochBatch must be an object');
  }
  if (!Array.isArray(raw.deltas)) {
    throw new EnvelopeValidationError('batch.deltas must be an array');
  }
  if (!Array.isArray(raw.consumedQuotes)) {
    throw new EnvelopeValidationError('batch.consumedQuotes must be an array');
  }
  return {
    batchId: assertBytes32Hex(raw.batchId, 'batch.batchId'),
    roomId: assertUint256(parseBigIntDecimal(raw.roomId, 'batch.roomId'), 'batch.roomId'),
    roomEpoch: assertUint64(
      parseBigIntDecimal(raw.roomEpoch, 'batch.roomEpoch'),
      'batch.roomEpoch',
    ),
    partyA: assertAddress(raw.partyA, 'batch.partyA'),
    partyB: assertAddress(raw.partyB, 'batch.partyB'),
    deadline: assertUint64(parseBigIntDecimal(raw.deadline, 'batch.deadline'), 'batch.deadline'),
    nonce: assertUint64(parseBigIntDecimal(raw.nonce, 'batch.nonce'), 'batch.nonce'),
    fillCount: assertUint32(raw.fillCount, 'batch.fillCount'),
    auditBundleHash: assertBytes32Hex(raw.auditBundleHash, 'batch.auditBundleHash'),
    deltas: raw.deltas.map(deserializeNetDelta),
    consumedQuotes: raw.consumedQuotes.map(deserializeConsumedQuoteRef),
  };
}

export function serializeAuditBundle(bundle: AuditBundlePayload): SerializedAuditBundlePayload {
  if (bundle.version !== 1) {
    throw new EnvelopeValidationError(`Unsupported audit bundle version: ${String(bundle.version)}`);
  }
  if (!Array.isArray(bundle.allQuotes)) {
    throw new EnvelopeValidationError('Audit bundle allQuotes must be an array');
  }
  if (!Number.isFinite(bundle.createdAt) || bundle.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid audit bundle createdAt timestamp');
  }

  const out: SerializedAuditBundlePayload = {
    version: 1,
    rfq: serializeRfqPayload(bundle.rfq),
    allQuotes: bundle.allQuotes.map(serializeAuditQuoteRecord),
    winningQuoteHash: assertBytes32Hex(bundle.winningQuoteHash, 'bundle.winningQuoteHash'),
    createdAt: bundle.createdAt,
  };
  if (bundle.settlementMode !== undefined) {
    if (
      bundle.settlementMode !== 'instant' &&
      bundle.settlementMode !== 'tranche' &&
      bundle.settlementMode !== 'netted'
    ) {
      throw new EnvelopeValidationError(
        `Invalid settlementMode: ${String(bundle.settlementMode)}`,
      );
    }
    out.settlementMode = bundle.settlementMode;
  }
  if (bundle.tradeId !== undefined) {
    out.tradeId = assertBytes32Hex(bundle.tradeId, 'bundle.tradeId');
  }
  if (bundle.nettedBatch !== undefined) {
    out.nettedBatch = serializeNettedBatch(bundle.nettedBatch);
  }
  return out;
}

export function deserializeAuditBundle(raw: SerializedAuditBundlePayload): AuditBundlePayload {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedAuditBundlePayload must be an object');
  }
  if (raw.version !== 1) {
    throw new EnvelopeValidationError(`Unsupported audit bundle version: ${String(raw.version)}`);
  }
  if (!Array.isArray(raw.allQuotes)) {
    throw new EnvelopeValidationError('Audit bundle allQuotes must be an array');
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid audit bundle createdAt timestamp');
  }

  const out: AuditBundlePayload = {
    version: 1,
    rfq: deserializeRfqPayload(raw.rfq),
    allQuotes: raw.allQuotes.map(deserializeAuditQuoteRecord),
    winningQuoteHash: assertBytes32Hex(raw.winningQuoteHash, 'bundle.winningQuoteHash'),
    createdAt: raw.createdAt,
  };
  if (raw.settlementMode !== undefined) {
    const mode: SettlementMode = raw.settlementMode;
    if (mode !== 'instant' && mode !== 'tranche' && mode !== 'netted') {
      throw new EnvelopeValidationError(`Invalid settlementMode: ${String(mode)}`);
    }
    out.settlementMode = mode;
  }
  if (raw.tradeId !== undefined) {
    out.tradeId = assertBytes32Hex(raw.tradeId, 'bundle.tradeId');
  }
  if (raw.nettedBatch !== undefined) {
    out.nettedBatch = deserializeNettedBatch(raw.nettedBatch);
  }
  return out;
}

export function serializeEnvelope(
  envelope: SealedEnvelope | SealedQuoteEnvelope,
): SerializedSealedEnvelope {
  const out: SerializedSealedEnvelope = {
    version: 1,
    kind: envelope.kind,
    chainId: envelope.chainId,
    purpose: envelope.purpose,
    roomId: assertUint256(envelope.roomId, 'envelope.roomId').toString(),
    roomEpoch: assertUint64(envelope.roomEpoch, 'envelope.roomEpoch').toString(),
    envelopeId: assertBytes32Hex(envelope.envelopeId, 'envelope.envelopeId'),
    recipientKeyHashes: envelope.recipientKeyHashes.map((h, i) =>
      assertBytes32Hex(h, `envelope.recipientKeyHashes[${i}]`),
    ),
    ciphertextHex: toHex(assertEvenHexBytes(envelope.ciphertextHex, 'envelope.ciphertextHex')),
    createdAt: envelope.createdAt,
  };
  if (envelope.kind === 'quote') {
    const maybeQuote = envelope as SealedEnvelope & { rfqId?: Hex };
    out.rfqId = assertBytes32Hex(maybeQuote.rfqId ?? envelope.envelopeId, 'envelope.rfqId');
  }
  return out;
}

export function deserializeEnvelope(raw: SerializedSealedEnvelope): SealedEnvelope {
  if (!raw || typeof raw !== 'object') {
    throw new EnvelopeValidationError('SerializedSealedEnvelope must be an object');
  }
  if (raw.version !== 1) {
    throw new EnvelopeValidationError(`Unsupported envelope version: ${String(raw.version)}`);
  }
  if (
    raw.kind !== 'rfq' &&
    raw.kind !== 'quote' &&
    raw.kind !== 'audit' &&
    raw.kind !== 'netting-propose' &&
    raw.kind !== 'netting-cosign'
  ) {
    throw new EnvelopeValidationError(`Invalid envelope kind: ${String(raw.kind)}`);
  }
  if (typeof raw.chainId !== 'string' || raw.chainId.length === 0) {
    throw new EnvelopeValidationError('Invalid envelope chainId');
  }
  if (typeof raw.purpose !== 'string' || raw.purpose.length === 0) {
    throw new EnvelopeValidationError('Invalid envelope purpose');
  }
  if (!Array.isArray(raw.recipientKeyHashes)) {
    throw new EnvelopeValidationError('recipientKeyHashes must be an array');
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid envelope createdAt timestamp');
  }

  const base: SealedEnvelope = {
    version: 1,
    kind: raw.kind,
    chainId: raw.chainId,
    purpose: raw.purpose,
    roomId: assertUint256(parseBigIntDecimal(raw.roomId, 'envelope.roomId'), 'envelope.roomId'),
    roomEpoch: assertUint64(
      parseBigIntDecimal(raw.roomEpoch, 'envelope.roomEpoch'),
      'envelope.roomEpoch',
    ),
    envelopeId: assertBytes32Hex(raw.envelopeId, 'envelope.envelopeId'),
    recipientKeyHashes: raw.recipientKeyHashes.map((h, i) =>
      assertBytes32Hex(h, `envelope.recipientKeyHashes[${i}]`),
    ),
    ciphertextHex: toHex(assertEvenHexBytes(raw.ciphertextHex, 'envelope.ciphertextHex')),
    createdAt: raw.createdAt,
  };

  if (raw.kind === 'quote') {
    const rfqId = assertBytes32Hex(raw.rfqId ?? base.envelopeId, 'envelope.rfqId');
    if (rfqId !== base.envelopeId) {
      throw new EnvelopeValidationError('Quote envelope rfqId does not match envelopeId');
    }
    const quoteEnvelope: SealedQuoteEnvelope = { ...base, kind: 'quote', rfqId };
    return quoteEnvelope;
  }

  return base;
}

export function deserializeQuoteEnvelope(raw: SerializedSealedEnvelope): SealedQuoteEnvelope {
  const env = deserializeEnvelope(raw);
  if (env.kind !== 'quote') {
    throw new EnvelopeValidationError(`Expected quote envelope, got ${env.kind}`);
  }
  return env as SealedQuoteEnvelope;
}

/**
 * Seals an RFQ payload to multiple Maker KEM recipients (plus optional Room Auditor)
 * using hybrid ML-KEM-1024 + X25519 + AES-256-GCM with `roomId` and `roomEpoch` bound in AAD.
 */
export async function sealRfqEnvelope(
  payload: RfqPayload,
  recipients: KemRecipient[],
  auditor?: KemRecipient,
): Promise<SealedEnvelope> {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new EnvelopeValidationError('At least one Maker recipient is required to seal an RFQ');
  }

  const serializedPayload = serializeRfqPayload(payload);
  const allRecipients = auditor ? [...recipients, auditor] : [...recipients];
  const { uniqueRecipients, recipientKeyHashes } = dedupeRecipients(allRecipients);

  const plaintext = utf8Encoder.encode(JSON.stringify(serializedPayload));
  const envelopeBytes = seal({
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.rfqSealPurpose,
    recipients: uniqueRecipients,
    plaintext,
    aad: buildRfqAad(payload.roomId, payload.roomEpoch),
    mode: 'hybrid',
  });

  return {
    version: 1,
    kind: 'rfq',
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.rfqSealPurpose,
    roomId: payload.roomId,
    roomEpoch: payload.roomEpoch,
    envelopeId: serializedPayload.rfqId,
    recipientKeyHashes,
    ciphertextHex: toHex(envelopeBytes),
    createdAt: payload.createdAt ?? Math.floor(Date.now() / 1000),
  };
}

/**
 * Unseals an RFQ envelope using a recipient's ML-KEM-1024 + X25519 keypair.
 * Rejects stale `roomEpoch` with `StaleRoomEpochError` BEFORE attempting decryption.
 */
export async function unsealRfqEnvelope(
  envelope: SealedEnvelope,
  keys: KemSecretKey,
  expectedRoomEpoch?: bigint,
): Promise<RfqPayload> {
  assertBaseEnvelope(envelope, 'rfq', PROTOCOL_CONSTANTS.rfqSealPurpose);

  if (expectedRoomEpoch !== undefined && envelope.roomEpoch !== expectedRoomEpoch) {
    throw new StaleRoomEpochError(expectedRoomEpoch, envelope.roomEpoch);
  }

  const ciphertextBytes = assertEvenHexBytes(envelope.ciphertextHex, 'envelope.ciphertextHex');
  const plaintextBytes = open({
    chainId: envelope.chainId,
    purpose: envelope.purpose,
    envelope: ciphertextBytes,
    keys,
    aad: buildRfqAad(envelope.roomId, envelope.roomEpoch),
  });

  const parsed = parseJsonObject(plaintextBytes, 'rfqEnvelope');
  const rfq = deserializeRfqPayload(parsed as unknown as SerializedRfqPayload);

  if (rfq.roomId !== envelope.roomId || rfq.roomEpoch !== envelope.roomEpoch) {
    throw new EnvelopeValidationError(
      'Decrypted RFQ roomId/roomEpoch does not match authenticated envelope metadata',
    );
  }
  if (rfq.rfqId.toLowerCase() !== envelope.envelopeId.toLowerCase()) {
    throw new EnvelopeValidationError('Decrypted RFQ rfqId does not match envelopeId');
  }

  return rfq;
}

/**
 * Signs `hashQuote(chainId, contractAddr, quote)` using Maker's ML-DSA-87 secret key
 * and seals the quote + signature + public key strictly to the Taker (+ optional Auditor).
 */
export async function signAndSealQuote(
  quote: Quote,
  chainId: number | bigint,
  contractAddr: Address | Hex,
  makerMlDsaSecretKey: Uint8Array,
  makerMlDsaPublicKey: Uint8Array,
  takerKemRecipient: KemRecipient,
  auditor?: KemRecipient,
): Promise<SealedQuoteEnvelope> {
  if (
    !(makerMlDsaSecretKey instanceof Uint8Array) ||
    makerMlDsaSecretKey.length !== PQC_CONSTANTS.mlDsa87SecretKeyLength
  ) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 secret key length: expected ${PQC_CONSTANTS.mlDsa87SecretKeyLength}, got ${makerMlDsaSecretKey?.length ?? 0}`,
    );
  }
  if (
    !(makerMlDsaPublicKey instanceof Uint8Array) ||
    makerMlDsaPublicKey.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength
  ) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 public key length: expected ${PQC_CONSTANTS.mlDsa87PublicKeyLength}, got ${makerMlDsaPublicKey?.length ?? 0}`,
    );
  }

  const serializedQuote = serializeQuote(quote);
  const normalizedQuote = deserializeQuote(serializedQuote);
  const quoteDigest = hashQuote(chainId, contractAddr, normalizedQuote);
  const digestBytes = assertEvenHexBytes(quoteDigest, 'quoteHash');

  const signature = pqSign(makerMlDsaSecretKey, digestBytes);
  if (
    signature.length !== PQC_CONSTANTS.mlDsa87SignatureLength ||
    !pqVerify(makerMlDsaPublicKey, digestBytes, signature)
  ) {
    throw new InvalidQuoteSignatureError(
      quoteDigest,
      'ML-DSA-87 public key does not verify produced signature',
    );
  }

  const innerPayload: SealedQuotePlaintext = {
    version: 1,
    quote: serializedQuote,
    quoteHash: quoteDigest,
    makerSignatureHex: toHex(signature),
    makerPublicKeyHex: toHex(makerMlDsaPublicKey),
  };

  const recipientsList = auditor ? [takerKemRecipient, auditor] : [takerKemRecipient];
  const { uniqueRecipients, recipientKeyHashes } = dedupeRecipients(recipientsList);

  const envelopeBytes = seal({
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.quoteSealPurpose,
    recipients: uniqueRecipients,
    plaintext: utf8Encoder.encode(JSON.stringify(innerPayload)),
    aad: buildQuoteAad(normalizedQuote.roomId, normalizedQuote.roomEpoch),
    mode: 'hybrid',
  });

  return {
    version: 1,
    kind: 'quote',
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.quoteSealPurpose,
    roomId: normalizedQuote.roomId,
    roomEpoch: normalizedQuote.roomEpoch,
    envelopeId: normalizedQuote.rfqId,
    rfqId: normalizedQuote.rfqId,
    recipientKeyHashes,
    ciphertextHex: toHex(envelopeBytes),
    createdAt: Math.floor(Date.now() / 1000),
  };
}

/**
 * Unseals a blind Maker quote envelope for the Taker (or Auditor), verifies room epoch & AAD,
 * recomputes canonical `hashQuote`, and enforces valid ML-DSA-87 signature verification.
 */
export async function unsealAndVerifyQuote(
  envelope: SealedQuoteEnvelope,
  keys: KemSecretKey,
  chainId: number | bigint,
  contractAddr: Address | Hex,
  expectedRoomEpoch?: bigint,
): Promise<VerifiedQuote> {
  assertBaseEnvelope(envelope, 'quote', PROTOCOL_CONSTANTS.quoteSealPurpose);
  const expectedRfqId = assertBytes32Hex(envelope.rfqId, 'envelope.rfqId');
  if (expectedRfqId !== envelope.envelopeId.toLowerCase()) {
    throw new EnvelopeValidationError('Quote envelope rfqId does not match envelopeId');
  }

  if (expectedRoomEpoch !== undefined && envelope.roomEpoch !== expectedRoomEpoch) {
    throw new StaleRoomEpochError(expectedRoomEpoch, envelope.roomEpoch);
  }

  const ciphertextBytes = assertEvenHexBytes(envelope.ciphertextHex, 'envelope.ciphertextHex');
  const plaintextBytes = open({
    chainId: envelope.chainId,
    purpose: envelope.purpose,
    envelope: ciphertextBytes,
    keys,
    aad: buildQuoteAad(envelope.roomId, envelope.roomEpoch),
  });

  const parsed = parseJsonObject(plaintextBytes, 'quoteEnvelope');
  if (parsed.version !== 1) {
    throw new EnvelopeValidationError(
      `Unsupported sealed quote payload version: ${String(parsed.version)}`,
    );
  }

  const quote = deserializeQuote(parsed.quote as SerializedQuote);
  if (quote.roomId !== envelope.roomId || quote.roomEpoch !== envelope.roomEpoch) {
    throw new EnvelopeValidationError(
      'Decrypted quote roomId/roomEpoch does not match authenticated envelope metadata',
    );
  }
  if (quote.rfqId.toLowerCase() !== expectedRfqId) {
    throw new EnvelopeValidationError('Decrypted quote rfqId does not match envelope rfqId');
  }

  const payloadQuoteHash = assertBytes32Hex(parsed.quoteHash, 'quotePayload.quoteHash');
  const recomputedQuoteHash = hashQuote(chainId, contractAddr, quote);
  if (payloadQuoteHash !== recomputedQuoteHash.toLowerCase()) {
    throw new EnvelopeValidationError(
      `Quote domain hash mismatch: payload committed to ${payloadQuoteHash}, expected ${recomputedQuoteHash}`,
    );
  }

  const makerSignature = assertEvenHexBytes(
    parsed.makerSignatureHex,
    'quotePayload.makerSignatureHex',
  );
  if (makerSignature.length !== PQC_CONSTANTS.mlDsa87SignatureLength) {
    throw new InvalidQuoteSignatureError(
      recomputedQuoteHash,
      `invalid signature length ${makerSignature.length}`,
    );
  }

  const makerPublicKey = assertEvenHexBytes(
    parsed.makerPublicKeyHex,
    'quotePayload.makerPublicKeyHex',
  );
  if (makerPublicKey.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength) {
    throw new InvalidQuoteSignatureError(
      recomputedQuoteHash,
      `invalid public key length ${makerPublicKey.length}`,
    );
  }

  const digestBytes = assertEvenHexBytes(recomputedQuoteHash, 'recomputedQuoteHash');
  if (!pqVerify(makerPublicKey, digestBytes, makerSignature)) {
    throw new InvalidQuoteSignatureError(recomputedQuoteHash);
  }

  return {
    quote,
    quoteHash: recomputedQuoteHash,
    makerSignature,
    makerSignatureHex: toHex(makerSignature),
    makerPublicKey,
    makerPublicKeyHex: toHex(makerPublicKey),
    makerPqcKeyHash: computePqcKeyHash(makerPublicKey),
  };
}

/**
 * Seals a full Best-Execution Audit Bundle (`rfq`, `allQuotes`, `winningQuoteHash`) to the Room Auditor's
 * KEM key and computes `bundleHash = keccak256(rawQoreSealEnvelopeBytes)` for on-chain anchoring.
 */
export async function buildAndSealAuditBundle(
  bundle: AuditBundlePayload,
  auditorKemRecipient: KemRecipient,
): Promise<{ envelope: SealedEnvelope; bundleHash: Hex }> {
  const serialized = serializeAuditBundle(bundle);
  const auditRefId = serialized.tradeId ?? serialized.rfq.rfqId;

  const envelopeBytes = seal({
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.auditSealPurpose,
    recipients: [auditorKemRecipient],
    plaintext: utf8Encoder.encode(JSON.stringify(serialized)),
    aad: buildAuditAad(bundle.rfq.roomId, bundle.rfq.roomEpoch, auditRefId),
    mode: 'hybrid',
  });

  const bundleHash = keccak256(envelopeBytes);

  return {
    envelope: {
      version: 1,
      kind: 'audit',
      chainId: CHAIN_CONFIG.cosmosChainId,
      purpose: PROTOCOL_CONSTANTS.auditSealPurpose,
      roomId: bundle.rfq.roomId,
      roomEpoch: bundle.rfq.roomEpoch,
      envelopeId: auditRefId,
      recipientKeyHashes: [computeKemKeyHash(auditorKemRecipient)],
      ciphertextHex: toHex(envelopeBytes),
      createdAt: bundle.createdAt,
    },
    bundleHash,
  };
}

/**
 * Verifies exact `keccak256(envelopeBytes) == onchainHash` BEFORE attempting decryption,
 * throwing `AuditHashMismatchError` on any mismatch, then unseals with the Auditor's keys.
 */
export async function verifyAndUnsealAuditBundle(
  envelope: SealedEnvelope,
  onchainHash: Hex,
  auditorKeys: KemSecretKey,
): Promise<AuditBundlePayload> {
  assertBaseEnvelope(envelope, 'audit', PROTOCOL_CONSTANTS.auditSealPurpose);
  const expectedHash = assertBytes32Hex(onchainHash, 'onchainHash');
  const ciphertextBytes = assertEvenHexBytes(envelope.ciphertextHex, 'envelope.ciphertextHex');

  const actualHash = keccak256(ciphertextBytes);
  if (actualHash.toLowerCase() !== expectedHash) {
    throw new AuditHashMismatchError(expectedHash, actualHash);
  }

  const plaintextBytes = open({
    chainId: envelope.chainId,
    purpose: envelope.purpose,
    envelope: ciphertextBytes,
    keys: auditorKeys,
    aad: buildAuditAad(envelope.roomId, envelope.roomEpoch, envelope.envelopeId),
  });

  const parsed = parseJsonObject(plaintextBytes, 'auditBundleEnvelope');
  const bundle = deserializeAuditBundle(parsed as unknown as SerializedAuditBundlePayload);

  if (bundle.rfq.roomId !== envelope.roomId || bundle.rfq.roomEpoch !== envelope.roomEpoch) {
    throw new EnvelopeValidationError(
      'Decrypted audit bundle roomId/roomEpoch does not match authenticated envelope metadata',
    );
  }
  const expectedRef = (bundle.tradeId ?? bundle.rfq.rfqId).toLowerCase();
  if (expectedRef !== envelope.envelopeId.toLowerCase()) {
    throw new EnvelopeValidationError(
      'Decrypted audit bundle trade/rfq reference does not match envelopeId',
    );
  }

  return bundle;
}

function assertMlDsa87KeyPair(secretKey: Uint8Array, publicKey: Uint8Array): void {
  if (
    !(secretKey instanceof Uint8Array) ||
    secretKey.length !== PQC_CONSTANTS.mlDsa87SecretKeyLength
  ) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 secret key length: expected ${PQC_CONSTANTS.mlDsa87SecretKeyLength}, got ${secretKey?.length ?? 0}`,
    );
  }
  if (
    !(publicKey instanceof Uint8Array) ||
    publicKey.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength
  ) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 public key length: expected ${PQC_CONSTANTS.mlDsa87PublicKeyLength}, got ${publicKey?.length ?? 0}`,
    );
  }
}

/**
 * Signs `hashNettedBatch(chainId, contractAddr, batch)` with a party's `ML-DSA-87` secret key.
 */
export function signNettedBatch(
  batch: NettedEpochBatch,
  chainId: number | bigint,
  contractAddr: Address | Hex,
  secretKey: Uint8Array,
  publicKey: Uint8Array,
): {
  batchHash: Hex;
  signature: Uint8Array;
  signatureHex: Hex;
  publicKeyHex: Hex;
  pqcKeyHash: Hex;
} {
  assertMlDsa87KeyPair(secretKey, publicKey);
  const normalizedBatch = deserializeNettedBatch(serializeNettedBatch(batch));
  const batchHash = hashNettedBatch(chainId, contractAddr, normalizedBatch);
  const digestBytes = assertEvenHexBytes(batchHash, 'batchHash');

  const signature = pqSign(secretKey, digestBytes);
  if (
    signature.length !== PQC_CONSTANTS.mlDsa87SignatureLength ||
    !pqVerify(publicKey, digestBytes, signature)
  ) {
    throw new InvalidQuoteSignatureError(
      batchHash,
      'ML-DSA-87 public key does not verify produced netted batch signature',
    );
  }

  return {
    batchHash,
    signature,
    signatureHex: toHex(signature),
    publicKeyHex: toHex(publicKey),
    pqcKeyHash: computePqcKeyHash(publicKey),
  };
}

/**
 * Verifies an `ML-DSA-87` signature over `hashNettedBatch(chainId, contractAddr, batch)`.
 */
export function verifyNettedBatchSignature(
  batch: NettedEpochBatch,
  chainId: number | bigint,
  contractAddr: Address | Hex,
  signatureHex: Hex | Uint8Array,
  publicKeyHex: Hex | Uint8Array,
): boolean {
  const normalizedBatch = deserializeNettedBatch(serializeNettedBatch(batch));
  const batchHash = hashNettedBatch(chainId, contractAddr, normalizedBatch);
  const digestBytes = assertEvenHexBytes(batchHash, 'batchHash');

  const sigBytes =
    signatureHex instanceof Uint8Array
      ? signatureHex
      : assertEvenHexBytes(signatureHex, 'signatureHex');
  const pkBytes =
    publicKeyHex instanceof Uint8Array
      ? publicKeyHex
      : assertEvenHexBytes(publicKeyHex, 'publicKeyHex');

  if (
    sigBytes.length !== PQC_CONSTANTS.mlDsa87SignatureLength ||
    pkBytes.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength
  ) {
    return false;
  }

  return pqVerify(pkBytes, digestBytes, sigBytes);
}

function serializeNettingProposal(
  payload: NettingProposalPayload,
): SerializedNettingProposalPayload {
  if (payload.version !== 1 || payload.kind !== 'netting-propose') {
    throw new EnvelopeValidationError('Invalid NettingProposalPayload version or kind');
  }
  if (!Array.isArray(payload.quotes)) {
    throw new EnvelopeValidationError('NettingProposalPayload quotes must be an array');
  }
  if (!Number.isFinite(payload.createdAt) || payload.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid NettingProposalPayload createdAt');
  }
  return {
    version: 1,
    kind: 'netting-propose',
    batch: serializeNettedBatch(payload.batch),
    quotes: payload.quotes.map(serializeAuditQuoteRecord),
    takerKemRecipient: serializeKemRecipient(payload.takerKemRecipient),
    createdAt: payload.createdAt,
  };
}

function deserializeNettingProposal(
  raw: SerializedNettingProposalPayload,
): NettingProposalPayload {
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || raw.kind !== 'netting-propose') {
    throw new EnvelopeValidationError('Invalid SerializedNettingProposalPayload');
  }
  if (!Array.isArray(raw.quotes)) {
    throw new EnvelopeValidationError('Netting proposal quotes must be an array');
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid NettingProposalPayload createdAt');
  }
  return {
    version: 1,
    kind: 'netting-propose',
    batch: deserializeNettedBatch(raw.batch),
    quotes: raw.quotes.map(deserializeAuditQuoteRecord),
    takerKemRecipient: deserializeKemRecipient(raw.takerKemRecipient),
    createdAt: raw.createdAt,
  };
}

function serializeNettingCosign(payload: NettingCosignPayload): SerializedNettingCosignPayload {
  if (payload.version !== 1 || payload.kind !== 'netting-cosign') {
    throw new EnvelopeValidationError('Invalid NettingCosignPayload version or kind');
  }
  const sigBytes = assertEvenHexBytes(payload.makerSignatureHex, 'cosign.makerSignatureHex');
  if (sigBytes.length !== PQC_CONSTANTS.mlDsa87SignatureLength) {
    throw new EnvelopeValidationError('Invalid ML-DSA-87 signature length in netting cosign');
  }
  const pkBytes = assertEvenHexBytes(payload.makerPublicKeyHex, 'cosign.makerPublicKeyHex');
  if (pkBytes.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength) {
    throw new EnvelopeValidationError('Invalid ML-DSA-87 public key length in netting cosign');
  }
  if (!Number.isFinite(payload.createdAt) || payload.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid NettingCosignPayload createdAt');
  }
  return {
    version: 1,
    kind: 'netting-cosign',
    batchId: assertBytes32Hex(payload.batchId, 'cosign.batchId'),
    roomId: assertUint256(payload.roomId, 'cosign.roomId').toString(),
    roomEpoch: assertUint64(payload.roomEpoch, 'cosign.roomEpoch').toString(),
    batchHash: assertBytes32Hex(payload.batchHash, 'cosign.batchHash'),
    partyA: assertAddress(payload.partyA, 'cosign.partyA'),
    partyB: assertAddress(payload.partyB, 'cosign.partyB'),
    makerSignatureHex: toHex(sigBytes),
    makerPublicKeyHex: toHex(pkBytes),
    createdAt: payload.createdAt,
  };
}

function deserializeNettingCosign(raw: SerializedNettingCosignPayload): NettingCosignPayload {
  if (!raw || typeof raw !== 'object' || raw.version !== 1 || raw.kind !== 'netting-cosign') {
    throw new EnvelopeValidationError('Invalid SerializedNettingCosignPayload');
  }
  const sigBytes = assertEvenHexBytes(raw.makerSignatureHex, 'cosign.makerSignatureHex');
  if (sigBytes.length !== PQC_CONSTANTS.mlDsa87SignatureLength) {
    throw new EnvelopeValidationError('Invalid ML-DSA-87 signature length in netting cosign');
  }
  const pkBytes = assertEvenHexBytes(raw.makerPublicKeyHex, 'cosign.makerPublicKeyHex');
  if (pkBytes.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength) {
    throw new EnvelopeValidationError('Invalid ML-DSA-87 public key length in netting cosign');
  }
  if (typeof raw.createdAt !== 'number' || !Number.isFinite(raw.createdAt) || raw.createdAt < 0) {
    throw new EnvelopeValidationError('Invalid NettingCosignPayload createdAt');
  }
  return {
    version: 1,
    kind: 'netting-cosign',
    batchId: assertBytes32Hex(raw.batchId, 'cosign.batchId'),
    roomId: assertUint256(parseBigIntDecimal(raw.roomId, 'cosign.roomId'), 'cosign.roomId'),
    roomEpoch: assertUint64(
      parseBigIntDecimal(raw.roomEpoch, 'cosign.roomEpoch'),
      'cosign.roomEpoch',
    ),
    batchHash: assertBytes32Hex(raw.batchHash, 'cosign.batchHash'),
    partyA: assertAddress(raw.partyA, 'cosign.partyA'),
    partyB: assertAddress(raw.partyB, 'cosign.partyB'),
    makerSignatureHex: toHex(sigBytes),
    makerPublicKeyHex: toHex(pkBytes),
    createdAt: raw.createdAt,
  };
}

/**
 * Seals a bilateral netting proposal (`netting-propose`) or Maker co-signature (`netting-cosign`)
 * using hybrid QoreSeal (ML-KEM-1024 + X25519 + AES-256-GCM) with `qoredark:netting:v1:${roomId}:${roomEpoch}` AAD.
 */
export async function sealNettingEnvelope(
  payload: NettingEnvelopePayload,
  recipients: KemRecipient[],
  auditor?: KemRecipient,
): Promise<SealedEnvelope> {
  if (!Array.isArray(recipients) || recipients.length === 0) {
    throw new EnvelopeValidationError('At least one recipient is required to seal a netting envelope');
  }

  let roomId: bigint;
  let roomEpoch: bigint;
  let batchId: Hex;
  let serialized: SerializedNettingProposalPayload | SerializedNettingCosignPayload;

  if (payload.kind === 'netting-propose') {
    serialized = serializeNettingProposal(payload);
    roomId = payload.batch.roomId;
    roomEpoch = payload.batch.roomEpoch;
    batchId = serialized.batch.batchId;
  } else if (payload.kind === 'netting-cosign') {
    serialized = serializeNettingCosign(payload);
    roomId = payload.roomId;
    roomEpoch = payload.roomEpoch;
    batchId = serialized.batchId;
  } else {
    throw new EnvelopeValidationError(`Unsupported netting payload kind`);
  }

  const allRecipients = auditor ? [...recipients, auditor] : [...recipients];
  const { uniqueRecipients, recipientKeyHashes } = dedupeRecipients(allRecipients);

  const envelopeBytes = seal({
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.nettingSealPurpose,
    recipients: uniqueRecipients,
    plaintext: utf8Encoder.encode(JSON.stringify(serialized)),
    aad: buildNettingAad(roomId, roomEpoch),
    mode: 'hybrid',
  });

  return {
    version: 1,
    kind: payload.kind,
    chainId: CHAIN_CONFIG.cosmosChainId,
    purpose: PROTOCOL_CONSTANTS.nettingSealPurpose,
    roomId,
    roomEpoch,
    envelopeId: batchId,
    recipientKeyHashes,
    ciphertextHex: toHex(envelopeBytes),
    createdAt: payload.createdAt,
  };
}

/**
 * Unseals a `netting-propose` or `netting-cosign` envelope, checking `expectedRoomEpoch`
 * BEFORE decryption and verifying metadata parity (`kind`, `roomId`, `roomEpoch`, `batchId`).
 */
export async function unsealNettingEnvelope(
  envelope: SealedEnvelope,
  keys: KemSecretKey,
  expectedRoomEpoch?: bigint,
): Promise<NettingEnvelopePayload> {
  if (envelope.kind !== 'netting-propose' && envelope.kind !== 'netting-cosign') {
    throw new EnvelopeValidationError(
      `Expected netting envelope kind, got ${String(envelope.kind)}`,
    );
  }
  assertBaseEnvelope(envelope, envelope.kind, PROTOCOL_CONSTANTS.nettingSealPurpose);

  if (expectedRoomEpoch !== undefined && envelope.roomEpoch !== expectedRoomEpoch) {
    throw new StaleRoomEpochError(expectedRoomEpoch, envelope.roomEpoch);
  }

  const ciphertextBytes = assertEvenHexBytes(envelope.ciphertextHex, 'envelope.ciphertextHex');
  const plaintextBytes = open({
    chainId: envelope.chainId,
    purpose: envelope.purpose,
    envelope: ciphertextBytes,
    keys,
    aad: buildNettingAad(envelope.roomId, envelope.roomEpoch),
  });

  const parsed = parseJsonObject(plaintextBytes, 'nettingEnvelope');
  if (parsed.kind !== envelope.kind) {
    throw new EnvelopeValidationError(
      `Decrypted netting kind (${String(parsed.kind)}) does not match envelope kind (${envelope.kind})`,
    );
  }

  if (envelope.kind === 'netting-propose') {
    const proposal = deserializeNettingProposal(
      parsed as unknown as SerializedNettingProposalPayload,
    );
    if (
      proposal.batch.roomId !== envelope.roomId ||
      proposal.batch.roomEpoch !== envelope.roomEpoch
    ) {
      throw new EnvelopeValidationError(
        'Decrypted netting proposal roomId/roomEpoch does not match envelope metadata',
      );
    }
    if (proposal.batch.batchId.toLowerCase() !== envelope.envelopeId.toLowerCase()) {
      throw new EnvelopeValidationError(
        'Decrypted netting proposal batchId does not match envelopeId',
      );
    }
    return proposal;
  }

  const cosign = deserializeNettingCosign(parsed as unknown as SerializedNettingCosignPayload);
  if (cosign.roomId !== envelope.roomId || cosign.roomEpoch !== envelope.roomEpoch) {
    throw new EnvelopeValidationError(
      'Decrypted netting cosign roomId/roomEpoch does not match envelope metadata',
    );
  }
  if (cosign.batchId.toLowerCase() !== envelope.envelopeId.toLowerCase()) {
    throw new EnvelopeValidationError('Decrypted netting cosign batchId does not match envelopeId');
  }
  return cosign;
}
