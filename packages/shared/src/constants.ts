import type { Address } from 'viem';
import {
  ERC20_ABI,
  IQORE_PQC_ABI,
  PRECOMPILE_ADDRESSES,
  qorechainTestnet,
} from '@qorechain/evm';
import { NETWORKS } from '@qorechain/sdk';
import {
  ML_KEM_1024_CIPHERTEXT_LENGTH,
  ML_KEM_1024_PUBLIC_KEY_LENGTH,
  ML_KEM_1024_SECRET_KEY_LENGTH,
  ALGORITHM_ML_KEM_1024,
} from '@qorechain/qoreseal';
import {
  ALGORITHM_ML_DSA_87,
  ML_DSA_87_PUBLIC_KEY_LENGTH,
  ML_DSA_87_SECRET_KEY_LENGTH,
  ML_DSA_87_SIGNATURE_LENGTH,
} from '@qorechain/qoresign';

export const CHAIN_CONFIG = {
  name: 'QoreChain Diana Testnet',
  cosmosChainId: NETWORKS.testnet.chainId,
  evmChainId: 9800,
  evmChainIdHex: '0x2648',
  evmRpcUrl: NETWORKS.testnet.endpoints.evmRpc,
  evmWsUrl: NETWORKS.testnet.endpoints.evmWs ?? 'wss://evm-ws-testnet.qore.host',
  tendermintRpcUrl: NETWORKS.testnet.endpoints.rpc,
  restUrl: NETWORKS.testnet.endpoints.rest,
  explorerUrl: 'https://explore.qore.network',
  bech32Prefix: NETWORKS.testnet.bech32.account,
} as const;

export interface TokenConfig {
  readonly symbol: 'QOR' | 'fUSD' | 'fETH' | 'fBTC';
  readonly name: string;
  readonly address: Address;
  readonly decimals: number;
  readonly cosmosDenom: string;
  readonly isNative: boolean;
}

export const NATIVE_TOKEN_SENTINEL: Address =
  '0x0000000000000000000000000000000000000000';

export const TOKENS = {
  QOR: {
    symbol: 'QOR',
    name: 'QoreChain',
    address: NATIVE_TOKEN_SENTINEL,
    decimals: 18,
    cosmosDenom: 'uqor',
    isNative: true,
  },
  fUSD: {
    symbol: 'fUSD',
    name: 'Fest USD',
    address: '0x97143B771D34ddb9130b807b135Ae675A5a963CA',
    decimals: 6,
    cosmosDenom: 'erc20:0x97143B771D34ddb9130b807b135Ae675A5a963CA',
    isNative: false,
  },
  fETH: {
    symbol: 'fETH',
    name: 'Fest ETH',
    address: '0x02292293c13880a26242690eb70a0e42B8E91c28',
    decimals: 18,
    cosmosDenom: 'erc20:0x02292293c13880a26242690eb70a0e42B8E91c28',
    isNative: false,
  },
  fBTC: {
    symbol: 'fBTC',
    name: 'Fest BTC',
    address: '0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A',
    decimals: 8,
    cosmosDenom: 'erc20:0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A',
    isNative: false,
  },
} as const satisfies Record<string, TokenConfig>;

export type TokenSymbol = keyof typeof TOKENS;

export const PRECOMPILES = {
  crossVmBridge: PRECOMPILE_ADDRESSES.crossVmBridge,
  pqcVerify: PRECOMPILE_ADDRESSES.pqcVerify,
  pqcKeyStatus: PRECOMPILE_ADDRESSES.pqcKeyStatus,
  aiRiskScore: PRECOMPILE_ADDRESSES.aiRiskScore,
  aiAnomalyCheck: PRECOMPILE_ADDRESSES.aiAnomalyCheck,
  rlConsensusParams: PRECOMPILE_ADDRESSES.rlConsensusParams,
} as const;

export const PQC_CONSTANTS = {
  algorithmMlDsa87: ALGORITHM_ML_DSA_87,
  mlDsa87PublicKeyLength: ML_DSA_87_PUBLIC_KEY_LENGTH,
  mlDsa87SecretKeyLength: ML_DSA_87_SECRET_KEY_LENGTH,
  mlDsa87SignatureLength: ML_DSA_87_SIGNATURE_LENGTH,
  algorithmMlKem1024: ALGORITHM_ML_KEM_1024,
  mlKem1024PublicKeyLength: ML_KEM_1024_PUBLIC_KEY_LENGTH,
  mlKem1024SecretKeyLength: ML_KEM_1024_SECRET_KEY_LENGTH,
  mlKem1024CiphertextLength: ML_KEM_1024_CIPHERTEXT_LENGTH,
} as const;

export const PROTOCOL_CONSTANTS = {
  maxQuoteTtlSeconds: 300,
  bondWithdrawCooldownSeconds: 360,
  slashBps: 500,
  bpsDenominator: 10_000,
  minTranches: 2,
  maxTranches: 5,
  minTrancheBlockInterval: 1n,
  maxTrancheBlockInterval: 1000n,
  maxNettedDeltas: 16,
  minNettedFills: 2,
  maxNettedFills: 64,
  auditorBundleTtlSeconds: 86_400,
  openRoomId: 0n,
  rfqSealPurpose: 'qoredark-rfq-v1',
  quoteSealPurpose: 'qoredark-quote-v1',
  auditSealPurpose: 'qoredark-audit-v1',
  nettingSealPurpose: 'qoredark-netting-v1',
} as const;

/**
 * Live Chain 9800 IQorePQC precompile ABI (verified against https://evm-testnet.qore.host).
 * Note: @qorechain/evm@0.14.0's bundled IQORE_PQC_ABI omits the 4th output `possessionProven`
 * on `pqcKeyStatus(address)`, whereas live Chain 9800 (and @qorechain/evm main) returns 4 values:
 * `(bool registered, uint8 algorithmId, bytes pubkey, bool possessionProven)`.
 */
export const QORE_PQC_ABI = [
  {
    type: 'function',
    name: 'pqcVerify',
    stateMutability: 'view',
    inputs: [
      { name: 'pubkey', type: 'bytes' },
      { name: 'signature', type: 'bytes' },
      { name: 'message', type: 'bytes' },
    ],
    outputs: [{ name: 'valid', type: 'bool' }],
  },
  {
    type: 'function',
    name: 'pqcKeyStatus',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [
      { name: 'registered', type: 'bool' },
      { name: 'algorithmId', type: 'uint8' },
      { name: 'pubkey', type: 'bytes' },
      { name: 'possessionProven', type: 'bool' },
    ],
  },
] as const;

export const PRECOMPILE_SELECTORS = {
  pqcVerify: '0xf52bde0a',
  pqcKeyStatus: '0x850dfe51',
} as const;

export { ERC20_ABI, IQORE_PQC_ABI, qorechainTestnet };
