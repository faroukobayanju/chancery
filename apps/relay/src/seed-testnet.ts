import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  hexToBytes,
  http,
  parseUnits,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  EthNativeSigner,
  fetchEvmWindow,
  fetchPqcStatus,
  openEvmWindowMsg,
  pqcMsg,
  recommendedGasPriceUqor,
  signProofOfPossession,
  unifiedAccountFromSeed,
} from '@qorechain/sdk';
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

interface AuthAccountResponse {
  account?: {
    account_number?: string;
    sequence?: string;
    base_account?: {
      account_number?: string;
      sequence?: string;
    };
  };
}

interface BroadcastRestResponse {
  tx_response?: {
    code?: number;
    txhash?: string;
    raw_log?: string;
    height?: string;
  };
}

async function fetchAccountSeq(restUrl: string, cosmosAddress: string): Promise<{
  accountNumber: bigint;
  sequence: bigint;
}> {
  const res = await fetch(`${restUrl}/cosmos/auth/v1beta1/accounts/${cosmosAddress}`);
  if (!res.ok) {
    throw new Error(`Failed to fetch Cosmos account ${cosmosAddress}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as AuthAccountResponse;
  const acct = body.account?.base_account ?? body.account;
  if (!acct?.account_number) {
    throw new Error(`Cosmos account ${cosmosAddress} not found on chain (fund it with QOR first).`);
  }
  return {
    accountNumber: BigInt(acct.account_number),
    sequence: BigInt(acct.sequence ?? '0'),
  };
}

async function pollCosmosTx(restUrl: string, txHash: string, timeoutMs = 45_000): Promise<{
  code: number;
  height?: number;
  rawLog?: string;
}> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${restUrl}/cosmos/tx/v1beta1/txs/${txHash}`);
    if (res.ok) {
      const body = (await res.json()) as BroadcastRestResponse;
      if (body.tx_response) {
        return {
          code: body.tx_response.code ?? 0,
          height: body.tx_response.height ? Number(body.tx_response.height) : undefined,
          rawLog: body.tx_response.raw_log,
        };
      }
    }
    await new Promise((r) => setTimeout(r, 1_500));
  }
  throw new Error(`Timed out waiting for Cosmos tx ${txHash}`);
}

function createRestBroadcaster(restUrl: string) {
  return {
    async broadcastTx(txBytes: Uint8Array) {
      const res = await fetch(`${restUrl}/cosmos/tx/v1beta1/txs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tx_bytes: Buffer.from(txBytes).toString('base64'),
          mode: 'BROADCAST_MODE_SYNC',
        }),
      });
      const data = (await res.json()) as BroadcastRestResponse;
      const txResp = data.tx_response;
      if (!txResp?.txhash) {
        throw new Error(`Cosmos broadcast failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
      }
      if (txResp.code && txResp.code !== 0) {
        throw new Error(`Cosmos CheckTx failed (code ${txResp.code}): ${txResp.raw_log ?? ''}`);
      }
      const committed = await pollCosmosTx(restUrl, txResp.txhash);
      return {
        transactionHash: txResp.txhash,
        code: committed.code,
        height: committed.height,
        rawLog: committed.rawLog,
      };
    },
  };
}

