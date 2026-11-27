import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  http,
  parseUnits,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  CHAIN_CONFIG,
  ERC20_ABI,
  QORE_DARK_DESK_ABI,
  TOKENS,
  computeKemKeyHash,
} from '@qoredark/shared';
import { deriveMakerKeysFromSeed } from '@qoredark/maker-sdk';
import { DEFAULT_AUDITOR_SEED_LABEL, DEMO_DESK_SEEDS } from './bots.js';

interface DeskSeedConfig {
  label: string;
  seedLabel: string;
  privateKey?: Hex;
}

function buildChain(rpcUrl: string) {
  return defineChain({
    id: CHAIN_CONFIG.evmChainId,
    name: CHAIN_CONFIG.name,
    nativeCurrency: { name: 'QOR', symbol: 'QOR', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: {
      default: { name: 'QoreChain Explorer', url: CHAIN_CONFIG.explorerUrl },
    },
  });
}

function parseHexKey(value: string | undefined): Hex | undefined {
  if (!value) return undefined;
  if (!/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`Invalid 32-byte private key hex`);
  }
  return value as Hex;
}

async function waitForSuccessfulReceipt(
  publicClient: ReturnType<typeof createPublicClient>,
  hash: Hex,
  label: string,
): Promise<void> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') {
    throw new Error(`${label} transaction reverted (${hash})`);
  }
}

async function seedDeskOnChain(
  deskAddress: Address,
  rpcUrl: string,
  desk: DeskSeedConfig,
): Promise<{
  label: string;
  address: Address;
  kemKeyHash: Hex;
  pqcKeyHash: Hex;
  txHashes: Hex[];
}> {
  const chain = buildChain(rpcUrl);
  const derived = deriveMakerKeysFromSeed(desk.seedLabel);
  const keyHex = desk.privateKey ?? derived.evmPrivateKey;
  const account = privateKeyToAccount(keyHex);

  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
  const walletClient = createWalletClient({ account, chain, transport: http(rpcUrl) });
  const txHashes: Hex[] = [];

  // 1. Bind ML-DSA-87 public key on QoreDarkDesk
  const existingKeyHash = await publicClient.readContract({
    address: deskAddress,
    abi: QORE_DARK_DESK_ABI,
    functionName: 'deskPqcKeyHash',
    args: [account.address],
  });

  if (existingKeyHash.toLowerCase() !== derived.pqcKeyHash.toLowerCase()) {
    const hash = await walletClient.writeContract({
      address: deskAddress,
      abi: QORE_DARK_DESK_ABI,
      functionName: 'registerDeskPqcKey',
      args: [toHex(derived.pqcKeys.publicKey)],
    });
    await waitForSuccessfulReceipt(publicClient, hash, `${desk.label} registerDeskPqcKey`);
    txHashes.push(hash);
  }

  // 2. Deposit & post bond in native QOR if funded above gas reserve
  const qorBalance = await publicClient.getBalance({ address: account.address });
  const gasReserve = parseUnits('0.5', 18);
  if (qorBalance > gasReserve * 3n) {
    const depositAmount = parseUnits('1', 18);
    const bondAmount = parseUnits('0.5', 18);

    const depHash = await walletClient.writeContract({
      address: deskAddress,
      abi: QORE_DARK_DESK_ABI,
      functionName: 'depositNative',
      value: depositAmount,
    });
    await waitForSuccessfulReceipt(publicClient, depHash, `${desk.label} depositNative`);
    txHashes.push(depHash);

    const bondHash = await walletClient.writeContract({
      address: deskAddress,
      abi: QORE_DARK_DESK_ABI,
      functionName: 'postMakerBondNative',
      value: bondAmount,
    });
    await waitForSuccessfulReceipt(publicClient, bondHash, `${desk.label} postMakerBondNative`);
    txHashes.push(bondHash);
  }

  // 3. Approve, deposit & post bond for ERC-20 tokens (fUSD, fETH, fBTC) when held
  for (const token of [TOKENS.fUSD, TOKENS.fETH, TOKENS.fBTC]) {
    const tokenBalance = (await publicClient.readContract({
      address: token.address,
      abi: ERC20_ABI,
      functionName: 'balanceOf',
      args: [account.address],
    })) as bigint;

    if (tokenBalance > 0n) {
      const bondShare = tokenBalance / 10n; // 10% bond
      const depositShare = tokenBalance - bondShare;

      const approveHash = await walletClient.writeContract({
        address: token.address,
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [deskAddress, tokenBalance],
      });
      await waitForSuccessfulReceipt(publicClient, approveHash, `${desk.label} ${token.symbol} approve`);
      txHashes.push(approveHash);

      if (depositShare > 0n) {
        const depHash = await walletClient.writeContract({
          address: deskAddress,
          abi: QORE_DARK_DESK_ABI,
          functionName: 'deposit',
          args: [token.address, depositShare],
        });
        await waitForSuccessfulReceipt(publicClient, depHash, `${desk.label} ${token.symbol} deposit`);
        txHashes.push(depHash);
      }

      if (bondShare > 0n) {
        const bondHash = await walletClient.writeContract({
          address: deskAddress,
          abi: QORE_DARK_DESK_ABI,
          functionName: 'postMakerBond',
          args: [token.address, bondShare],
        });
        await waitForSuccessfulReceipt(publicClient, bondHash, `${desk.label} ${token.symbol} postMakerBond`);
        txHashes.push(bondHash);
      }
    }
  }

  return {
    label: desk.label,
    address: account.address,
    kemKeyHash: derived.kemKeyHash,
    pqcKeyHash: derived.pqcKeyHash,
    txHashes,
  };
}

