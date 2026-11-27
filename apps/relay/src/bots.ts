import { Hono } from 'hono';
import { getAddress, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAIN_CONFIG,
  TOKENS,
  deserializeKemRecipient,
  type KemRecipient,
} from '@qoredark/shared';
import { DarkMakerClient, deriveMakerKeysFromSeed } from '@qoredark/maker-sdk';

export const DEFAULT_AUDITOR_SEED_LABEL = 'qoredark:default-auditor-ml-kem-1024-v1';

export const DEMO_DESK_SEEDS = {
  atlas: 'qoredark:maker:atlas-tight-desk-v1',
  bastion: 'qoredark:maker:bastion-block-desk-v1',
  vanguard: 'qoredark:maker:vanguard-rwa-desk-v1',
} as const;

export interface DemoBotRunnerOptions {
  deskAddress?: Address;
  chainId?: number;
  room1Epoch?: bigint;
  rpcUrl?: string;
  auditorKemRecipient?: KemRecipient;
  env?: Record<string, string | undefined>;
}

export interface DemoBotRunner {
  atlas: DarkMakerClient;
  bastion: DarkMakerClient;
  vanguard: DarkMakerClient;
  clients: DarkMakerClient[];
  auditorKemRecipient: KemRecipient;
  start: (relayUrl: string) => Promise<void>;
  stop: () => Promise<void>;
  restockVanguard: (token?: Address) => bigint;
}

const DEFAULT_VANGUARD_INVENTORY: Record<string, bigint> = {
  [TOKENS.QOR.address.toLowerCase()]: 500_000n * 10n ** 18n,
  [TOKENS.fUSD.address.toLowerCase()]: 1_000_000n * 10n ** 6n,
  [TOKENS.fETH.address.toLowerCase()]: 250n * 10n ** 18n,
  [TOKENS.fBTC.address.toLowerCase()]: 10n * 10n ** 8n,
};

function resolveAuditorRecipient(
  env: Record<string, string | undefined>,
  explicit?: KemRecipient,
): KemRecipient {
  if (explicit) return explicit;
  if (env.AUDITOR_MLKEM_PUBLIC_KEY_HEX) {
    return deserializeKemRecipient({
      mlkemPublicKeyHex: env.AUDITOR_MLKEM_PUBLIC_KEY_HEX as Hex,
      x25519PublicKeyHex: env.AUDITOR_X25519_PUBLIC_KEY_HEX as Hex | undefined,
    });
  }
  return deriveMakerKeysFromSeed(DEFAULT_AUDITOR_SEED_LABEL).kemRecipient;
}

const PLACEHOLDER_DESK_ADDRESS = '0x0000000000000000000000000000000000009800';

function resolveAddressFromOptionalPrivateKey(
  privateKey: string | undefined,
  fallbackAddress: Address,
  fallbackPrivateKey: Hex,
): { address: Address; privateKey: Hex } {
  if (privateKey && /^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    const hexKey = privateKey as Hex;
    return { address: privateKeyToAccount(hexKey).address, privateKey: hexKey };
  }
  return { address: fallbackAddress, privateKey: fallbackPrivateKey };
}

function resolveTokenAddress(input?: string): Address {
  if (!input) return TOKENS.fUSD.address;
  const upper = input.trim().toUpperCase();
  if (upper === 'QOR') return TOKENS.QOR.address;
  if (upper === 'FUSD') return TOKENS.fUSD.address;
  if (upper === 'FETH') return TOKENS.fETH.address;
  if (upper === 'FBTC') return TOKENS.fBTC.address;
  return getAddress(input);
}

/**
 * Creates the 3 autonomous Maker desk clients (`Atlas Tight Desk`, `Bastion Block Desk`, `Vanguard RWA Desk`).
 * Connects purely over external WebSocket via `DarkMakerClient` (zero shared memory/keys with `server.ts`).
 */
