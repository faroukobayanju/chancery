import {
  formatUnits,
  getAddress,
  hexToBytes,
  keccak256,
  parseEventLogs,
  parseUnits,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import {
  AuditHashMismatchError,
  CHAIN_CONFIG,
  ERC20_ABI,
  PROTOCOL_CONSTANTS,
  QORE_DARK_DESK_ABI,
  TOKENS,
  buildAndSealAuditBundle,
  computeKemKeyHash,
  computeNetDeltas,
  computeTradeId,
  deserializeEnvelope,
  deserializeQuoteEnvelope,
  hashNettedBatch,
  hashQuote,
  sealNettingEnvelope,
  sealRfqEnvelope,
  serializeEnvelope,
  serializeKemRecipient,
  signAndSealQuote,
  signNettedBatch,
  unsealAndVerifyQuote,
  unsealNettingEnvelope,
  unsealRfqEnvelope,
  verifyAndUnsealAuditBundle,
  verifyNettedBatchSignature,
  type AuditBundlePayload,
  type AuditQuoteRecord,
  type KemRecipient,
  type KemSecretKey,
  type MakerDirectoryEntry,
  type NetDelta,
  type NettedEpochBatch,
  type NettingCalculation,
  type NettingCosignPayload,
  type NettingProposalPayload,
  type OnchainTrancheEscrow,
  type Quote,
  type RelayWsMessage,
  type RfqPayload,
  type SealedEnvelope,
  type SealedQuoteEnvelope,
  type SerializedSealedEnvelope,
  type SettlementMode,
  type TokenSymbol,
  type TrancheConfig,
  type VerifiedQuote,
} from '@qoredark/shared';
import { pqVerify } from '@qorechain/qoresign';
import {
  DEFAULT_DESK_ADDRESS,
  SANDBOX_MAKER_SEEDS,
  TOKEN_LIST,
  deriveDeterministicIdentity,
  getDefaultAuditorIdentity,
  getTokenByAddress,
  getTokenBySymbol,
} from './qorechain';

export type WiretapFeedEvent = Extract<RelayWsMessage, { type: 'wiretap:event' }>;

export interface DecryptedDeskQuote {
  id: string;
  deskName: string;
  verified: VerifiedQuote;
  envelope: SealedQuoteEnvelope;
  receivedAtMs: number;
}

export type RivalDecryptResult =
  | { decrypted: true; verifiedQuote: VerifiedQuote }
  | { decrypted: false; errorName: string; error: string };

export type AuditInspectionResult =
  | {
      hashMatched: true;
      computedHash: Hex;
      onchainHash: Hex;
      bundle: AuditBundlePayload;
    }
  | {
      hashMatched: false;
      hashActuallyMatched: boolean;
      computedHash: Hex;
      onchainHash: Hex;
      errorName: string;
      error: string;
    };

export interface RelayHealthResponse {
  ok: boolean;
  makers: number;
  activeRfqs: number;
  storedAudits: number;
}

export interface VaultTokenBalances {
  symbol: TokenSymbol;
  address: Address;
  decimals: number;
  isNative: boolean;
  vaultBalance: bigint;
  walletBalance: bigint;
}

export interface OnchainTakerStats {
  settledFills: bigint;
  trancheAborts: bigint;
  settledNotional: bigint;
}

export interface OnchainRoomInfo {
  roomId: bigint;
  admin: Address;
  isInstitutional: boolean;
  auditorKemKeyHash: Hex;
  epoch: bigint;
  active: boolean;
  takerIsMember: boolean;
}

export interface SettledTradeReceipt {
  tradeId: Hex;
  quoteHash: Hex;
  auditBundleHash: Hex;
  txHash?: Hex;
  mode: 'onchain' | 'sandbox';
  settlementMode?: SettlementMode;
  winningQuote: DecryptedDeskQuote;
  settledAtMs: number;
}

export interface NettedBatchQueueEntry {
  id: string;
  quoteEntry: DecryptedDeskQuote;
  rfq: RfqPayload;
  allQuotesFromRound: AuditQuoteRecord[];
}

export interface NettedBatchReceipt {
  batchId: Hex;
  batchHash: Hex;
  auditBundleHash: Hex;
  fillCount: number;
  deltaCount: number;
  deltas: NetDelta[];
  partyA: Address;
  partyB: Address;
  deskName: string;
  txHash?: Hex;
  mode: 'onchain' | 'sandbox';
  settledAtMs: number;
}

export interface SlashedBondReceipt {
  quoteHash: Hex;
  maker: Address;
  bondToken: Address;
  slashedAmount: bigint;
  takerCompensation: bigint;
  treasuryShare: bigint;
  txHash?: Hex;
  mode: 'onchain' | 'sandbox';
}

export type QuoteValidationResult =
  | { valid: true; makerEntry: MakerDirectoryEntry }
  | { valid: false; reason: string };

/**
 * Validates a decrypted + ML-DSA-87-verified quote against the active RFQ terms,
 * current timestamp deadline, and registered Maker directory PQC key binding.
 */
export function validateDeliveredQuote(
  verified: VerifiedQuote,
  currentRfq: RfqPayload | null,
  makers: readonly MakerDirectoryEntry[],
  nowSec = BigInt(Math.floor(Date.now() / 1000)),
): QuoteValidationResult {
  if (!currentRfq) {
    return { valid: false, reason: 'No active RFQ for delivered quote' };
  }

  const q = verified.quote;
  if (q.rfqId.toLowerCase() !== currentRfq.rfqId.toLowerCase()) {
    return { valid: false, reason: 'Quote rfqId does not match active RFQ' };
  }
  if (q.taker.toLowerCase() !== currentRfq.taker.toLowerCase()) {
    return { valid: false, reason: 'Quote taker does not match active RFQ taker' };
  }
  if (q.takerToken.toLowerCase() !== currentRfq.takerToken.toLowerCase()) {
    return { valid: false, reason: 'Quote takerToken does not match active RFQ' };
  }
  if (q.makerToken.toLowerCase() !== currentRfq.makerToken.toLowerCase()) {
    return { valid: false, reason: 'Quote makerToken does not match active RFQ' };
  }
  if (q.takerAmount !== currentRfq.takerAmount) {
    return { valid: false, reason: 'Quote takerAmount does not match active RFQ' };
  }
  if (q.makerAmount <= 0n) {
    return { valid: false, reason: 'Quote makerAmount must be positive' };
  }
  if (q.roomId !== currentRfq.roomId || q.roomEpoch !== currentRfq.roomEpoch) {
    return { valid: false, reason: 'Quote roomId/roomEpoch does not match active RFQ' };
  }
  if (q.deadline <= nowSec) {
    return { valid: false, reason: 'Quote deadline has already expired' };
  }

  const makerEntry = makers.find(
    (m) => m.makerAddress.toLowerCase() === q.maker.toLowerCase(),
  );
  if (!makerEntry) {
    return { valid: false, reason: `Unknown Maker address ${q.maker} not in directory` };
  }
  if (makerEntry.pqcKeyHash.toLowerCase() !== verified.makerPqcKeyHash.toLowerCase()) {
    return {
      valid: false,
      reason: `Spoofed ML-DSA-87 key for ${makerEntry.deskName}: pqcKeyHash mismatch`,
    };
  }

  return { valid: true, makerEntry };
}

export function assertQuoteNotConsumed(
  quoteHash: Hex,
  consumedQuoteHashes: ReadonlySet<string>,
): void {
  if (consumedQuoteHashes.has(quoteHash.toLowerCase())) {
    throw new Error('Quote already settled or slashed (consumed)');
  }
}

export type ChunkBpsValidationResult =
  | { valid: true }
  | { valid: false; reason: string };

export interface TrancheScheduleComputation {
  protocolFee: bigint;
  netMakerAmount: bigint;
  makerChunks: bigint[];
  takerChunks: bigint[];
}

/**
 * Validates Split-Tranche basis-point weights: 2..5 positive integers summing to exactly 10_000 bps.
 */
export function validateChunkBps(chunkBps: readonly number[]): ChunkBpsValidationResult {
  if (!Array.isArray(chunkBps)) {
    return { valid: false, reason: 'chunkBps must be an array' };
  }
  if (
    chunkBps.length < PROTOCOL_CONSTANTS.minTranches ||
    chunkBps.length > PROTOCOL_CONSTANTS.maxTranches
  ) {
    return {
      valid: false,
      reason: `Tranche count must be between ${PROTOCOL_CONSTANTS.minTranches} and ${PROTOCOL_CONSTANTS.maxTranches} (got ${chunkBps.length})`,
    };
  }
  let sum = 0;
  for (let i = 0; i < chunkBps.length; i++) {
    const bps = chunkBps[i];
    if (!Number.isInteger(bps) || bps <= 0) {
      return {
        valid: false,
        reason: `Tranche #${i + 1} weight must be a positive integer bps (got ${String(bps)})`,
      };
    }
    sum += bps;
  }
  if (sum !== PROTOCOL_CONSTANTS.bpsDenominator) {
    return {
      valid: false,
      reason: `Tranche weights must sum to ${PROTOCOL_CONSTANTS.bpsDenominator} bps (got ${sum})`,
    };
  }
  return { valid: true };
}

export function validateMinBlockInterval(minBlockInterval: bigint): ChunkBpsValidationResult {
  if (
    minBlockInterval < PROTOCOL_CONSTANTS.minTrancheBlockInterval ||
    minBlockInterval > PROTOCOL_CONSTANTS.maxTrancheBlockInterval
  ) {
    return {
      valid: false,
      reason: `minBlockInterval must be between ${PROTOCOL_CONSTANTS.minTrancheBlockInterval.toString()} and ${PROTOCOL_CONSTANTS.maxTrancheBlockInterval.toString()} blocks`,
    };
  }
  return { valid: true };
}

/**
 * Mirrors `QoreDarkDesk.openTrancheEscrow` chunk math with exact zero dust on the final tranche.
 */
export function computeTrancheSchedule(
  makerAmount: bigint,
  takerAmount: bigint,
  chunkBps: readonly number[],
  protocolFeeBps = 0,
): TrancheScheduleComputation {
  const check = validateChunkBps(chunkBps);
  if (!check.valid) {
    throw new Error(check.reason);
  }
  if (makerAmount <= 0n || takerAmount <= 0n) {
    throw new Error('makerAmount and takerAmount must be positive');
  }
  if (!Number.isInteger(protocolFeeBps) || protocolFeeBps < 0 || protocolFeeBps > 100) {
    throw new Error('protocolFeeBps must be an integer between 0 and 100');
  }

  const denom = BigInt(PROTOCOL_CONSTANTS.bpsDenominator);
  const protocolFee = protocolFeeBps === 0 ? 0n : (makerAmount * BigInt(protocolFeeBps)) / denom;
  const netMakerAmount = makerAmount - protocolFee;

  const makerChunks: bigint[] = [];
  const takerChunks: bigint[] = [];
  let makerAllocated = 0n;
  let takerAllocated = 0n;

  for (let i = 0; i < chunkBps.length - 1; i++) {
    const bps = BigInt(chunkBps[i]);
    const mChunk = (netMakerAmount * bps) / denom;
    const tChunk = (takerAmount * bps) / denom;
    if (mChunk <= 0n || tChunk <= 0n) {
      throw new Error(`Tranche #${i + 1} rounds to zero amount`);
    }
    makerChunks.push(mChunk);
    takerChunks.push(tChunk);
    makerAllocated += mChunk;
    takerAllocated += tChunk;
  }

  const lastMaker = netMakerAmount - makerAllocated;
  const lastTaker = takerAmount - takerAllocated;
  if (lastMaker <= 0n || lastTaker <= 0n) {
    throw new Error('Final tranche rounds to zero amount');
  }
  makerChunks.push(lastMaker);
  takerChunks.push(lastTaker);

  return {
    protocolFee,
    netMakerAmount,
    makerChunks,
    takerChunks,
  };
}

/**
 * Generates an unequal 2..5 tranche split summing to exactly 10_000 bps (multiples of 100 bps).
 */
export function generateRandomChunkBps(trancheCount = 3): number[] {
  const count = Math.max(
    PROTOCOL_CONSTANTS.minTranches,
    Math.min(PROTOCOL_CONSTANTS.maxTranches, Math.floor(trancheCount)),
  );
  const minUnits = 10;
  const weights = new Array<number>(count).fill(minUnits);
  const remainingUnits = 100 - count * minUnits;

  const randBuf = new Uint32Array(remainingUnits);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(randBuf);
  } else {
    for (let i = 0; i < remainingUnits; i++) {
      randBuf[i] = Math.floor(Math.random() * 1_000_000);
    }
  }

  for (let i = 0; i < remainingUnits; i++) {
    weights[randBuf[i] % count] += 1;
  }

  if (weights.every((w) => w === weights[0]) && weights[0] >= 12) {
    weights[0] += 3;
    weights[1] -= 3;
  }

  return weights.map((u) => u * 100);
}

