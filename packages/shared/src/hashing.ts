import {
  concatBytes,
  encodeAbiParameters,
  getAddress,
  hexToBytes,
  isHex,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { PQC_CONSTANTS, PROTOCOL_CONSTANTS } from './constants.js';
import {
  EnvelopeValidationError,
  type KemRecipient,
  type NetDelta,
  type NettedEpochBatch,
  type NettingCalculation,
  type NettingTokenFlow,
  type Quote,
} from './types.js';

export const QUOTE_TYPEHASH_SIGNATURE =
  'Quote(bytes32 rfqId,uint256 roomId,uint64 roomEpoch,address maker,address taker,address makerToken,uint256 makerAmount,address takerToken,uint256 takerAmount,uint64 deadline,uint64 nonce,uint64 inventoryGroupId)';

export const QUOTE_TYPEHASH: Hex = keccak256(toBytes(QUOTE_TYPEHASH_SIGNATURE));

export const NET_DELTA_TYPEHASH_SIGNATURE =
  'NetDelta(address token,address from,address to,uint256 amount)';

export const NET_DELTA_TYPEHASH: Hex = keccak256(toBytes(NET_DELTA_TYPEHASH_SIGNATURE));

export const CONSUMED_QUOTE_REF_TYPEHASH_SIGNATURE =
  'ConsumedQuoteRef(address maker,uint64 nonce,uint64 inventoryGroupId)';

export const CONSUMED_QUOTE_REF_TYPEHASH: Hex = keccak256(
  toBytes(CONSUMED_QUOTE_REF_TYPEHASH_SIGNATURE),
);

export const NETTED_BATCH_TYPEHASH_SIGNATURE =
  'NettedEpochBatch(uint256 chainId,address desk,bytes32 batchId,uint256 roomId,uint64 roomEpoch,address partyA,address partyB,bytes32 deltasHash,bytes32 consumedQuotesHash,uint32 fillCount,uint64 nonce,uint64 deadline,bytes32 auditBundleHash)';

export const NETTED_BATCH_TYPEHASH: Hex = keccak256(toBytes(NETTED_BATCH_TYPEHASH_SIGNATURE));

const MAX_UINT32 = 0xffffffff;
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_UINT256 = (1n << 256n) - 1n;
const BYTES32_REGEX = /^0x[0-9a-fA-F]{64}$/;

export function assertBytes32Hex(value: unknown, fieldName: string): Hex {
  if (typeof value !== 'string' || !BYTES32_REGEX.test(value)) {
    throw new EnvelopeValidationError(`Invalid bytes32 hex for ${fieldName}`);
  }
  return value.toLowerCase() as Hex;
}

export function assertEvenHexBytes(value: unknown, fieldName: string): Uint8Array {
  if (typeof value !== 'string' || !isHex(value, { strict: true }) || (value.length - 2) % 2 !== 0) {
    throw new EnvelopeValidationError(`Invalid hex byte string for ${fieldName}`);
  }
  return hexToBytes(value);
}

export function assertAddress(value: unknown, fieldName: string): Address {
  if (typeof value !== 'string') {
    throw new EnvelopeValidationError(`Invalid address for ${fieldName}`);
  }
  try {
    return getAddress(value);
  } catch {
    throw new EnvelopeValidationError(`Invalid address for ${fieldName}: ${value}`);
  }
}

export function assertUint32(value: number, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_UINT32) {
    throw new EnvelopeValidationError(`Out-of-range uint32 for ${fieldName}`);
  }
  return value;
}

export function assertUint64(value: bigint, fieldName: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT64) {
    throw new EnvelopeValidationError(`Out-of-range uint64 for ${fieldName}`);
  }
  return value;
}

export function assertUint256(value: bigint, fieldName: string): bigint {
  if (typeof value !== 'bigint' || value < 0n || value > MAX_UINT256) {
    throw new EnvelopeValidationError(`Out-of-range uint256 for ${fieldName}`);
  }
  return value;
}

export function parseBigIntDecimal(value: unknown, fieldName: string): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new EnvelopeValidationError(`Invalid uint decimal string for ${fieldName}`);
  }
  return BigInt(value);
}

/**
 * Computes the canonical flat ABI-encoded quote digest matching Solidity `QoreDarkDesk.quoteHash`.
 */