export function createDemoBotRunner(options: DemoBotRunnerOptions = {}): DemoBotRunner {
  const env = options.env ?? process.env;
  const deskAddress = getAddress(
    options.deskAddress ??
      (env.DESK_ADDRESS as Address | undefined) ??
      PLACEHOLDER_DESK_ADDRESS,
  );
  const chainId = options.chainId ?? Number(env.CHAIN_ID ?? CHAIN_CONFIG.evmChainId);
  const room1Epoch = options.room1Epoch ?? BigInt(env.ROOM1_EPOCH ?? '1');
  const hasDeployedDesk = deskAddress.toLowerCase() !== PLACEHOLDER_DESK_ADDRESS.toLowerCase();
  const rpcUrl =
    options.rpcUrl ?? env.EVM_RPC_URL ?? (hasDeployedDesk ? CHAIN_CONFIG.evmRpcUrl : undefined);
  const auditorKemRecipient = resolveAuditorRecipient(env, options.auditorKemRecipient);

  const atlasId = deriveMakerKeysFromSeed(DEMO_DESK_SEEDS.atlas);
  const bastionId = deriveMakerKeysFromSeed(DEMO_DESK_SEEDS.bastion);
  const vanguardId = deriveMakerKeysFromSeed(DEMO_DESK_SEEDS.vanguard);

  const atlasAccount = resolveAddressFromOptionalPrivateKey(
    env.ATLAS_PRIVATE_KEY,
    atlasId.address,
    atlasId.evmPrivateKey,
  );
  const bastionAccount = resolveAddressFromOptionalPrivateKey(
    env.BASTION_PRIVATE_KEY,
    bastionId.address,
    bastionId.evmPrivateKey,
  );
  const vanguardAccount = resolveAddressFromOptionalPrivateKey(
    env.VANGUARD_PRIVATE_KEY,
    vanguardId.address,
    vanguardId.evmPrivateKey,
  );

  const sharedRoomEpochs = { '1': room1Epoch };
  const sharedRoomAuditors = { '1': auditorKemRecipient };

  const atlas = new DarkMakerClient({
    relayUrl: 'ws://127.0.0.1:8787/ws',
    deskName: 'Atlas Tight Desk',
    makerAddress: atlasAccount.address,
    deskAddress,
    chainId,
    kemKeys: atlasId.kemKeys,
    pqcKeys: atlasId.pqcKeys,
    supportedRoomIds: [0n, 1n],
    roomExpectedEpochs: sharedRoomEpochs,
    roomAuditors: sharedRoomAuditors,
    minNotionalUsd: 10,
    maxNotionalUsd: 100_000,
    pricing: { baseSpreadBps: 12 },
    inventory: {
      [TOKENS.QOR.address]: 50_000n * 10n ** 18n,
      [TOKENS.fUSD.address]: 100_000n * 10n ** 6n,
      [TOKENS.fETH.address]: 30n * 10n ** 18n,
      [TOKENS.fBTC.address]: 1n * 10n ** 8n,
    },
    evmPrivateKey: atlasAccount.privateKey,
    rpcUrl,
  });

  const bastion = new DarkMakerClient({
    relayUrl: 'ws://127.0.0.1:8787/ws',
    deskName: 'Bastion Block Desk',
    makerAddress: bastionAccount.address,
    deskAddress,
    chainId,
    kemKeys: bastionId.kemKeys,
    pqcKeys: bastionId.pqcKeys,
    supportedRoomIds: [0n, 1n],
    roomExpectedEpochs: sharedRoomEpochs,
    roomAuditors: sharedRoomAuditors,
    minNotionalUsd: 10,
    maxNotionalUsd: 5_000_000,
    pricing: { baseSpreadBps: 22 },
    inventory: {
      [TOKENS.QOR.address]: 2_500_000n * 10n ** 18n,
      [TOKENS.fUSD.address]: 5_000_000n * 10n ** 6n,
      [TOKENS.fETH.address]: 1_500n * 10n ** 18n,
      [TOKENS.fBTC.address]: 50n * 10n ** 8n,
    },
    evmPrivateKey: bastionAccount.privateKey,
    rpcUrl,
  });

  const vanguard = new DarkMakerClient({
    relayUrl: 'ws://127.0.0.1:8787/ws',
    deskName: 'Vanguard RWA Desk',
    makerAddress: vanguardAccount.address,
    deskAddress,
    chainId,
    kemKeys: vanguardId.kemKeys,
    pqcKeys: vanguardId.pqcKeys,
    supportedRoomIds: [1n, 0n],
    roomExpectedEpochs: sharedRoomEpochs,
    roomAuditors: sharedRoomAuditors,
    minNotionalUsd: 10,
    maxNotionalUsd: 1_000_000,
    pricing: { baseSpreadBps: 18 },
    inventory: {
      [TOKENS.QOR.address]: DEFAULT_VANGUARD_INVENTORY[TOKENS.QOR.address.toLowerCase()],
      [TOKENS.fUSD.address]: DEFAULT_VANGUARD_INVENTORY[TOKENS.fUSD.address.toLowerCase()],
      [TOKENS.fETH.address]: DEFAULT_VANGUARD_INVENTORY[TOKENS.fETH.address.toLowerCase()],
      [TOKENS.fBTC.address]: DEFAULT_VANGUARD_INVENTORY[TOKENS.fBTC.address.toLowerCase()],
    },
    evmPrivateKey: vanguardAccount.privateKey,
    rpcUrl,
  });

  const clients = [atlas, bastion, vanguard];

  const start = async (relayUrl: string): Promise<void> => {
    for (const client of clients) {
      client.setRelayUrl(relayUrl);
    }
    await Promise.all(clients.map((c) => c.connect()));
  };

  const stop = async (): Promise<void> => {
    await Promise.all(clients.map((c) => c.disconnect()));
  };

  const restockVanguard = (token: Address = TOKENS.fUSD.address): bigint => {
    const normalized = getAddress(token);
    const defaultAmt =
      DEFAULT_VANGUARD_INVENTORY[normalized.toLowerCase()] ?? 1_000_000n * 10n ** 6n;
    vanguard.setInventory(normalized, defaultAmt);
    return defaultAmt;
  };

  return {
    atlas,
    bastion,
    vanguard,
    clients,
    auditorKemRecipient,
    start,
    stop,
    restockVanguard,
  };
}

