import {
  concatBytes,
  createPublicClient,
  defineChain,
  getAddress,
  hexToBytes,
  http,
  keccak256,
  toBytes,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createConfig } from 'wagmi';
import { connectorsForWallets } from '@rainbow-me/rainbowkit';
import { injectedWallet, metaMaskWallet } from '@rainbow-me/rainbowkit/wallets';
import { qorexWallet } from '@qorechain/qorex-rainbowkit';
import { generateSealKeys, recipientOf, sealKeysFromSeed } from '@qorechain/qoreseal';
import { pqKeyFromSeed } from '@qorechain/qoresign';
import {
  CHAIN_CONFIG,
  PRECOMPILES,
  QORE_PQC_ABI,
  TOKENS,
  computeKemKeyHash,
  computePqcKeyHash,
  type KemRecipient,
  type KemSecretKey,
  type TokenConfig,
  type TokenSymbol,
} from '@qoredark/shared';

export const DEFAULT_RELAY_HTTP_URL =
  process.env.NEXT_PUBLIC_RELAY_HTTP_URL ?? 'http://localhost:8787';

export const DEFAULT_RELAY_WS_URL =
  process.env.NEXT_PUBLIC_RELAY_WS_URL ?? 'ws://localhost:8787/ws';

export const PLACEHOLDER_DESK_ADDRESS: Address =
  '0x0000000000000000000000000000000000009800';

export const DEFAULT_DESK_ADDRESS: Address = getAddress(
  (process.env.NEXT_PUBLIC_DESK_ADDRESS ?? PLACEHOLDER_DESK_ADDRESS) as Address,
);

export const DEFAULT_AUDITOR_SEED_LABEL = 'qoredark:default-auditor-ml-kem-1024-v1';
export const DEFAULT_DEMO_TAKER_SEED_LABEL = 'qoredark:demo-taker-session-v1';

export const SANDBOX_MAKER_SEEDS = {
  atlas: 'qoredark:maker:atlas-tight-desk-v1',
  bastion: 'qoredark:maker:bastion-block-desk-v1',
  vanguard: 'qoredark:maker:vanguard-rwa-desk-v1',
} as const;

export const TOKEN_LIST: readonly TokenConfig[] = [
  TOKENS.QOR,
  TOKENS.fUSD,
  TOKENS.fETH,
  TOKENS.fBTC,
];

/**
 * QoreChain Diana Testnet (EVM Chain 9800) defined explicitly via `viem.defineChain`
 * to avoid `@qorechain/evm@0.14.0`'s older `Chain` type mismatch with `viem@2.58+`.
 */
export const qorechainDiana = defineChain({
  id: CHAIN_CONFIG.evmChainId,
  name: CHAIN_CONFIG.name,
  nativeCurrency: {
    name: 'QOR',
    symbol: 'QOR',
    decimals: 18,
  },
  rpcUrls: {
    default: {
      http: [CHAIN_CONFIG.evmRpcUrl],
      webSocket: [CHAIN_CONFIG.evmWsUrl],
    },
  },
  blockExplorers: {
    default: {
      name: 'QoreChain Explorer',
      url: CHAIN_CONFIG.explorerUrl,
    },
  },
  testnet: true,
});

export { qorexWallet };

export function createQoredarkWagmiConfig(
  projectId = process.env.NEXT_PUBLIC_WC_PROJECT_ID ?? 'qoredark-diana-9800',
) {
  const connectors = connectorsForWallets(
    [
      {
        groupName: 'Recommended',
        wallets: [() => qorexWallet({ pollAccountsOnFocus: true })],
      },
      {
        groupName: 'Standard EVM Wallets',
        wallets: [injectedWallet, metaMaskWallet],
      },
    ],
    {
      appName: 'QoreDark — Post-Quantum Dark RFQ & OTC Desk',
      projectId,
    },
  );

  return createConfig({
    connectors,
    chains: [qorechainDiana],
    transports: {
      [qorechainDiana.id]: http(CHAIN_CONFIG.evmRpcUrl),
    },
    ssr: true,
  });
}

export interface DerivedPqcIdentity {
  seedLabel: string;
  address: Address;
  evmPrivateKey: Hex;
  kemKeys: KemSecretKey;
  kemRecipient: KemRecipient;
  kemKeyHash: Hex;
  pqcKeys: {
    algorithmId: number;
    publicKey: Uint8Array;
    secretKey: Uint8Array;
  };
  pqcKeyHash: Hex;
}

const identityCache = new Map<string, DerivedPqcIdentity>();

/**
 * Derives deterministic ML-KEM-1024 + X25519, ML-DSA-87, and EVM keys in-browser
 * using the exact domain-separation formula used by `@qoredark/maker-sdk` and `apps/relay`.
 */