export function hashQuote(
  chainId: number | bigint,
  contractAddr: Address | Hex,
  quote: Quote,
): Hex {
  const chainIdBig = typeof chainId === 'bigint' ? chainId : BigInt(chainId);
  if (chainIdBig <= 0n || chainIdBig > MAX_UINT256) {
    throw new EnvelopeValidationError(`Invalid EVM chainId: ${String(chainId)}`);
  }

  const desk = assertAddress(contractAddr, 'contractAddr');
  const rfqId = assertBytes32Hex(quote.rfqId, 'quote.rfqId');
  const roomId = assertUint256(quote.roomId, 'quote.roomId');
  const roomEpoch = assertUint64(quote.roomEpoch, 'quote.roomEpoch');
  const maker = assertAddress(quote.maker, 'quote.maker');
  const taker = assertAddress(quote.taker, 'quote.taker');
  const makerToken = assertAddress(quote.makerToken, 'quote.makerToken');
  const makerAmount = assertUint256(quote.makerAmount, 'quote.makerAmount');
  const takerToken = assertAddress(quote.takerToken, 'quote.takerToken');
  const takerAmount = assertUint256(quote.takerAmount, 'quote.takerAmount');
  const deadline = assertUint64(quote.deadline, 'quote.deadline');
  const nonce = assertUint64(quote.nonce, 'quote.nonce');
  const inventoryGroupId = assertUint64(quote.inventoryGroupId, 'quote.inventoryGroupId');

  const encoded = encodeAbiParameters(
    [
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'uint64' },
      { type: 'address' },
      { type: 'address' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'uint256' },
      { type: 'uint64' },
      { type: 'uint64' },
      { type: 'uint64' },
    ],
    [
      QUOTE_TYPEHASH,
      chainIdBig,
      desk,
      rfqId,
      roomId,
      roomEpoch,
      maker,
      taker,
      makerToken,
      makerAmount,
      takerToken,
      takerAmount,
      deadline,
      nonce,
      inventoryGroupId,
    ],
  );

  return keccak256(encoded);
}

/**
 * Computes exact BigInt bilateral net token deltas across 2..64 offsetting quotes between `partyA` and `partyB`.
 */