export function validateDemoSettlement(
  quote: Quote,
  quoteHash: Hex,
  balances: readonly VaultTokenBalances[],
  consumedQuoteHashes: ReadonlySet<string>,
  nowSec = BigInt(Math.floor(Date.now() / 1000)),
): void {
  assertQuoteNotConsumed(quoteHash, consumedQuoteHashes);
  if (quote.deadline <= nowSec) {
    throw new Error('Quote deadline has already expired');
  }
  const payCfg = getTokenByAddress(quote.takerToken);
  const payRow = payCfg
    ? balances.find((row) => row.symbol === payCfg.symbol)
    : undefined;
  if (!payCfg || !payRow || payRow.vaultBalance < quote.takerAmount) {
    throw new Error(
      `Insufficient DarkVault ${payCfg?.symbol ?? 'taker token'} balance to settle quote`,
    );
  }
}

export function pruneConsumedMakerQuotes(
  quotes: readonly DecryptedDeskQuote[],
  makerAddress: Address | string,
  consumedQuoteHashes: ReadonlySet<string>,
  selectedQuoteId: string | null,
): { quotes: DecryptedDeskQuote[]; selectedQuoteId: string | null } {
  const makerLower = makerAddress.toLowerCase();
  const prunedIds = new Set<string>();
  const kept = quotes.filter((entry) => {
    const isTargetConsumed =
      entry.verified.quote.maker.toLowerCase() === makerLower &&
      consumedQuoteHashes.has(entry.verified.quoteHash.toLowerCase());
    if (isTargetConsumed) {
      prunedIds.add(entry.id);
      return false;
    }
    return true;
  });
  return {
    quotes: kept,
    selectedQuoteId: selectedQuoteId && prunedIds.has(selectedQuoteId) ? null : selectedQuoteId,
  };
}

function extractQuote(item: VerifiedQuote | { verified: VerifiedQuote }): Quote {
  return 'quote' in item ? item.quote : item.verified.quote;
}

/**
 * Ranks competing quotes by highest `makerAmount / takerAmount` using exact BigInt
 * cross-multiplication (safe across 6-, 8-, and 18-decimal pairs) without mutating input.
 * Exact ties preserve relative order cleanly.
 */
export function sortQuotesByBestPrice<T extends VerifiedQuote | { verified: VerifiedQuote }>(
  quotes: readonly T[],
): T[] {
  return [...quotes].sort((a, b) => {
    const qa = extractQuote(a);
    const qb = extractQuote(b);

    const aInvalid = qa.takerAmount <= 0n || qa.makerAmount <= 0n;
    const bInvalid = qb.takerAmount <= 0n || qb.makerAmount <= 0n;
    if (aInvalid && bInvalid) return 0;
    if (aInvalid) return 1;
    if (bInvalid) return -1;

    const lhs = qa.makerAmount * qb.takerAmount;
    const rhs = qb.makerAmount * qa.takerAmount;
    if (lhs > rhs) return -1;
    if (lhs < rhs) return 1;
    return 0;
  });
}

