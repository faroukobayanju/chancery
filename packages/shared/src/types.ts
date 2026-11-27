import type { Address, Hex } from 'viem';
import type { SealKeyPair, SealRecipient } from '@qorechain/qoreseal';

export type KemRecipient = SealRecipient;
export type KemSecretKey = SealKeyPair;

export interface SerializedKemRecipient {
  mlkemPublicKeyHex: Hex;
  x25519PublicKeyHex?: Hex;
}

/**
 * Canonical Quote struct matching Solidity `QoreDarkDesk.Quote` field-for-field.
 */
export interface Quote {
  rfqId: Hex;
  roomId: bigint;
  roomEpoch: bigint;
  maker: Address;
  taker: Address;
  makerToken: Address;
  makerAmount: bigint;
  takerToken: Address;
  takerAmount: bigint;
  deadline: bigint;
  nonce: bigint;
  inventoryGroupId: bigint;
}

/**
 * JSON-safe representation of `Quote` using decimal strings for uint fields.
 */
export interface SerializedQuote {
  rfqId: Hex;
  roomId: string;
  roomEpoch: string;
  maker: Address;
  taker: Address;
  makerToken: Address;
  makerAmount: string;
  takerToken: Address;
  takerAmount: string;
  deadline: string;
  nonce: string;
  inventoryGroupId: string;
}

export interface RfqPayload {
  rfqId: Hex;
  roomId: bigint;
  roomEpoch: bigint;
  taker: Address;
  takerToken: Address;
  takerAmount: bigint;
  makerToken: Address;
  deadline: bigint;
  takerKemRecipient: KemRecipient;
  createdAt?: number;
}

export interface SerializedRfqPayload {
  rfqId: Hex;
  roomId: string;
  roomEpoch: string;
  taker: Address;
  takerToken: Address;
  takerAmount: string;
  makerToken: Address;
  deadline: string;
  takerKemRecipient: SerializedKemRecipient;
  createdAt?: number;
}

export type EnvelopeKind = 'rfq' | 'quote' | 'audit' | 'netting-propose' | 'netting-cosign';

export interface SealedEnvelope {
  version: 1;
  kind: EnvelopeKind;
  chainId: string;
  purpose: string;
  roomId: bigint;
  roomEpoch: bigint;
  envelopeId: Hex;
  recipientKeyHashes: Hex[];
  ciphertextHex: Hex;
  createdAt: number;
}

export interface SealedQuoteEnvelope extends SealedEnvelope {
  kind: 'quote';
  rfqId: Hex;
}

export interface SerializedSealedEnvelope {
  version: 1;
  kind: EnvelopeKind;
  chainId: string;
  purpose: string;
  roomId: string;
  roomEpoch: string;
  envelopeId: Hex;
  recipientKeyHashes: Hex[];
  ciphertextHex: Hex;
  createdAt: number;
  rfqId?: Hex;
}

export interface VerifiedQuote {
  quote: Quote;
  quoteHash: Hex;
  makerSignature: Uint8Array;
  makerSignatureHex: Hex;
  makerPublicKey: Uint8Array;
  makerPublicKeyHex: Hex;
  makerPqcKeyHash: Hex;
}

export type FirmQuote = VerifiedQuote;

export type SettlementMode = 'instant' | 'tranche' | 'netted';

export interface TrancheConfig {
  /** Basis-point weights (2..5 entries, each > 0, summing to 10_000). */
  chunkBps: readonly number[];
  /** Minimum EVM blocks elapsed between tranche releases (1..1000). */
  minBlockInterval: bigint;
  /** Taker's destination stealth EVM address for `makerToken` payouts. */
  takerStealthRecipient: Address;
  /** Maker's authorized destination address for `takerToken` payouts. */
  makerStealthRecipient: Address;
}

