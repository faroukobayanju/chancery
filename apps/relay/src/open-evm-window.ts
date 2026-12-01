import {
  EthNativeSigner,
  deriveUnifiedAccount,
  fetchEvmWindow,
  openEvmWindowMsg,
  recommendedGasPriceUqor,
} from '@qorechain/sdk';
import { CHAIN_CONFIG } from '@qoredark/shared';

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
    throw new Error(`Failed to fetch account ${cosmosAddress}: HTTP ${res.status}`);
  }
  const body = (await res.json()) as AuthAccountResponse;
  const acct = body.account?.base_account ?? body.account;
  if (!acct?.account_number) {
    throw new Error(`Account ${cosmosAddress} not found on chain (fund it from the faucet first).`);
  }
  return {
    accountNumber: BigInt(acct.account_number),
    sequence: BigInt(acct.sequence ?? '0'),
  };
}

async function pollTx(restUrl: string, txHash: string, timeoutMs = 45_000): Promise<{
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
  throw new Error(`Timed out waiting for tx ${txHash} to commit on chain.`);
}

async function main(): Promise<void> {
  const rawMnemonic = (process.env.MNEMONIC ?? '').trim().replace(/\s+/g, ' ');
  if (!rawMnemonic) {
    throw new Error(
      'Missing MNEMONIC env var. Run: read -r -s -p "Recovery phrase: " MNEMONIC; echo ""; MNEMONIC="$MNEMONIC" pnpm --filter @qoredark/relay open-evm-window',
    );
  }

  const restUrl = (process.env.QORE_REST_URL ?? CHAIN_CONFIG.restUrl).replace(/\/$/, '');
  const chainId = process.env.QORE_CHAIN_ID ?? CHAIN_CONFIG.cosmosChainId;
  const blocks = Number(process.env.EVM_WINDOW_BLOCKS ?? '2000');
  const maxTxs = Number(process.env.EVM_WINDOW_MAX_TXS ?? '25');
  // 1 QOR = 1,000,000 uqor on Cosmos lane (default 30 QOR = 30,000,000 uqor)
  const maxValueUqor = process.env.EVM_WINDOW_MAX_UQOR ?? '30000000';
  const accountIndex = Number(process.env.ACCOUNT_INDEX ?? '0');

  const account = await deriveUnifiedAccount(rawMnemonic, accountIndex);
  console.log(`Chain:   ${chainId}`);
  console.log(`Cosmos:  ${account.cosmos}`);
  console.log(`EVM:     ${account.evm}`);

  const existing = await fetchEvmWindow({ rest: restUrl, address: account.cosmos });
  if (existing.found) {
    console.log('Existing EVM window status:', JSON.stringify(existing));
  }

  const { accountNumber, sequence } = await fetchAccountSeq(restUrl, account.cosmos);
  const signer = new EthNativeSigner(account, {
    signMode: 'hybrid',
    signBytesVersion: 'auto',
    rest: restUrl,
  });

  const msg = openEvmWindowMsg({
    sender: account.cosmos,
    blocks,
    maxTxs,
    maxValue: maxValueUqor,
  });

  const gasLimit = 350_000;
  let gasPrice = 0.05;
  try {
    const rec = Number(await recommendedGasPriceUqor({ rest: restUrl }));
    if (Number.isFinite(rec) && rec > 0) gasPrice = rec;
  } catch {
    // Fall back to safe testnet default
  }
  const feeUqor = Math.ceil(gasLimit * gasPrice * 1.5);

  const restTransport = {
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
        throw new Error(`Broadcast failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
      }
      if (txResp.code && txResp.code !== 0) {
        throw new Error(`CheckTx failed (code ${txResp.code}): ${txResp.raw_log ?? ''}`);
      }
      console.log(`Broadcasted hybrid MsgOpenEVMWindow tx: ${txResp.txhash}`);
      const committed = await pollTx(restUrl, txResp.txhash);
      return {
        transactionHash: txResp.txhash,
        code: committed.code,
        height: committed.height,
        rawLog: committed.rawLog,
      };
    },
  };

  const result = await signer.signAndBroadcast(restTransport, {
    chainId,
    accountNumber,
    sequence,
    messages: [msg],
    fee: {
      amount: [{ denom: 'uqor', amount: String(feeUqor) }],
      gas: String(gasLimit),
    },
    memo: 'QoreDark: open EVM deployment window',
  });

  if (result.code !== 0) {
    throw new Error(`MsgOpenEVMWindow failed (code ${result.code}): ${result.rawLog ?? ''}`);
  }

  console.log(`\nEVM Authorisation Window OPEN!`);
  console.log(`Tx Hash:  ${result.transactionHash}`);
  console.log(`Height:   ${result.height ?? 'committed'}`);
  console.log(`Scope:    ${blocks} blocks | up to ${maxTxs} txs | max ${Number(maxValueUqor) / 1_000_000} QOR`);
  console.log(`Explorer: ${CHAIN_CONFIG.explorerUrl}/tx/${result.transactionHash}`);
}

main().catch((err) => {
  console.error('open-evm-window failed:', err instanceof Error ? err.message : err);
  process.exit(1);
});
