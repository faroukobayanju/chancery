import { pathToFileURL } from 'node:url';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAIN_CONFIG,
  TOKENS,
  deserializeKemRecipient,
  type KemRecipient,
} from '@qoredark/shared';
import {
  DarkMakerClient,
  deriveMakerKeysFromSeed,
  type DarkMakerClientOptions,
} from './client.js';

export interface MakerCliConfig {
  relayUrl: string;
  deskName: string;
  makerSeed: string;
  makerAddress: Address;
  evmPrivateKey?: Hex;
  deskAddress: Address;
  chainId: number;
  spreadBps: number;
  supportedRoomIds: bigint[];
  room1Epoch: bigint;
  roomAuditors?: Record<string, KemRecipient>;
  rpcUrl: string;
}

export function loadCliConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): MakerCliConfig {
  const relayUrl = env.RELAY_URL ?? 'ws://127.0.0.1:8787/ws';
  const deskName = env.MAKER_NAME ?? 'QoreDark External Desk';
  const makerSeed = env.MAKER_SEED ?? `qoredark:cli:${deskName}`;
  const identity = deriveMakerKeysFromSeed(makerSeed);

  let evmPrivateKey: Hex | undefined;
  let privateKeyAddress: Address | undefined;
  if (env.MAKER_PRIVATE_KEY) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(env.MAKER_PRIVATE_KEY)) {
      throw new Error('Invalid MAKER_PRIVATE_KEY: expected 32-byte 0x-prefixed hex');
    }
    evmPrivateKey = env.MAKER_PRIVATE_KEY as Hex;
    privateKeyAddress = privateKeyToAccount(evmPrivateKey).address;
  }

  let makerAddress: Address;
  if (env.MAKER_ADDRESS) {
    const explicitAddress = getAddress(env.MAKER_ADDRESS);
    if (privateKeyAddress && explicitAddress !== privateKeyAddress) {
      throw new Error(
        `MAKER_ADDRESS (${explicitAddress}) does not match MAKER_PRIVATE_KEY (${privateKeyAddress})`,
      );
    }
    makerAddress = explicitAddress;
  } else {
    makerAddress = privateKeyAddress ?? identity.address;
  }

  const deskAddress = getAddress(
    env.DESK_ADDRESS ?? '0x0000000000000000000000000000000000009800',
  );
  const chainId = Number(env.CHAIN_ID ?? CHAIN_CONFIG.evmChainId);
  const spreadBps = Number(env.SPREAD_BPS ?? '15');
  const roomList = (env.ROOMS ?? '0,1')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => BigInt(s));
  const room1Epoch = BigInt(env.ROOM1_EPOCH ?? '1');

  let roomAuditors: Record<string, KemRecipient> | undefined;
  if (env.AUDITOR_MLKEM_PUBLIC_KEY_HEX) {
    const auditorRecipient = deserializeKemRecipient({
      mlkemPublicKeyHex: env.AUDITOR_MLKEM_PUBLIC_KEY_HEX as Hex,
      x25519PublicKeyHex: env.AUDITOR_X25519_PUBLIC_KEY_HEX as Hex | undefined,
    });
    roomAuditors = { '1': auditorRecipient };
  }

  return {
    relayUrl,
    deskName,
    makerSeed,
    makerAddress,
    evmPrivateKey,
    deskAddress,
    chainId,
    spreadBps,
    supportedRoomIds: roomList.length > 0 ? roomList : [0n],
    room1Epoch,
    roomAuditors,
    rpcUrl: env.EVM_RPC_URL ?? CHAIN_CONFIG.evmRpcUrl,
  };
}

export function buildCliClientOptions(
  env: Record<string, string | undefined> = process.env,
): DarkMakerClientOptions {
  const cfg = loadCliConfigFromEnv(env);
  const identity = deriveMakerKeysFromSeed(cfg.makerSeed);

  return {
    relayUrl: cfg.relayUrl,
    deskName: cfg.deskName,
    makerAddress: cfg.makerAddress,
    deskAddress: cfg.deskAddress,
    chainId: cfg.chainId,
    kemKeys: identity.kemKeys,
    pqcKeys: identity.pqcKeys,
    supportedRoomIds: cfg.supportedRoomIds,
    roomExpectedEpochs: { '1': cfg.room1Epoch },
    roomAuditors: cfg.roomAuditors,
    pricing: { baseSpreadBps: cfg.spreadBps },
    inventory: {
      [TOKENS.QOR.address]: 250_000n * 10n ** 18n,
      [TOKENS.fUSD.address]: 500_000n * 10n ** 6n,
      [TOKENS.fETH.address]: 100n * 10n ** 18n,
      [TOKENS.fBTC.address]: 5n * 10n ** 8n,
    },
    evmPrivateKey: cfg.evmPrivateKey,
    rpcUrl: cfg.rpcUrl,
  };
}

export async function runMakerCli(
  env: Record<string, string | undefined> = process.env,
): Promise<DarkMakerClient> {
  const cfg = loadCliConfigFromEnv(env);
  const client = new DarkMakerClient(buildCliClientOptions(env));

  client.onError((err) => {
    console.error(`[${cfg.deskName}] error:`, err.message);
  });

  await client.connect();
  console.log(
    JSON.stringify({
      event: 'maker_connected',
      deskName: client.deskName,
      makerAddress: client.makerAddress,
      kemKeyHash: client.kemKeyHash,
      pqcKeyHash: client.pqcKeyHash,
      relayUrl: client.relayWsUrl,
      spreadBps: cfg.spreadBps,
      rooms: cfg.supportedRoomIds.map((r) => r.toString()),
    }),
  );

  return client;
}

const isDirectEntry =
  typeof process !== 'undefined' &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectEntry) {
  runMakerCli()
    .then((client) => {
      const shutdown = async () => {
        await client.disconnect();
        process.exit(0);
      };
      process.on('SIGINT', () => {
        void shutdown();
      });
      process.on('SIGTERM', () => {
        void shutdown();
      });
    })
    .catch((err) => {
      console.error('Failed to start maker CLI:', err);
      process.exit(1);
    });
}