export interface OnchainTrancheEscrow {
  maker: Address;
  taker: Address;
  makerToken: Address;
  takerToken: Address;
  takerStealthRecipient: Address;
  makerStealthRecipient: Address;
  makerChunks: readonly bigint[];
  takerChunks: readonly bigint[];
  minBlockInterval: bigint;
  lastReleaseBlock: bigint;
  releasedCount: number;
}

export interface TrancheEscrowState extends OnchainTrancheEscrow {
  escrowId: Hex;
  rfqId: Hex;
  roomId: bigint;
  quoteHash: Hex;
  auditBundleHash: Hex;
  chunkBps: readonly number[];
  protocolFee: bigint;
  netMakerAmount: bigint;
  takerAmount: bigint;
  mode: 'onchain' | 'sandbox';
  openTxHash?: Hex;
  releaseTxHashes: readonly Hex[];
  deskName?: string;
  openedAtMs: number;
}

export interface NetDelta {
  token: Address;
  from: Address;
  to: Address;
  amount: bigint;
}

export interface SerializedNetDelta {
  token: Address;
  from: Address;
  to: Address;
  amount: string;
}

export interface ConsumedQuoteRef {
  maker: Address;
  nonce: bigint;
  inventoryGroupId: bigint;
}

export interface SerializedConsumedQuoteRef {
  maker: Address;
  nonce: string;
  inventoryGroupId: string;
}

export interface NettedEpochBatch {
  batchId: Hex;
  roomId: bigint;
  roomEpoch: bigint;
  partyA: Address;
  partyB: Address;
  deadline: bigint;
  nonce: bigint;
  fillCount: number;
  auditBundleHash: Hex;
  deltas: NetDelta[];
  consumedQuotes: ConsumedQuoteRef[];
}

export interface SerializedNettedEpochBatch {
  batchId: Hex;
  roomId: string;
  roomEpoch: string;
  partyA: Address;
  partyB: Address;
  deadline: string;
  nonce: string;
  fillCount: number;
  auditBundleHash: Hex;
  deltas: SerializedNetDelta[];
  consumedQuotes: SerializedConsumedQuoteRef[];
}

export interface NettingTokenFlow {
  token: Address;
  grossAtoB: bigint;
  grossBtoA: bigint;
  netDelta: NetDelta | null;
}

export interface NettingCalculation {
  partyA: Address;
  partyB: Address;
  fillCount: number;
  grossLegCount: number;
  netDeltaCount: number;
  compressionRatio: number;
  deltas: NetDelta[];
  tokenFlows: NettingTokenFlow[];
}

export interface NettingProposalPayload {
  version: 1;
  kind: 'netting-propose';
  batch: NettedEpochBatch;
  quotes: AuditQuoteRecord[];
  takerKemRecipient: KemRecipient;
  createdAt: number;
}

export interface SerializedNettingProposalPayload {
  version: 1;
  kind: 'netting-propose';
  batch: SerializedNettedEpochBatch;
  quotes: SerializedAuditQuoteRecord[];
  takerKemRecipient: SerializedKemRecipient;
  createdAt: number;
}

export interface NettingCosignPayload {
  version: 1;
  kind: 'netting-cosign';
  batchId: Hex;
  roomId: bigint;
  roomEpoch: bigint;
  batchHash: Hex;
  partyA: Address;
  partyB: Address;
  makerSignatureHex: Hex;
  makerPublicKeyHex: Hex;
  createdAt: number;
}

export interface SerializedNettingCosignPayload {
  version: 1;
  kind: 'netting-cosign';
  batchId: Hex;
  roomId: string;
  roomEpoch: string;
  batchHash: Hex;
  partyA: Address;
  partyB: Address;
  makerSignatureHex: Hex;
  makerPublicKeyHex: Hex;
  createdAt: number;
}

export type NettingEnvelopePayload = NettingProposalPayload | NettingCosignPayload;

export interface AuditQuoteRecord {
  quote: Quote;
  quoteHash: Hex;
  makerSignatureHex: Hex;
  makerPublicKeyHex: Hex;
  selected: boolean;
}