async function main(): Promise<void> {
  const rpcUrl = process.env.EVM_RPC_URL ?? CHAIN_CONFIG.evmRpcUrl;
  const rawDesk = process.env.DESK_ADDRESS;
  const auditor = deriveMakerKeysFromSeed(DEFAULT_AUDITOR_SEED_LABEL);
  const auditorKemKeyHash = computeKemKeyHash(auditor.kemRecipient);

  const desks: DeskSeedConfig[] = [
    {
      label: 'Atlas Tight Desk',
      seedLabel: DEMO_DESK_SEEDS.atlas,
      privateKey: parseHexKey(process.env.ATLAS_PRIVATE_KEY),
    },
    {
      label: 'Bastion Block Desk',
      seedLabel: DEMO_DESK_SEEDS.bastion,
      privateKey: parseHexKey(process.env.BASTION_PRIVATE_KEY),
    },
    {
      label: 'Vanguard RWA Desk',
      seedLabel: DEMO_DESK_SEEDS.vanguard,
      privateKey: parseHexKey(process.env.VANGUARD_PRIVATE_KEY),
    },
  ];

  if (!rawDesk || !/^0x[0-9a-fA-F]{40}$/.test(rawDesk)) {
    console.log(
      JSON.stringify(
        {
          mode: 'dry-preview',
          note: 'Set DESK_ADDRESS (and optional ATLAS_PRIVATE_KEY, BASTION_PRIVATE_KEY, VANGUARD_PRIVATE_KEY, DEPLOYER_PRIVATE_KEY) to execute on Chain 9800.',
          auditorKemKeyHash,
          desks: desks.map((d) => {
            const derived = deriveMakerKeysFromSeed(d.seedLabel);
            const address = d.privateKey
              ? privateKeyToAccount(d.privateKey).address
              : derived.address;
            return {
              label: d.label,
              address,
              kemKeyHash: derived.kemKeyHash,
              pqcKeyHash: derived.pqcKeyHash,
            };
          }),
        },
        null,
        2,
      ),
    );
    return;
  }

  const deskAddress = getAddress(rawDesk);
  const results = [];
  for (const desk of desks) {
    results.push(await seedDeskOnChain(deskAddress, rpcUrl, desk));
  }

  const deployerKey = parseHexKey(process.env.DEPLOYER_PRIVATE_KEY);
  const roomTxHashes: Hex[] = [];
  if (deployerKey) {
    const chain = buildChain(rpcUrl);
    const deployerAccount = privateKeyToAccount(deployerKey);
    const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
    const walletClient = createWalletClient({
      account: deployerAccount,
      chain,
      transport: http(rpcUrl),
    });

    const allowlistTargets: Address[] = results.map((r) => r.address);
    if (process.env.DEMO_TAKER_ADDRESS && /^0x[0-9a-fA-F]{40}$/.test(process.env.DEMO_TAKER_ADDRESS)) {
      allowlistTargets.push(getAddress(process.env.DEMO_TAKER_ADDRESS));
    }

    for (const member of allowlistTargets) {
      const isMember = await publicClient.readContract({
        address: deskAddress,
        abi: QORE_DARK_DESK_ABI,
        functionName: 'roomMembers',
        args: [1n, member],
      });
      if (!isMember) {
        const hash = await walletClient.writeContract({
          address: deskAddress,
          abi: QORE_DARK_DESK_ABI,
          functionName: 'setRoomMember',
          args: [1n, member, true],
        });
        await waitForSuccessfulReceipt(publicClient, hash, `setRoomMember(${member})`);
        roomTxHashes.push(hash);
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        mode: 'chain-9800',
        deskAddress,
        auditorKemKeyHash,
        results,
        roomTxHashes,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('seed-testnet failed:', err);
  process.exit(1);
});