/**
 * Isolated demo control router mounted ONLY when `ENABLE_DEMO_BOTS=true`.
 * Exposes `POST /api/demo/rogue-withdraw` on Vanguard RWA Desk for live slashing demos.
 */
export function createDemoBotRouter(runner: DemoBotRunner): Hono {
  const router = new Hono();

  router.post('/api/demo/rogue-withdraw', async (c) => {
    let body: { token?: string; action?: 'withdraw' | 'restock'; recipient?: string } = {};
    try {
      const text = await c.req.text();
      if (text.trim().length > 0) {
        body = JSON.parse(text) as typeof body;
      }
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }

    let tokenAddr: Address;
    try {
      tokenAddr = resolveTokenAddress(body.token);
    } catch {
      return c.json({ error: `Invalid token address or symbol: ${String(body.token)}` }, 400);
    }

    if (body.action === 'restock') {
      const restocked = runner.restockVanguard(tokenAddr);
      return c.json({
        ok: true,
        action: 'restock',
        desk: runner.vanguard.deskName,
        deskName: runner.vanguard.deskName,
        makerAddress: runner.vanguard.makerAddress,
        token: tokenAddr,
        inventory: restocked.toString(),
      });
    }

    const recipient = body.recipient ? getAddress(body.recipient) : undefined;
    const result = await runner.vanguard.simulateRogueWithdraw(tokenAddr, recipient);

    return c.json({
      ok: true,
      action: 'withdraw',
      desk: result.deskName,
      ...result,
    });
  });

  return router;
}