/**
 * Formats effective quote price (`makerToken per 1 takerToken`) with exact BigInt scaling.
 */
export function formatEffectivePrice(
  makerAmount: bigint,
  makerDecimals: number,
  takerAmount: bigint,
  takerDecimals: number,
  fractionDigits = 4,
): string {
  if (takerAmount <= 0n || makerAmount <= 0n) return '0.0000';
  const scaleFactor = 10n ** BigInt(fractionDigits);
  const numerator = makerAmount * 10n ** BigInt(takerDecimals) * scaleFactor;
  const denominator = takerAmount * 10n ** BigInt(makerDecimals);
  const scaled = numerator / denominator;
  const whole = scaled / scaleFactor;
  const frac = (scaled % scaleFactor).toString().padStart(fractionDigits, '0');
  const wholeFormatted = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${wholeFormatted}.${frac}`;
}

export function formatTokenAmount(amount: bigint, decimals: number, maxDecimals = 4): string {
  const raw = formatUnits(amount, decimals);
  const [intPart, decPart] = raw.split('.');
  const formattedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (!decPart || maxDecimals <= 0) return formattedInt;
  const trimmedDec = decPart.slice(0, maxDecimals).replace(/0+$/, '');
  return trimmedDec.length > 0 ? `${formattedInt}.${trimmedDec}` : formattedInt;
}

/**
 * Attempts to decrypt and verify a sealed Maker quote using a rival Maker's `ML-KEM-1024`
 * secret key, returning structured proof of cryptographic blindness when decryption fails.
 */
export async function attemptRivalDecryption(
  envelope: SealedQuoteEnvelope | SerializedSealedEnvelope,
  rivalKemKeys: KemSecretKey,
  chainId: number | bigint,
  deskAddress: Address,
  expectedRoomEpoch?: bigint,
): Promise<RivalDecryptResult> {
  try {
    const normalized =
      typeof envelope.roomId === 'string'
        ? deserializeQuoteEnvelope(envelope as SerializedSealedEnvelope)
        : (envelope as SealedQuoteEnvelope);
    const verifiedQuote = await unsealAndVerifyQuote(
      normalized,
      rivalKemKeys,
      chainId,
      deskAddress,
      expectedRoomEpoch,
    );
    return { decrypted: true, verifiedQuote };
  } catch (err) {
    return {
      decrypted: false,
      errorName: err instanceof Error ? err.name : 'QoreSealError',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Flips 1 byte of a `0x`-prefixed hex ciphertext to demonstrate tamper detection.
 */
export function flipCiphertextByte(ciphertextHex: Hex, byteOffsetFromEnd = 2): Hex {
  const bytes = hexToBytes(ciphertextHex);
  if (bytes.length === 0) {
    throw new Error('Cannot flip byte in empty ciphertext');
  }
  const offset = Math.max(1, Math.min(bytes.length, byteOffsetFromEnd));
  const idx = bytes.length - offset;
  bytes[idx] ^= 0x01;
  return toHex(bytes);
}

/**
 * Verifies `keccak256(ciphertextBytes) === onchainAuditHash` BEFORE attempting decryption,
 * then decrypts the Best-Execution bundle with the Auditor's `ML-KEM-1024` secret key.
 */
export async function inspectAuditBundle(
  envelope: SealedEnvelope | SerializedSealedEnvelope,
  onchainAuditHash: Hex,
  auditorKeys: KemSecretKey,
): Promise<AuditInspectionResult> {
  const normalized =
    typeof envelope.roomId === 'string'
      ? deserializeEnvelope(envelope as SerializedSealedEnvelope)
      : (envelope as SealedEnvelope);

  const computedHash = keccak256(hexToBytes(normalized.ciphertextHex));
  const hashActuallyMatched = computedHash.toLowerCase() === onchainAuditHash.toLowerCase();

  try {
    const bundle = await verifyAndUnsealAuditBundle(normalized, onchainAuditHash, auditorKeys);
    return {
      hashMatched: true,
      computedHash,
      onchainHash: onchainAuditHash,
      bundle,
    };
  } catch (err) {
    const errorName =
      err instanceof AuditHashMismatchError
        ? 'AuditHashMismatchError'
        : err instanceof Error
          ? err.name
          : 'AuditVerificationError';
    return {
      hashMatched: false,
      hashActuallyMatched,
      computedHash,
      onchainHash: onchainAuditHash,
      errorName,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function buildRandomRfqId(): Hex {
  const buf = new Uint8Array(32);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i++) {
      buf[i] = Math.floor(Math.random() * 256);
    }
  }
  return toHex(buf);
}

// ---------------------------------------------------------------------------
// Local PQC 3-Maker Sandbox (uses real @qorechain/qoreseal + @qorechain/qoresign)
// ---------------------------------------------------------------------------

interface SandboxMakerProfile {
  deskName: string;
  seedLabel: string;
  spreadBps: number;
  supportedRoomIds: string[];
  minNotionalUsd: number;
  maxNotionalUsd: number;
}

const SANDBOX_MAKER_PROFILES: readonly SandboxMakerProfile[] = [
  {
    deskName: 'Atlas Tight Desk',
    seedLabel: SANDBOX_MAKER_SEEDS.atlas,
    spreadBps: 12,
    supportedRoomIds: ['0', '1'],
    minNotionalUsd: 10,
    maxNotionalUsd: 100_000,
  },
  {
    deskName: 'Bastion Block Desk',
    seedLabel: SANDBOX_MAKER_SEEDS.bastion,
    spreadBps: 22,
    supportedRoomIds: ['0', '1'],
    minNotionalUsd: 10,
    maxNotionalUsd: 5_000_000,
  },
  {
    deskName: 'Vanguard RWA Desk',
    seedLabel: SANDBOX_MAKER_SEEDS.vanguard,
    spreadBps: 18,
    supportedRoomIds: ['1', '0'],
    minNotionalUsd: 10,
    maxNotionalUsd: 1_000_000,
  },
];

const SANDBOX_USD_PRICES_E8: Record<string, bigint> = {
  [TOKENS.QOR.address.toLowerCase()]: 200_000_000n,
  [TOKENS.fUSD.address.toLowerCase()]: 100_000_000n,
  [TOKENS.fETH.address.toLowerCase()]: 320_000_000_000n,
  [TOKENS.fBTC.address.toLowerCase()]: 9_500_000_000_000n,
};

let sandboxNonceCounter = BigInt(Date.now()) * 1000n;
let sandboxGroupCounter = 10_000n;

export function getSandboxMakerDirectory(): MakerDirectoryEntry[] {
  const nowSec = Math.floor(Date.now() / 1000);
  return SANDBOX_MAKER_PROFILES.map((profile) => {
    const id = deriveDeterministicIdentity(profile.seedLabel);
    return {
      makerAddress: id.address,
      deskName: profile.deskName,
      kemRecipient: serializeKemRecipient(id.kemRecipient),
      kemKeyHash: id.kemKeyHash,
      pqcPublicKeyHex: toHex(id.pqcKeys.publicKey),
      pqcKeyHash: id.pqcKeyHash,
      supportedRoomIds: [...profile.supportedRoomIds],
      supportedTokens: TOKEN_LIST.map((t) => t.address),
      minNotionalUsd: profile.minNotionalUsd,
      maxNotionalUsd: profile.maxNotionalUsd,
      updatedAt: nowSec,
    };
  });
}

function computeSandboxMakerAmount(
  takerToken: Address,
  takerAmount: bigint,
  makerToken: Address,
  spreadBps: number,
): bigint {
  const takerCfg = getTokenByAddress(takerToken);
  const makerCfg = getTokenByAddress(makerToken);
  if (!takerCfg || !makerCfg) {
    throw new Error('Unsupported token pair in sandbox');
  }
  const takerPrice = SANDBOX_USD_PRICES_E8[takerCfg.address.toLowerCase()];
  const makerPrice = SANDBOX_USD_PRICES_E8[makerCfg.address.toLowerCase()];
  const numerator = takerAmount * takerPrice * 10n ** BigInt(makerCfg.decimals);
  const denominator = makerPrice * 10n ** BigInt(takerCfg.decimals);
  const midMakerAmount = numerator / denominator;
  return (midMakerAmount * (10_000n - BigInt(spreadBps))) / 10_000n;
}

export async function generateSandboxQuotesForRfq(
  rfqEnvelope: SealedEnvelope,
  options: {
    chainId: number;
    deskAddress: Address;
    auditorKemRecipient?: KemRecipient;
    vanguardRoguePulled?: boolean;
  },
): Promise<{ envelopes: SealedQuoteEnvelope[]; deskNamesByMaker: Record<string, string> }> {
  const envelopes: SealedQuoteEnvelope[] = [];
  const deskNamesByMaker: Record<string, string> = {};
  const targetHashes = new Set(rfqEnvelope.recipientKeyHashes.map((h) => h.toLowerCase()));

  for (const profile of SANDBOX_MAKER_PROFILES) {
    if (profile.deskName === 'Vanguard RWA Desk' && options.vanguardRoguePulled) {
      continue;
    }
    const id = deriveDeterministicIdentity(profile.seedLabel);
    deskNamesByMaker[id.address.toLowerCase()] = profile.deskName;

    if (targetHashes.size > 0 && !targetHashes.has(id.kemKeyHash.toLowerCase())) {
      continue;
    }
    if (!profile.supportedRoomIds.includes(rfqEnvelope.roomId.toString())) {
      continue;
    }

    const expectedEpoch = rfqEnvelope.roomId === 0n ? undefined : rfqEnvelope.roomEpoch;
    const rfq = await unsealRfqEnvelope(rfqEnvelope, id.kemKeys, expectedEpoch);
    const makerAmount = computeSandboxMakerAmount(
      rfq.takerToken,
      rfq.takerAmount,
      rfq.makerToken,
      profile.spreadBps,
    );
    if (makerAmount <= 0n) continue;

    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const proposedDeadline = nowSec + 120n;
    const deadline = proposedDeadline <= rfq.deadline ? proposedDeadline : rfq.deadline;

    const quote: Quote = {
      rfqId: rfq.rfqId,
      roomId: rfq.roomId,
      roomEpoch: rfq.roomEpoch,
      maker: id.address,
      taker: getAddress(rfq.taker),
      makerToken: getAddress(rfq.makerToken),
      makerAmount,
      takerToken: getAddress(rfq.takerToken),
      takerAmount: rfq.takerAmount,
      deadline,
      nonce: ++sandboxNonceCounter,
      inventoryGroupId: ++sandboxGroupCounter,
    };

    const auditor = rfq.roomId !== 0n ? options.auditorKemRecipient : undefined;
    const sealed = await signAndSealQuote(
      quote,
      options.chainId,
      options.deskAddress,
      id.pqcKeys.secretKey,
      id.pqcKeys.publicKey,
      rfq.takerKemRecipient,
      auditor,
    );
    envelopes.push(sealed);
  }

  return { envelopes, deskNamesByMaker };
}

export interface LocalPqcRfqRoundParams {
  takerKemKeys: KemSecretKey;
  takerAddress: Address;
  takerTokenSymbol: TokenSymbol;
  makerTokenSymbol: TokenSymbol;
  takerAmountFormatted: string;
  roomId: bigint;
  roomEpoch: bigint;
  deskAddress?: Address;
  chainId?: number;
  auditorKemRecipient?: KemRecipient;
  auditorKemKeys?: KemSecretKey;
}

export interface LocalPqcRfqRoundResult {
  rfq: RfqPayload;
  rfqEnvelope: SealedEnvelope;
  quotes: DecryptedDeskQuote[];
  rankedQuotes: DecryptedDeskQuote[];
  wiretapEvents: WiretapFeedEvent[];
  auditEnvelope: SealedEnvelope;
  auditBundleHash: Hex;
  tradeId: Hex;
  auditInspection: AuditInspectionResult;
}

/**
 * Executes a complete end-to-end local PQC Dark RFQ cycle (multi-recipient RFQ seal ->
 * 3 Maker blind quotes -> Taker ML-DSA-87 verify & rank -> Auditor Best-Execution bundle).
 */
export async function runLocalPqcRfqRound(
  params: LocalPqcRfqRoundParams,
): Promise<LocalPqcRfqRoundResult> {
  const deskAddress = getAddress(params.deskAddress ?? DEFAULT_DESK_ADDRESS);
  const chainId = params.chainId ?? CHAIN_CONFIG.evmChainId;
  const auditorId = getDefaultAuditorIdentity();
  const auditorRecipient = params.auditorKemRecipient ?? auditorId.kemRecipient;
  const auditorKeys = params.auditorKemKeys ?? auditorId.kemKeys;

  const takerToken = getTokenBySymbol(params.takerTokenSymbol);
  const makerToken = getTokenBySymbol(params.makerTokenSymbol);
  const takerAmount = parseUnits(params.takerAmountFormatted, takerToken.decimals);
  const nowSec = Math.floor(Date.now() / 1000);

  const takerRecipient: KemRecipient = {
    mlkemPublicKey: params.takerKemKeys.mlkemPublicKey,
    x25519PublicKey: params.takerKemKeys.x25519PublicKey,
  };

  const rfq: RfqPayload = {
    rfqId: buildRandomRfqId(),
    roomId: params.roomId,
    roomEpoch: params.roomEpoch,
    taker: getAddress(params.takerAddress),
    takerToken: takerToken.address,
    takerAmount,
    makerToken: makerToken.address,
    deadline: BigInt(nowSec + PROTOCOL_CONSTANTS.maxQuoteTtlSeconds),
    takerKemRecipient: takerRecipient,
    createdAt: nowSec,
  };

  const makers = getSandboxMakerDirectory();
  const makerRecipients: KemRecipient[] = makers.map((m) => ({
    mlkemPublicKey: hexToBytes(m.kemRecipient.mlkemPublicKeyHex),
    x25519PublicKey: m.kemRecipient.x25519PublicKeyHex
      ? hexToBytes(m.kemRecipient.x25519PublicKeyHex)
      : undefined,
  }));

  const rfqEnvelope = await sealRfqEnvelope(
    rfq,
    makerRecipients,
    params.roomId !== 0n ? auditorRecipient : undefined,
  );

  const wiretapEvents: WiretapFeedEvent[] = [
    {
      type: 'wiretap:event',
      channel: 'rfq',
      envelope: serializeEnvelope(rfqEnvelope),
      observedAt: Date.now(),
    },
  ];

  const { envelopes, deskNamesByMaker } = await generateSandboxQuotesForRfq(rfqEnvelope, {
    chainId,
    deskAddress,
    auditorKemRecipient: auditorRecipient,
  });

  const quotes: DecryptedDeskQuote[] = [];
  for (const env of envelopes) {
    wiretapEvents.push({
      type: 'wiretap:event',
      channel: 'quote',
      envelope: serializeEnvelope(env),
      observedAt: Date.now(),
    });
    const verified = await unsealAndVerifyQuote(
      env,
      params.takerKemKeys,
      chainId,
      deskAddress,
      params.roomId === 0n ? undefined : params.roomEpoch,
    );
    quotes.push({
      id: `${verified.quote.maker.toLowerCase()}-${verified.quote.nonce.toString()}`,
      deskName: deskNamesByMaker[verified.quote.maker.toLowerCase()] ?? 'Maker Desk',
      verified,
      envelope: env,
      receivedAtMs: Date.now(),
    });
  }

  const rankedQuotes = sortQuotesByBestPrice(quotes);
  if (rankedQuotes.length === 0) {
    throw new Error('No quotes generated in local PQC RFQ round');
  }

  const winner = rankedQuotes[0];
  const provisionalAudit: AuditBundlePayload = {
    version: 1,
    rfq,
    winningQuoteHash: winner.verified.quoteHash,
    allQuotes: rankedQuotes.map((entry, idx) => ({
      quote: entry.verified.quote,
      quoteHash: entry.verified.quoteHash,
      makerSignatureHex: entry.verified.makerSignatureHex,
      makerPublicKeyHex: entry.verified.makerPublicKeyHex,
      selected: idx === 0,
    })),
    settlementMode: 'instant',
    createdAt: Math.floor(Date.now() / 1000),
  };

  const { envelope: auditEnvelope, bundleHash: auditBundleHash } = await buildAndSealAuditBundle(
    provisionalAudit,
    auditorRecipient,
  );

  const tradeId = computeTradeId(winner.verified.quoteHash, auditBundleHash, 1n);
  const auditInspection = await inspectAuditBundle(auditEnvelope, auditBundleHash, auditorKeys);

  return {
    rfq,
    rfqEnvelope,
    quotes,
    rankedQuotes,
    wiretapEvents,
    auditEnvelope,
    auditBundleHash,
    tradeId,
    auditInspection,
  };
}

// ---------------------------------------------------------------------------
// Blind Relay HTTP Helpers
// ---------------------------------------------------------------------------

export async function fetchRelayHealth(relayHttpUrl: string): Promise<RelayHealthResponse> {
  const res = await fetch(`${relayHttpUrl.replace(/\/$/, '')}/api/health`, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Relay health check failed (${res.status})`);
  }
  return (await res.json()) as RelayHealthResponse;
}