export interface SerializedAuditQuoteRecord {
  quote: SerializedQuote;
  quoteHash: Hex;
  makerSignatureHex: Hex;
  makerPublicKeyHex: Hex;
  selected: boolean;
}

export interface AuditBundlePayload {
  version: 1;
  rfq: RfqPayload;
  allQuotes: AuditQuoteRecord[];
  winningQuoteHash: Hex;
  settlementMode?: SettlementMode;
  tradeId?: Hex;
  nettedBatch?: NettedEpochBatch;
  createdAt: number;
}

export type AuditBundle = AuditBundlePayload;

export interface SerializedAuditBundlePayload {
  version: 1;
  rfq: SerializedRfqPayload;
  allQuotes: SerializedAuditQuoteRecord[];
  winningQuoteHash: Hex;
  settlementMode?: SettlementMode;
  tradeId?: Hex;
  nettedBatch?: SerializedNettedEpochBatch;
  createdAt: number;
}

export interface MakerDirectoryEntry {
  makerAddress: Address;
  deskName: string;
  kemRecipient: SerializedKemRecipient;
  kemKeyHash: Hex;
  pqcPublicKeyHex: Hex;
  pqcKeyHash: Hex;
  supportedRoomIds: string[];
  supportedTokens: Address[];
  minNotionalUsd?: number;
  maxNotionalUsd?: number;
  updatedAt: number;
}

export type RelayWsMessage =
  | { type: 'maker:register'; maker: MakerDirectoryEntry }
  | { type: 'maker:directory'; makers: MakerDirectoryEntry[] }
  | { type: 'rfq:broadcast'; envelope: SerializedSealedEnvelope }
  | { type: 'quote:deliver'; envelope: SerializedSealedEnvelope }
  | { type: 'netting:propose'; envelope: SerializedSealedEnvelope }
  | { type: 'netting:cosign'; envelope: SerializedSealedEnvelope }
  | {
      type: 'wiretap:event';
      channel: 'rfq' | 'quote' | 'audit' | 'netting-propose' | 'netting-cosign';
      envelope: SerializedSealedEnvelope;
      observedAt: number;
    }
  | { type: 'relay:error'; code: string; message: string };

export class StaleRoomEpochError extends Error {
  readonly code = 'STALE_ROOM_EPOCH' as const;
  readonly expectedEpoch: bigint;
  readonly actualEpoch: bigint;

  constructor(expectedEpoch: bigint, actualEpoch: bigint) {
    super(
      `StaleRoomEpoch: expected roomEpoch ${expectedEpoch.toString()}, got ${actualEpoch.toString()}`,
    );
    this.name = 'StaleRoomEpochError';
    this.expectedEpoch = expectedEpoch;
    this.actualEpoch = actualEpoch;
  }
}

export class AuditHashMismatchError extends Error {
  readonly code = 'AUDIT_HASH_MISMATCH' as const;
  readonly expectedHash: Hex;
  readonly actualHash: Hex;

  constructor(expectedHash: Hex, actualHash: Hex) {
    super(`AuditHashMismatch: expected ${expectedHash}, got ${actualHash}`);
    this.name = 'AuditHashMismatchError';
    this.expectedHash = expectedHash;
    this.actualHash = actualHash;
  }
}

export class InvalidQuoteSignatureError extends Error {
  readonly code = 'INVALID_QUOTE_SIGNATURE' as const;
  readonly quoteHash: Hex;

  constructor(quoteHash: Hex, detail?: string) {
    super(
      `InvalidQuoteSignature: ML-DSA-87 verification failed for quote ${quoteHash}${detail ? ` (${detail})` : ''}`,
    );
    this.name = 'InvalidQuoteSignatureError';
    this.quoteHash = quoteHash;
  }
}

export class EnvelopeValidationError extends Error {
  readonly code = 'ENVELOPE_VALIDATION_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'EnvelopeValidationError';
  }
}