export function computeNetDeltas(
  quotes: readonly Quote[],
  partyA: Address,
  partyB: Address,
): NettingCalculation {
  const normA = assertAddress(partyA, 'partyA');
  const normB = assertAddress(partyB, 'partyB');
  if (normA.toLowerCase() === normB.toLowerCase()) {
    throw new EnvelopeValidationError('Netting counterparties partyA and partyB must differ');
  }
  if (!Array.isArray(quotes)) {
    throw new EnvelopeValidationError('Netting quotes must be an array');
  }
  if (
    quotes.length < PROTOCOL_CONSTANTS.minNettedFills ||
    quotes.length > PROTOCOL_CONSTANTS.maxNettedFills
  ) {
    throw new EnvelopeValidationError(
      `Netted epoch requires between ${PROTOCOL_CONSTANTS.minNettedFills} and ${PROTOCOL_CONSTANTS.maxNettedFills} fills (got ${quotes.length})`,
    );
  }

  const flowMap = new Map<string, { token: Address; grossAtoB: bigint; grossBtoA: bigint }>();
  const addFlow = (token: Address, isAtoB: boolean, amount: bigint) => {
    const key = token.toLowerCase();
    let entry = flowMap.get(key);
    if (!entry) {
      entry = { token, grossAtoB: 0n, grossBtoA: 0n };
      flowMap.set(key, entry);
    }
    if (isAtoB) {
      entry.grossAtoB += amount;
    } else {
      entry.grossBtoA += amount;
    }
  };

  for (let i = 0; i < quotes.length; i++) {
    const q = quotes[i];
    const maker = assertAddress(q.maker, `quotes[${i}].maker`);
    const taker = assertAddress(q.taker, `quotes[${i}].taker`);
    const makerToken = assertAddress(q.makerToken, `quotes[${i}].makerToken`);
    const takerToken = assertAddress(q.takerToken, `quotes[${i}].takerToken`);
    const makerAmount = assertUint256(q.makerAmount, `quotes[${i}].makerAmount`);
    const takerAmount = assertUint256(q.takerAmount, `quotes[${i}].takerAmount`);

    if (makerAmount <= 0n || takerAmount <= 0n) {
      throw new EnvelopeValidationError(`quotes[${i}] amounts must be positive`);
    }
    if (makerToken.toLowerCase() === takerToken.toLowerCase()) {
      throw new EnvelopeValidationError(`quotes[${i}] makerToken and takerToken must differ`);
    }

    const makerIsA = maker.toLowerCase() === normA.toLowerCase();
    const makerIsB = maker.toLowerCase() === normB.toLowerCase();
    const takerIsA = taker.toLowerCase() === normA.toLowerCase();
    const takerIsB = taker.toLowerCase() === normB.toLowerCase();

    if (makerIsA && takerIsB) {
      addFlow(makerToken, true, makerAmount);
      addFlow(takerToken, false, takerAmount);
    } else if (makerIsB && takerIsA) {
      addFlow(makerToken, false, makerAmount);
      addFlow(takerToken, true, takerAmount);
    } else {
      throw new EnvelopeValidationError(
        `quotes[${i}] counterparties (${maker}, ${taker}) do not match (${normA}, ${normB})`,
      );
    }
  }

  const sortedKeys = Array.from(flowMap.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const tokenFlows: NettingTokenFlow[] = [];
  const deltas: NetDelta[] = [];

  for (const key of sortedKeys) {
    const entry = flowMap.get(key)!;
    const diff = entry.grossAtoB - entry.grossBtoA;
    let netDelta: NetDelta | null = null;
    if (diff > 0n) {
      netDelta = { token: entry.token, from: normA, to: normB, amount: diff };
      deltas.push(netDelta);
    } else if (diff < 0n) {
      netDelta = { token: entry.token, from: normB, to: normA, amount: -diff };
      deltas.push(netDelta);
    }
    tokenFlows.push({
      token: entry.token,
      grossAtoB: entry.grossAtoB,
      grossBtoA: entry.grossBtoA,
      netDelta,
    });
  }

  if (deltas.length > PROTOCOL_CONSTANTS.maxNettedDeltas) {
    throw new EnvelopeValidationError(
      `Netted epoch delta count ${deltas.length} exceeds MAX_NETTED_DELTAS (${PROTOCOL_CONSTANTS.maxNettedDeltas})`,
    );
  }

  const fillCount = quotes.length;
  const grossLegCount = fillCount * 2;
  const netDeltaCount = deltas.length;
  const compressionRatio =
    netDeltaCount > 0 ? Number((grossLegCount / netDeltaCount).toFixed(2)) : grossLegCount;

  return {
    partyA: normA,
    partyB: normB,
    fillCount,
    grossLegCount,
    netDeltaCount,
    compressionRatio,
    deltas,
    tokenFlows,
  };
}

/**
 * Computes the canonical flat ABI-encoded netted epoch batch digest matching Solidity `QoreDarkDesk.nettedBatchHash`.
 */
export function hashNettedBatch(
  chainId: number | bigint,
  contractAddr: Address | Hex,
  batch: NettedEpochBatch,
): Hex {
  const chainIdBig = typeof chainId === 'bigint' ? chainId : BigInt(chainId);
  if (chainIdBig <= 0n || chainIdBig > MAX_UINT256) {
    throw new EnvelopeValidationError(`Invalid EVM chainId: ${String(chainId)}`);
  }

  const desk = assertAddress(contractAddr, 'contractAddr');
  const batchId = assertBytes32Hex(batch.batchId, 'batch.batchId');
  const roomId = assertUint256(batch.roomId, 'batch.roomId');
  const roomEpoch = assertUint64(batch.roomEpoch, 'batch.roomEpoch');
  const partyA = assertAddress(batch.partyA, 'batch.partyA');
  const partyB = assertAddress(batch.partyB, 'batch.partyB');
  const deadline = assertUint64(batch.deadline, 'batch.deadline');
  const nonce = assertUint64(batch.nonce, 'batch.nonce');
  const fillCount = assertUint32(batch.fillCount, 'batch.fillCount');
  const auditBundleHash = assertBytes32Hex(batch.auditBundleHash, 'batch.auditBundleHash');

  if (!Array.isArray(batch.deltas)) {
    throw new EnvelopeValidationError('batch.deltas must be an array');
  }
  if (!Array.isArray(batch.consumedQuotes)) {
    throw new EnvelopeValidationError('batch.consumedQuotes must be an array');
  }

  const deltaHashes = batch.deltas.map((d, i) => {
    const token = assertAddress(d.token, `batch.deltas[${i}].token`);
    const from = assertAddress(d.from, `batch.deltas[${i}].from`);
    const to = assertAddress(d.to, `batch.deltas[${i}].to`);
    const amount = assertUint256(d.amount, `batch.deltas[${i}].amount`);
    const encodedDelta = encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        { type: 'uint256' },
      ],
      [NET_DELTA_TYPEHASH, token, from, to, amount],
    );
    return hexToBytes(keccak256(encodedDelta));
  });

  const deltasHash = keccak256(concatBytes(deltaHashes));

  const refHashes = batch.consumedQuotes.map((r, i) => {
    const maker = assertAddress(r.maker, `batch.consumedQuotes[${i}].maker`);
    const nonceVal = assertUint64(r.nonce, `batch.consumedQuotes[${i}].nonce`);
    const inventoryGroupId = assertUint64(
      r.inventoryGroupId,
      `batch.consumedQuotes[${i}].inventoryGroupId`,
    );
    const encodedRef = encodeAbiParameters(
      [
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint64' },
        { type: 'uint64' },
      ],
      [CONSUMED_QUOTE_REF_TYPEHASH, maker, nonceVal, inventoryGroupId],
    );
    return hexToBytes(keccak256(encodedRef));
  });

  const consumedQuotesHash = keccak256(concatBytes(refHashes));

  const encodedBatch = encodeAbiParameters(
    [
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'uint256' },
      { type: 'uint64' },
      { type: 'address' },
      { type: 'address' },
      { type: 'bytes32' },
      { type: 'bytes32' },
      { type: 'uint32' },
      { type: 'uint64' },
      { type: 'uint64' },
      { type: 'bytes32' },
    ],
    [
      NETTED_BATCH_TYPEHASH,
      chainIdBig,
      desk,
      batchId,
      roomId,
      roomEpoch,
      partyA,
      partyB,
      deltasHash,
      consumedQuotesHash,
      fillCount,
      nonce,
      deadline,
      auditBundleHash,
    ],
  );

  return keccak256(encodedBatch);
}