export async function fetchRelayMakers(relayHttpUrl: string): Promise<MakerDirectoryEntry[]> {
  const res = await fetch(`${relayHttpUrl.replace(/\/$/, '')}/api/makers`, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch relay makers (${res.status})`);
  }
  const data = (await res.json()) as { makers: MakerDirectoryEntry[] };
  return data.makers ?? [];
}

export async function fetchRelayWiretap(relayHttpUrl: string): Promise<WiretapFeedEvent[]> {
  const res = await fetch(`${relayHttpUrl.replace(/\/$/, '')}/api/wiretap`, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch relay wiretap (${res.status})`);
  }
  const data = (await res.json()) as { events: WiretapFeedEvent[] };
  return data.events ?? [];
}

export async function postRelayAuditBundle(
  relayHttpUrl: string,
  tradeId: Hex,
  envelope: SealedEnvelope | SerializedSealedEnvelope,
): Promise<{ stored: boolean; tradeId: string }> {
  const serialized =
    typeof envelope.roomId === 'string'
      ? (envelope as SerializedSealedEnvelope)
      : serializeEnvelope(envelope as SealedEnvelope);
  const res = await fetch(`${relayHttpUrl.replace(/\/$/, '')}/api/audits/${tradeId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(serialized),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to store audit bundle (${res.status}): ${errText}`);
  }
  return (await res.json()) as { stored: boolean; tradeId: string };
}

