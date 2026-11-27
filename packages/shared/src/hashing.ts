import {
  encodeAbiParameters,
  getAddress,
  hexToBytes,
  isHex,
  keccak256,
  toBytes,
  type Address,
  type Hex,
} from 'viem';
import { PQC_CONSTANTS } from './constants.js';
import { EnvelopeValidationError, type KemRecipient, type Quote } from './types.js';

export const QUOTE_TYPEHASH_SIGNATURE =
  'Quote(bytes32 rfqId,uint256 roomId,uint64 roomEpoch,address maker,address taker,address makerToken,uint256 makerAmount,address takerToken,uint256 takerAmount,uint64 deadline,uint64 nonce,uint64 inventoryGroupId)';

export const QUOTE_TYPEHASH: Hex = keccak256(toBytes(QUOTE_TYPEHASH_SIGNATURE));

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