/**
 * Computes `tradeId = keccak256(abi.encode(qHash, auditBundleHash, blockNumber))` matching Solidity `fillQuote`.
 */
export function computeTradeId(
  quoteHash: Hex,
  auditBundleHash: Hex,
  blockNumber: bigint,
): Hex {
  const qHash = assertBytes32Hex(quoteHash, 'quoteHash');
  const auditHash = assertBytes32Hex(auditBundleHash, 'auditBundleHash');
  const blockNum = assertUint256(blockNumber, 'blockNumber');

  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }],
      [qHash, auditHash, blockNum],
    ),
  );
}

/**
 * Computes `keccak256(mlkemPublicKey)` (`bytes32`) used for relay routing & on-chain `auditorKemKeyHash`.
 */
export function computeKemKeyHash(recipient: KemRecipient | Uint8Array): Hex {
  const pubKey = recipient instanceof Uint8Array ? recipient : recipient.mlkemPublicKey;
  if (
    !(pubKey instanceof Uint8Array) ||
    pubKey.length !== PQC_CONSTANTS.mlKem1024PublicKeyLength
  ) {
    throw new EnvelopeValidationError(
      `Invalid ML-KEM-1024 public key length: expected ${PQC_CONSTANTS.mlKem1024PublicKeyLength}, got ${pubKey?.length ?? 0}`,
    );
  }
  return keccak256(pubKey);
}

/**
 * Computes `keccak256(mlDsa87PublicKey)` (`bytes32`) matching Solidity `deskPqcKeyHash` and `PqcLib`.
 */
export function computePqcKeyHash(pubKey: Uint8Array | Hex): Hex {
  const bytes =
    typeof pubKey === 'string' ? assertEvenHexBytes(pubKey, 'pqcPublicKey') : pubKey;
  if (!(bytes instanceof Uint8Array) || bytes.length !== PQC_CONSTANTS.mlDsa87PublicKeyLength) {
    throw new EnvelopeValidationError(
      `Invalid ML-DSA-87 public key length: expected ${PQC_CONSTANTS.mlDsa87PublicKeyLength}, got ${bytes?.length ?? 0}`,
    );
  }
  return keccak256(bytes);
}