export async function fetchRelayAuditBundle(
  relayHttpUrl: string,
  tradeId: Hex,
): Promise<SerializedSealedEnvelope> {
  const res = await fetch(`${relayHttpUrl.replace(/\/$/, '')}/api/audits/${tradeId}`, {
    method: 'GET',
    cache: 'no-store',
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to fetch audit bundle (${res.status}): ${errText}`);
  }
  return (await res.json()) as SerializedSealedEnvelope;
}

export async function triggerDemoRogueWithdraw(
  relayHttpUrl: string,
  params: { token: Address | TokenSymbol; action?: 'withdraw' | 'restock'; recipient?: Address },
): Promise<Record<string, unknown>> {
  const res = await fetch(`${relayHttpUrl.replace(/\/$/, '')}/api/demo/rogue-withdraw`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Rogue withdraw trigger failed (${res.status}): ${errText}`);
  }
  return (await res.json()) as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// QoreDarkDesk On-Chain Read / Write Wrappers (Chain 9800)
// ---------------------------------------------------------------------------

export async function readVaultBalances(
  publicClient: PublicClient,
  deskAddress: Address,
  account: Address,
): Promise<VaultTokenBalances[]> {
  const user = getAddress(account);
  const desk = getAddress(deskAddress);

  return Promise.all(
    TOKEN_LIST.map(async (token) => {
      const [vaultBalance, walletBalance] = await Promise.all([
        publicClient
          .readContract({
            address: desk,
            abi: QORE_DARK_DESK_ABI,
            functionName: 'balances',
            args: [user, token.address],
          })
          .catch(() => 0n) as Promise<bigint>,
        token.isNative
          ? publicClient.getBalance({ address: user }).catch(() => 0n)
          : (publicClient
              .readContract({
                address: token.address,
                abi: ERC20_ABI,
                functionName: 'balanceOf',
                args: [user],
              })
              .catch(() => 0n) as Promise<bigint>),
      ]);

      return {
        symbol: token.symbol,
        address: token.address,
        decimals: token.decimals,
        isNative: token.isNative,
        vaultBalance,
        walletBalance,
      };
    }),
  );
}

export async function readTakerStats(
  publicClient: PublicClient,
  deskAddress: Address,
  taker: Address,
): Promise<OnchainTakerStats> {
  const result = (await publicClient.readContract({
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'takerStats',
    args: [getAddress(taker)],
  })) as readonly [bigint, bigint, bigint];

  return {
    settledFills: result[0],
    trancheAborts: result[1],
    settledNotional: result[2],
  };
}

export async function readRoomInfo(
  publicClient: PublicClient,
  deskAddress: Address,
  roomId: bigint,
  taker?: Address,
): Promise<OnchainRoomInfo> {
  const desk = getAddress(deskAddress);
  const [roomTuple, isMember] = await Promise.all([
    publicClient.readContract({
      address: desk,
      abi: QORE_DARK_DESK_ABI,
      functionName: 'rooms',
      args: [roomId],
    }) as Promise<readonly [Address, boolean, Hex, bigint, boolean]>,
    taker
      ? (publicClient.readContract({
          address: desk,
          abi: QORE_DARK_DESK_ABI,
          functionName: 'roomMembers',
          args: [roomId, getAddress(taker)],
        }) as Promise<boolean>)
      : Promise.resolve(false),
  ]);

  return {
    roomId,
    admin: roomTuple[0],
    isInstitutional: roomTuple[1],
    auditorKemKeyHash: roomTuple[2],
    epoch: roomTuple[3],
    active: roomTuple[4],
    takerIsMember: roomId === 0n ? true : Boolean(isMember),
  };
}

export async function getAnchoredAuditHash(
  publicClient: PublicClient,
  deskAddress: Address,
  tradeId: Hex,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'anchoredAudits',
    args: [tradeId],
  })) as Hex;
}

export async function readMakerBond(
  publicClient: PublicClient,
  deskAddress: Address,
  maker: Address,
  bondToken: Address,
): Promise<bigint> {
  return (await publicClient.readContract({
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'makerBonds',
    args: [getAddress(maker), getAddress(bondToken)],
  })) as bigint;
}

function filterDeskLogs<T extends { address?: Address }>(logs: readonly T[], deskAddress: Address): T[] {
  const deskLower = getAddress(deskAddress).toLowerCase();
  return logs.filter((log) => Boolean(log.address) && getAddress(log.address!).toLowerCase() === deskLower);
}