export function deriveDeterministicIdentity(seedLabel: string): DerivedPqcIdentity {
  const cached = identityCache.get(seedLabel);
  if (cached) return cached;

  const rootSeedHex = keccak256(toBytes(seedLabel));
  const rootSeed = hexToBytes(rootSeedHex);

  const kemKeys = sealKeysFromSeed(rootSeed);
  const kemRecipient = recipientOf(kemKeys);
  const kemKeyHash = computeKemKeyHash(kemRecipient);

  const pqcSeed = hexToBytes(keccak256(concatBytes([rootSeed, toBytes(':qoredark-mldsa87')])));
  const pqcKeys = pqKeyFromSeed(pqcSeed);
  const pqcKeyHash = computePqcKeyHash(pqcKeys.publicKey);

  const evmPrivateKey = keccak256(concatBytes([rootSeed, toBytes(':qoredark-evm')]));
  const account = privateKeyToAccount(evmPrivateKey);

  const identity: DerivedPqcIdentity = {
    seedLabel,
    address: account.address,
    evmPrivateKey,
    kemKeys,
    kemRecipient,
    kemKeyHash,
    pqcKeys,
    pqcKeyHash,
  };
  identityCache.set(seedLabel, identity);
  return identity;
}

export interface SessionKemIdentity {
  address: Address;
  kemKeys: KemSecretKey;
  kemRecipient: KemRecipient;
  kemKeyHash: Hex;
}

/**
 * Generates an unpredictable CSPRNG per-session ML-KEM-1024 + X25519 keypair
 * for a connected QoreX wallet using WebCrypto randomness (never derived from public address).
 */
export function createRandomSessionKemIdentity(address: Address): SessionKemIdentity {
  const kemKeys = generateSealKeys();
  const kemRecipient = recipientOf(kemKeys);
  const kemKeyHash = computeKemKeyHash(kemRecipient);
  return {
    address: getAddress(address),
    kemKeys,
    kemRecipient,
    kemKeyHash,
  };
}

export function getDefaultAuditorIdentity(): DerivedPqcIdentity {
  return deriveDeterministicIdentity(DEFAULT_AUDITOR_SEED_LABEL);
}

export function getDemoTakerIdentity(): DerivedPqcIdentity {
  return deriveDeterministicIdentity(DEFAULT_DEMO_TAKER_SEED_LABEL);
}

/**
 * Generates a fresh single-use stealth exit EVM address using WebCrypto randomness.
 */
export function generateFreshStealthAddress(): { address: Address; privateKey: Hex } {
  const randomBytes = new Uint8Array(32);
  if (typeof globalThis.crypto !== 'undefined' && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(randomBytes);
  } else {
    throw new Error('Secure WebCrypto getRandomValues unavailable in runtime');
  }
  const privateKey = toHex(randomBytes);
  const account = privateKeyToAccount(privateKey);
  return { address: account.address, privateKey };
}

export function createQorechainPublicClient(rpcUrl = CHAIN_CONFIG.evmRpcUrl): PublicClient {
  return createPublicClient({
    chain: qorechainDiana,
    transport: http(rpcUrl),
  });
}

export interface PqcKeyStatusInfo {
  registered: boolean;
  algorithmId: number;
  pubkeyHex: Hex | null;
  pubkeyHash: Hex | null;
  possessionProven: boolean;
  checkedAt: number;
  error?: string;
}

/**
 * Queries live Chain 9800 `pqcKeyStatus` precompile (`0x...0a02`) fail-closed.
 */
export async function queryPqcKeyStatus(
  publicClient: PublicClient,
  account: Address,
): Promise<PqcKeyStatusInfo> {
  try {
    const [registered, algorithmId, pubkeyHex, possessionProven] = (await publicClient.readContract({
      address: getAddress(PRECOMPILES.pqcKeyStatus),
      abi: QORE_PQC_ABI,
      functionName: 'pqcKeyStatus',
      args: [getAddress(account)],
    })) as readonly [boolean, number, Hex, boolean];

    const hasPubkey = typeof pubkeyHex === 'string' && pubkeyHex !== '0x' && pubkeyHex.length > 2;
    return {
      registered: Boolean(registered),
      algorithmId: Number(algorithmId ?? 0),
      pubkeyHex: hasPubkey ? pubkeyHex : null,
      pubkeyHash: hasPubkey ? keccak256(pubkeyHex) : null,
      possessionProven: Boolean(possessionProven),
      checkedAt: Date.now(),
    };
  } catch (err) {
    return {
      registered: false,
      algorithmId: 0,
      pubkeyHex: null,
      pubkeyHash: null,
      possessionProven: false,
      checkedAt: Date.now(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function hasLiveDeskContract(
  publicClient: PublicClient,
  deskAddress: Address,
): Promise<boolean> {
  try {
    const code = await publicClient.getCode({ address: getAddress(deskAddress) });
    return Boolean(code && code !== '0x');
  } catch {
    return false;
  }
}

export function getTokenBySymbol(symbol: TokenSymbol): TokenConfig {
  return TOKENS[symbol];
}

export function getTokenByAddress(address: Address): TokenConfig | undefined {
  const lower = address.toLowerCase();
  return TOKEN_LIST.find((token) => token.address.toLowerCase() === lower);
}

export function explorerTxUrl(txHash: Hex): string {
  return `${CHAIN_CONFIG.explorerUrl}/tx/${txHash}`;
}

export function explorerAddressUrl(address: Address): string {
  return `${CHAIN_CONFIG.explorerUrl}/address/${address}`;
}

export function shortHex(value: string, head = 6, tail = 4): string {
  if (value.length <= head + tail + 3) return value;
  return `${value.slice(0, head + 2)}…${value.slice(-tail)}`;
}
