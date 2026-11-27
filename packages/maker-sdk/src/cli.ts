import { pathToFileURL } from 'node:url';
import type { Address } from 'viem';
import { CHAIN_CONFIG, TOKENS } from '@qoredark/shared';
import { DarkMakerClient, deriveMakerKeysFromSeed } from './client.js';

export interface MakerCliConfig {
  relayUrl: string;
  deskName: string;
  makerSeed: string;
  deskAddress: Address;
  chainId: number;
  spreadBps: number;
  supportedRoomIds: bigint[];
  room1Epoch: bigint;
}

export function loadCliConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): MakerCliConfig {
  const relayUrl = env.RELAY_URL ?? 'ws://127.0.0.1:8787/ws';
  const deskName = env.MAKER_NAME ?? 'QoreDark External Desk';
  const makerSeed = env.MAKER_SEED ?? `qoredark:cli:${deskName}`;
  const deskAddress = (env.DESK_ADDRESS ??
    '0x0000000000000000000000000000000000009800') as Address;
  const chainId = Number(env.CHAIN_ID ?? CHAIN_CONFIG.evmChainId);
  const spreadBps = Number(env.SPREAD_BPS ?? '15');
  const roomList = (env.ROOMS ?? '0,1')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => BigInt(s));
  const room1Epoch = BigInt(env.ROOM1_EPOCH ?? '1');

  return {
    relayUrl,
    deskName,
    makerSeed,
    deskAddress,
    chainId,
    spreadBps,
    supportedRoomIds: roomList.length > 0 ? roomList : [0n],
    room1Epoch,
  };
}

export async function runMakerCli(
  env: Record<string, string | undefined> = process.env,
): Promise<DarkMakerClient> {
  const cfg = loadCliConfigFromEnv(env);
  const identity = deriveMakerKeysFromSeed(cfg.makerSeed);

  const client = new DarkMakerClient({
    relayUrl: cfg.relayUrl,
    deskName: cfg.deskName,
    makerAddress: (env.MAKER_ADDRESS as Address | undefined) ?? identity.address,
    deskAddress: cfg.deskAddress,
    chainId: cfg.chainId,
    kemKeys: identity.kemKeys,
    pqcKeys: identity.pqcKeys,
    supportedRoomIds: cfg.supportedRoomIds,
    roomExpectedEpochs: { '1': cfg.room1Epoch },
    pricing: { baseSpreadBps: cfg.spreadBps },
    inventory: {
      [TOKENS.QOR.address]: 250_000n * 10n ** 18n,
      [TOKENS.fUSD.address]: 500_000n * 10n ** 6n,
      [TOKENS.fETH.address]: 100n * 10n ** 18n,
      [TOKENS.fBTC.address]: 5n * 10n ** 8n,
    },
    evmPrivateKey: env.MAKER_PRIVATE_KEY as `0x${string}` | undefined,
    rpcUrl: env.EVM_RPC_URL ?? CHAIN_CONFIG.evmRpcUrl,
  });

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