export async function depositNativeToVault(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  amount: bigint,
): Promise<Hex> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const hash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'depositNative',
    value: amount,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`depositNative transaction reverted (${hash})`);
  }
  return hash;
}

export async function depositErc20ToVault(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  token: Address,
  amount: bigint,
): Promise<Hex> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const desk = getAddress(deskAddress);
  const tokenAddr = getAddress(token);

  const allowance = (await publicClient.readContract({
    address: tokenAddr,
    abi: ERC20_ABI,
    functionName: 'allowance',
    args: [account.address, desk],
  })) as bigint;

  if (allowance < amount) {
    const approveHash = await walletClient.writeContract({
      account,
      chain: walletClient.chain ?? null,
      address: tokenAddr,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [desk, amount],
    });
    const approveReceipt = await publicClient.waitForTransactionReceipt({ hash: approveHash });
    if (approveReceipt.status !== 'success') {
      throw new Error(`ERC-20 approve transaction reverted (${approveHash})`);
    }
  }

  const hash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: desk,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'deposit',
    args: [tokenAddr, amount],
  });
  const depositReceipt = await publicClient.waitForTransactionReceipt({ hash });
  if (depositReceipt.status !== 'success') {
    throw new Error(`ERC-20 deposit transaction reverted (${hash})`);
  }
  return hash;
}

export async function withdrawToStealth(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  token: Address,
  amount: bigint,
  stealthRecipient: Address,
): Promise<Hex> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const hash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'withdrawTo',
    args: [getAddress(token), amount, getAddress(stealthRecipient)],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`withdrawTo transaction reverted (${hash})`);
  }
  return hash;
}

export async function executeFillQuote(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  verifiedQuote: VerifiedQuote,
  auditBundleHash: Hex,
): Promise<{ txHash: Hex; tradeId: Hex }> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const desk = getAddress(deskAddress);

  const txHash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: desk,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'fillQuote',
    args: [
      verifiedQuote.quote,
      verifiedQuote.makerSignatureHex,
      verifiedQuote.makerPublicKeyHex,
      auditBundleHash,
    ],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`fillQuote transaction reverted (${txHash})`);
  }
  const logs = parseEventLogs({
    abi: QORE_DARK_DESK_ABI,
    logs: filterDeskLogs(receipt.logs, desk),
    eventName: 'QuoteFilled',
  });

  const tradeId = logs[0]?.args.tradeId;
  if (!tradeId) {
    throw new Error(`QuoteFilled event log missing from receipt (${txHash})`);
  }

  return { txHash, tradeId };
}

export async function executeSlashMakerDefault(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  verifiedQuote: VerifiedQuote,
): Promise<SlashedBondReceipt> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const desk = getAddress(deskAddress);

  const txHash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: desk,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'slashMakerDefault',
    args: [
      verifiedQuote.quote,
      verifiedQuote.makerSignatureHex,
      verifiedQuote.makerPublicKeyHex,
    ],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`slashMakerDefault transaction reverted (${txHash})`);
  }
  const logs = parseEventLogs({
    abi: QORE_DARK_DESK_ABI,
    logs: filterDeskLogs(receipt.logs, desk),
    eventName: 'MakerSlashed',
  });

  const eventArgs = logs[0]?.args;
  if (!eventArgs) {
    throw new Error(`MakerSlashed event log missing from receipt (${txHash})`);
  }

  return {
    quoteHash: eventArgs.quoteHash,
    maker: eventArgs.maker,
    bondToken: eventArgs.bondToken,
    slashedAmount: eventArgs.slashedAmount,
    takerCompensation: eventArgs.takerCompensation,
    treasuryShare: eventArgs.treasuryShare,
    txHash,
    mode: 'onchain',
  };
}

export async function readProtocolFeeBps(
  publicClient: PublicClient,
  deskAddress: Address,
): Promise<number> {
  const feeBps = (await publicClient.readContract({
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'protocolFeeBps',
  })) as number | bigint;
  return Number(feeBps ?? 0);
}

export async function readTrancheEscrow(
  publicClient: PublicClient,
  deskAddress: Address,
  escrowId: Hex,
): Promise<OnchainTrancheEscrow> {
  const result = (await publicClient.readContract({
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'getTrancheEscrow',
    args: [escrowId],
  })) as {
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
  };

  return {
    maker: getAddress(result.maker),
    taker: getAddress(result.taker),
    makerToken: getAddress(result.makerToken),
    takerToken: getAddress(result.takerToken),
    takerStealthRecipient: getAddress(result.takerStealthRecipient),
    makerStealthRecipient: getAddress(result.makerStealthRecipient),
    makerChunks: [...result.makerChunks],
    takerChunks: [...result.takerChunks],
    minBlockInterval: BigInt(result.minBlockInterval),
    lastReleaseBlock: BigInt(result.lastReleaseBlock),
    releasedCount: Number(result.releasedCount),
  };
}

export async function executeOpenTrancheEscrow(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  verifiedQuote: VerifiedQuote,
  auditBundleHash: Hex,
  config: TrancheConfig,
): Promise<{ txHash: Hex; escrowId: Hex; blockNumber: bigint }> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');

  const bpsCheck = validateChunkBps(config.chunkBps);
  if (!bpsCheck.valid) throw new Error(bpsCheck.reason);
  const intervalCheck = validateMinBlockInterval(config.minBlockInterval);
  if (!intervalCheck.valid) throw new Error(intervalCheck.reason);

  const desk = getAddress(deskAddress);
  const takerStealth = getAddress(config.takerStealthRecipient);
  const makerStealth = getAddress(config.makerStealthRecipient);
  if (
    takerStealth === '0x0000000000000000000000000000000000000000' ||
    makerStealth === '0x0000000000000000000000000000000000000000'
  ) {
    throw new Error('Stealth recipient addresses must be non-zero');
  }

  const txHash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: desk,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'openTrancheEscrow',
    args: [
      verifiedQuote.quote,
      verifiedQuote.makerSignatureHex,
      verifiedQuote.makerPublicKeyHex,
      auditBundleHash,
      takerStealth,
      makerStealth,
      [...config.chunkBps],
      config.minBlockInterval,
    ],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`openTrancheEscrow transaction reverted (${txHash})`);
  }
  const logs = parseEventLogs({
    abi: QORE_DARK_DESK_ABI,
    logs: filterDeskLogs(receipt.logs, desk),
    eventName: 'TrancheEscrowOpened',
  });

  const escrowId = logs[0]?.args.escrowId;
  if (!escrowId) {
    throw new Error(`TrancheEscrowOpened event log missing from receipt (${txHash})`);
  }

  return { txHash, escrowId, blockNumber: receipt.blockNumber };
}

export async function executeReleaseTranche(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  escrowId: Hex,
): Promise<{ txHash: Hex; blockNumber: bigint; releasedCount: number; totalTranches: number }> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const desk = getAddress(deskAddress);

  const txHash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: desk,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'releaseTranche',
    args: [escrowId],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`releaseTranche transaction reverted (${txHash})`);
  }
  const logs = parseEventLogs({
    abi: QORE_DARK_DESK_ABI,
    logs: filterDeskLogs(receipt.logs, desk),
    eventName: 'TrancheReleased',
  });

  const releasedEvent = logs[0]?.args;
  if (!releasedEvent) {
    throw new Error(`TrancheReleased event log missing from receipt (${txHash})`);
  }

  return {
    txHash,
    blockNumber: receipt.blockNumber,
    releasedCount: Number(releasedEvent.releasedCount),
    totalTranches: Number(releasedEvent.totalTranches),
  };
}

export async function readDeskPqcKeyHash(
  publicClient: PublicClient,
  deskAddress: Address,
  party: Address,
): Promise<Hex> {
  return (await publicClient.readContract({
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'deskPqcKeyHash',
    args: [getAddress(party)],
  })) as Hex;
}