async function ensureMakerPqcAndEvmWindow(
  keyHex: Hex,
  pqcKeys: { publicKey: Uint8Array; secretKey: Uint8Array },
  label: string,
): Promise<void> {
  const restUrl = (process.env.QORE_REST_URL ?? CHAIN_CONFIG.restUrl).replace(/\/$/, '');
  const chainId = process.env.QORE_CHAIN_ID ?? CHAIN_CONFIG.cosmosChainId;
  const baseUnified = unifiedAccountFromSeed(hexToBytes(keyHex), { legacySeedDerivation: true });
  const unified = {
    ...baseUnified,
    pqc: { publicKey: pqcKeys.publicKey, secretKey: pqcKeys.secretKey },
  };
  const transport = createRestBroadcaster(restUrl);

  let gasPrice = 0.05;
  try {
    const rec = Number(await recommendedGasPriceUqor({ rest: restUrl }));
    if (Number.isFinite(rec) && rec > 0) gasPrice = rec;
  } catch {
    // Use testnet default
  }

  // A. Register Cosmos-layer ML-DSA-87 key (makes 0x...0a02 pqcKeyStatus == true for Room #1!)
  let pqcRegistered = false;
  try {
    const status = await fetchPqcStatus({ rest: restUrl, address: unified.cosmos });
    pqcRegistered = Boolean(status && (status as { registered?: boolean }).registered);
  } catch {
    pqcRegistered = false;
  }

  if (!pqcRegistered) {
    const { accountNumber, sequence } = await fetchAccountSeq(restUrl, unified.cosmos);
    const pop = signProofOfPossession({
      chainId,
      account: unified.cosmos,
      algorithmId: 1,
      keypair: unified.pqc,
    });
    const regMsg = pqcMsg.registerPqcKeyV2({
      sender: unified.cosmos,
      publicKey: unified.pqc.publicKey,
      algorithmId: 1,
      ecdsaPubkey: hexToBytes(unified.publicKey as Hex),
      keyType: 'eth_secp256k1',
      proofOfPossession: pop,
    });
    const gasLimit = 350_000;
    const feeUqor = Math.ceil(gasLimit * gasPrice * 1.5);
    const classicalSigner = new EthNativeSigner(unified, {
      signMode: 'classical',
      rest: restUrl,
    });
    const res = await classicalSigner.signAndBroadcast(transport, {
      chainId,
      accountNumber,
      sequence,
      messages: [regMsg],
      fee: { amount: [{ denom: 'uqor', amount: String(feeUqor) }], gas: String(gasLimit) },
      memo: `QoreDark: register ML-DSA-87 key for ${label}`,
    });
    if (res.code !== 0) {
      throw new Error(`${label} MsgRegisterPQCKeyV2 failed (code ${res.code}): ${res.rawLog ?? ''}`);
    }
    console.log(`[seed] ${label}: registered Cosmos ML-DSA-87 key (${res.transactionHash})`);
  }

  // B. Open EVM Authorisation Window for the Maker's EVM seeding transactions
  const win = await fetchEvmWindow({ rest: restUrl, address: unified.cosmos });
  if (!win.found) {
    const { accountNumber, sequence } = await fetchAccountSeq(restUrl, unified.cosmos);
    const openMsg = openEvmWindowMsg({
      sender: unified.cosmos,
      blocks: 2000,
      maxTxs: 25,
      maxValue: '5000000', // 5 QOR cap
    });
    const gasLimit = 350_000;
    const feeUqor = Math.ceil(gasLimit * gasPrice * 1.5);
    const hybridSigner = new EthNativeSigner(unified, {
      signMode: 'hybrid',
      signBytesVersion: 'auto',
      rest: restUrl,
    });
    const res = await hybridSigner.signAndBroadcast(transport, {
      chainId,
      accountNumber,
      sequence,
      messages: [openMsg],
      fee: { amount: [{ denom: 'uqor', amount: String(feeUqor) }], gas: String(gasLimit) },
      memo: `QoreDark: open EVM window for ${label}`,
    });
    if (res.code !== 0) {
      throw new Error(`${label} MsgOpenEVMWindow failed (code ${res.code}): ${res.rawLog ?? ''}`);
    }
    console.log(`[seed] ${label}: opened EVM window (${res.transactionHash})`);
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

  // 0. Ensure Maker's Cosmos-layer ML-DSA-87 key is registered (0x...0a02) & EVM window is open
  await ensureMakerPqcAndEvmWindow(keyHex, derived.pqcKeys, desk.label);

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
  if (qorBalance > parseUnits('1.5', 18)) {
    const depositAmount = qorBalance > parseUnits('2.2', 18) ? parseUnits('1', 18) : parseUnits('0.75', 18);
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