export async function registerDeskPqcKeyTx(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  pubKeyHex: Hex,
): Promise<Hex> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const txHash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: getAddress(deskAddress),
    abi: QORE_DARK_DESK_ABI,
    functionName: 'registerDeskPqcKey',
    args: [pubKeyHex],
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`registerDeskPqcKey transaction reverted (${txHash})`);
  }
  return txHash;
}

export async function executeSettleNettedEpoch(
  walletClient: WalletClient,
  publicClient: PublicClient,
  deskAddress: Address,
  batch: NettedEpochBatch,
  sigA: Hex,
  pubKeyA: Hex,
  sigB: Hex,
  pubKeyB: Hex,
): Promise<{
  txHash: Hex;
  batchId: Hex;
  blockNumber: bigint;
  fillCount: number;
  deltaCount: number;
}> {
  const account = walletClient.account;
  if (!account) throw new Error('Wallet account not connected');
  const desk = getAddress(deskAddress);

  const txHash = await walletClient.writeContract({
    account,
    chain: walletClient.chain ?? null,
    address: desk,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'settleNettedEpoch',
    args: [batch, sigA, pubKeyA, sigB, pubKeyB],
  });

  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  if (receipt.status !== 'success') {
    throw new Error(`settleNettedEpoch transaction reverted (${txHash})`);
  }

  const logs = parseEventLogs({
    abi: QORE_DARK_DESK_ABI,
    logs: filterDeskLogs(receipt.logs, desk),
    eventName: 'NettedEpochSettled',
  });

  const settledEvent = logs[0]?.args;
  if (!settledEvent) {
    throw new Error(`NettedEpochSettled event log missing from receipt (${txHash})`);
  }
  if (settledEvent.batchId.toLowerCase() !== batch.batchId.toLowerCase()) {
    throw new Error(
      `NettedEpochSettled batchId mismatch: expected ${batch.batchId}, got ${settledEvent.batchId}`,
    );
  }

  return {
    txHash,
    batchId: settledEvent.batchId,
    blockNumber: receipt.blockNumber,
    fillCount: Number(settledEvent.fillCount),
    deltaCount: Number(settledEvent.deltaCount),
  };
}

export function canQueueQuoteForNetting(
  queue: readonly NettedBatchQueueEntry[],
  quoteEntry: DecryptedDeskQuote,
  consumedQuoteHashes: ReadonlySet<string>,
): { ok: true } | { ok: false; reason: string } {
  const qHashLower = quoteEntry.verified.quoteHash.toLowerCase();
  if (consumedQuoteHashes.has(qHashLower)) {
    return { ok: false, reason: 'Cannot queue an already consumed quote for netting.' };
  }
  if (queue.some((item) => item.quoteEntry.verified.quoteHash.toLowerCase() === qHashLower)) {
    return { ok: false, reason: 'Quote is already queued in this Netted Batch.' };
  }
  if (queue.length >= PROTOCOL_CONSTANTS.maxNettedFills) {
    return {
      ok: false,
      reason: `Netting batch is at capacity (max ${PROTOCOL_CONSTANTS.maxNettedFills} fills).`,
    };
  }
  const firstQ = queue[0]?.quoteEntry.verified.quote;
  const nextQ = quoteEntry.verified.quote;
  if (
    firstQ &&
    (firstQ.maker.toLowerCase() !== nextQ.maker.toLowerCase() ||
      firstQ.roomId !== nextQ.roomId ||
      firstQ.roomEpoch !== nextQ.roomEpoch)
  ) {
    return {
      ok: false,
      reason: `Netting batch is locked to ${queue[0].quoteEntry.deskName} (Room #${firstQ.roomId.toString()}, epoch ${firstQ.roomEpoch.toString()}) — clear batch to switch Maker or Room.`,
    };
  }
  return { ok: true };
}

export function resolveNettingBatchTarget(
  queue: readonly NettedBatchQueueEntry[],
  uiRoomId: bigint,
  uiRoomEpoch: bigint,
  additionalLegs = 0,
): { roomId: bigint; roomEpoch: bigint } {
  if (queue.length + additionalLegs > PROTOCOL_CONSTANTS.maxNettedFills) {
    throw new Error(
      `Cannot stage ${additionalLegs} fill(s): queue (${queue.length}) + ${additionalLegs} exceeds max ${PROTOCOL_CONSTANTS.maxNettedFills} fills.`,
    );
  }
  if (queue.length > 0) {
    const firstQ = queue[0].quoteEntry.verified.quote;
    return { roomId: firstQ.roomId, roomEpoch: firstQ.roomEpoch };
  }
  return { roomId: uiRoomId, roomEpoch: uiRoomEpoch };
}

export function validateDemoNettedSettlement(
  batch: NettedEpochBatch,
  balances: readonly VaultTokenBalances[],
  queuedQuotes: readonly { quote: Quote; quoteHash: Hex }[],
  consumedQuoteHashes: ReadonlySet<string>,
  nowSec = BigInt(Math.floor(Date.now() / 1000)),
): void {
  if (batch.deadline <= nowSec) {
    throw new Error('Netted batch deadline has already expired');
  }
  if (queuedQuotes.length !== batch.fillCount) {
    throw new Error(
      `Netted batch fillCount (${batch.fillCount}) does not match queued quotes (${queuedQuotes.length})`,
    );
  }
  if (!Array.isArray(batch.consumedQuotes) || batch.consumedQuotes.length !== queuedQuotes.length) {
    throw new Error(
      `Netted batch consumedQuotes length (${batch.consumedQuotes?.length ?? 0}) does not match queued quotes (${queuedQuotes.length})`,
    );
  }

  const seenNonces = new Set<string>();
  const seenGroupIds = new Set<string>();
  for (let i = 0; i < queuedQuotes.length; i++) {
    const { quote: q, quoteHash } = queuedQuotes[i];
    assertQuoteNotConsumed(quoteHash, consumedQuoteHashes);
    if (q.deadline <= nowSec) {
      throw new Error(`Queued quote #${i + 1} deadline has already expired`);
    }
    const ref = batch.consumedQuotes[i];
    const makerNorm = getAddress(q.maker).toLowerCase();
    if (
      !ref ||
      getAddress(ref.maker).toLowerCase() !== makerNorm ||
      ref.nonce !== q.nonce ||
      ref.inventoryGroupId !== q.inventoryGroupId
    ) {
      throw new Error(`Netted batch consumedQuotes[${i}] does not match queued quote #${i + 1}`);
    }
    const nonceKey = `${makerNorm}:${ref.nonce.toString()}`;
    if (seenNonces.has(nonceKey)) {
      throw new Error(`Duplicate consumed quote nonce ${ref.nonce.toString()} in batch`);
    }
    seenNonces.add(nonceKey);

    if (ref.inventoryGroupId !== 0n) {
      const groupKey = `${makerNorm}:${ref.inventoryGroupId.toString()}`;
      if (seenGroupIds.has(groupKey)) {
        throw new Error(
          `Duplicate consumed inventoryGroupId ${ref.inventoryGroupId.toString()} in batch`,
        );
      }
      seenGroupIds.add(groupKey);
    }
  }

  const partyALower = getAddress(batch.partyA).toLowerCase();
  for (const d of batch.deltas) {
    if (getAddress(d.from).toLowerCase() === partyALower) {
      const tokCfg = getTokenByAddress(d.token);
      const row = tokCfg ? balances.find((b) => b.symbol === tokCfg.symbol) : undefined;
      if (!tokCfg || !row || row.vaultBalance < d.amount) {
        throw new Error(
          `Insufficient DarkVault ${tokCfg?.symbol ?? d.token} balance for net outflow`,
        );
      }
    }
  }
}

/**
 * Local PQC Sandbox Maker co-signing: seals the `netting-propose` envelope with ML-KEM-1024,
 * unseals as the target Sandbox Maker, verifies every quote's ML-DSA-87 signature and exact
 * `computeNetDeltas` parity, co-signs `hashNettedBatch` with the Maker's real ML-DSA-87 key,
 * and returns a sealed `netting-cosign` envelope verified by the Taker.
 */
export async function cosignNettedBatchWithSandboxMaker(
  proposal: NettingProposalPayload,
  takerKemKeys: KemSecretKey,
  chainId: number,
  deskAddress: Address,
  auditorKemRecipient?: KemRecipient,
): Promise<{
  proposalEnvelope: SealedEnvelope;
  cosignEnvelope: SealedEnvelope;
  cosign: NettingCosignPayload;
}> {
  const targetPartyB = getAddress(proposal.batch.partyB).toLowerCase();
  const matchedProfile = SANDBOX_MAKER_PROFILES.find(
    (p) => deriveDeterministicIdentity(p.seedLabel).address.toLowerCase() === targetPartyB,
  );
  if (!matchedProfile) {
    throw new Error(`No sandbox Maker identity found for partyB ${proposal.batch.partyB}`);
  }
  const makerId = deriveDeterministicIdentity(matchedProfile.seedLabel);
  const auditor = proposal.batch.roomId !== 0n ? auditorKemRecipient : undefined;

  const proposalEnvelope = await sealNettingEnvelope(
    proposal,
    [makerId.kemRecipient],
    auditor,
  );

  const expectedEpoch =
    proposal.batch.roomId === 0n ? undefined : proposal.batch.roomEpoch;
  const unsealedProposal = await unsealNettingEnvelope(
    proposalEnvelope,
    makerId.kemKeys,
    expectedEpoch,
  );
  if (unsealedProposal.kind !== 'netting-propose') {
    throw new Error('Unexpected payload kind while unsealing sandbox netting proposal');
  }

  const batch = unsealedProposal.batch;
  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  if (batch.deadline <= nowSec) {
    throw new Error('Netted batch deadline expired');
  }
  if (unsealedProposal.quotes.length !== batch.fillCount) {
    throw new Error('Netted batch fillCount mismatch');
  }
  if (
    !Array.isArray(batch.consumedQuotes) ||
    batch.consumedQuotes.length !== unsealedProposal.quotes.length
  ) {
    throw new Error('Netted batch consumedQuotes count mismatch');
  }

  for (let i = 0; i < unsealedProposal.quotes.length; i++) {
    const rec = unsealedProposal.quotes[i];
    const q = rec.quote;
    if (getAddress(q.maker).toLowerCase() !== makerId.address.toLowerCase()) {
      throw new Error(`Quote #${i} maker mismatch`);
    }
    if (getAddress(q.taker).toLowerCase() !== getAddress(batch.partyA).toLowerCase()) {
      throw new Error(`Quote #${i} taker mismatch`);
    }
    if (q.deadline <= nowSec) {
      throw new Error(`Quote #${i} deadline expired`);
    }
    if (batch.deadline > q.deadline) {
      throw new Error(`Batch deadline exceeds quote #${i} deadline`);
    }
    const ref = batch.consumedQuotes[i];
    if (
      !ref ||
      getAddress(ref.maker).toLowerCase() !== getAddress(q.maker).toLowerCase() ||
      ref.nonce !== q.nonce ||
      ref.inventoryGroupId !== q.inventoryGroupId
    ) {
      throw new Error(`Netted batch consumedQuotes[${i}] does not match quotes[${i}]`);
    }
    const qHash = hashQuote(chainId, deskAddress, q);
    if (qHash.toLowerCase() !== rec.quoteHash.toLowerCase()) {
      throw new Error(`Quote #${i} hash mismatch`);
    }
    if (
      !pqVerify(
        makerId.pqcKeys.publicKey,
        hexToBytes(qHash),
        hexToBytes(rec.makerSignatureHex),
      )
    ) {
      throw new Error(`Quote #${i} failed Maker ML-DSA-87 verification`);
    }
  }

  const expectedCalc: NettingCalculation = computeNetDeltas(
    unsealedProposal.quotes.map((r) => r.quote),
    batch.partyA,
    batch.partyB,
  );
  if (expectedCalc.deltas.length !== batch.deltas.length) {
    throw new Error('Netted deltas count mismatch in sandbox co-sign verification');
  }
  for (let i = 0; i < expectedCalc.deltas.length; i++) {
    const exp = expectedCalc.deltas[i];
    const act = batch.deltas.find(
      (d) => d.token.toLowerCase() === exp.token.toLowerCase(),
    );
    if (
      !act ||
      getAddress(act.from).toLowerCase() !== getAddress(exp.from).toLowerCase() ||
      getAddress(act.to).toLowerCase() !== getAddress(exp.to).toLowerCase() ||
      act.amount !== exp.amount
    ) {
      throw new Error(`Netted delta mismatch for token ${exp.token}`);
    }
  }

  const signed = signNettedBatch(
    batch,
    chainId,
    deskAddress,
    makerId.pqcKeys.secretKey,
    makerId.pqcKeys.publicKey,
  );

  const cosignPayload: NettingCosignPayload = {
    version: 1,
    kind: 'netting-cosign',
    batchId: batch.batchId,
    roomId: batch.roomId,
    roomEpoch: batch.roomEpoch,
    batchHash: signed.batchHash,
    partyA: getAddress(batch.partyA),
    partyB: makerId.address,
    makerSignatureHex: signed.signatureHex,
    makerPublicKeyHex: signed.publicKeyHex,
    createdAt: Math.floor(Date.now() / 1000),
  };

  const cosignEnvelope = await sealNettingEnvelope(
    cosignPayload,
    [unsealedProposal.takerKemRecipient],
    auditor,
  );

  const unsealedCosign = await unsealNettingEnvelope(
    cosignEnvelope,
    takerKemKeys,
    expectedEpoch,
  );
  if (unsealedCosign.kind !== 'netting-cosign') {
    throw new Error('Unexpected payload kind in sandbox co-sign response');
  }

  const expectedBatchHash = hashNettedBatch(chainId, deskAddress, batch);
  if (unsealedCosign.batchHash.toLowerCase() !== expectedBatchHash.toLowerCase()) {
    throw new Error('Maker co-signature batchHash mismatch');
  }
  if (
    !verifyNettedBatchSignature(
      batch,
      chainId,
      deskAddress,
      unsealedCosign.makerSignatureHex,
      unsealedCosign.makerPublicKeyHex,
    )
  ) {
    throw new Error('Maker ML-DSA-87 co-signature failed verification');
  }

  return {
    proposalEnvelope,
    cosignEnvelope,
    cosign: unsealedCosign,
  };
}

export function buildDemoSeededVaultBalances(): VaultTokenBalances[] {
  return [
    {
      symbol: 'QOR',
      address: TOKENS.QOR.address,
      decimals: TOKENS.QOR.decimals,
      isNative: true,
      vaultBalance: 50_000n * 10n ** 18n,
      walletBalance: 12_500n * 10n ** 18n,
    },
    {
      symbol: 'fUSD',
      address: TOKENS.fUSD.address,
      decimals: TOKENS.fUSD.decimals,
      isNative: false,
      vaultBalance: 250_000n * 10n ** 6n,
      walletBalance: 75_000n * 10n ** 6n,
    },
    {
      symbol: 'fETH',
      address: TOKENS.fETH.address,
      decimals: TOKENS.fETH.decimals,
      isNative: false,
      vaultBalance: 80n * 10n ** 18n,
      walletBalance: 20n * 10n ** 18n,
    },
    {
      symbol: 'fBTC',
      address: TOKENS.fBTC.address,
      decimals: TOKENS.fBTC.decimals,
      isNative: false,
      vaultBalance: 3n * 10n ** 8n,
      walletBalance: 1n * 10n ** 8n,
    },
  ];
}

export { computeKemKeyHash };
