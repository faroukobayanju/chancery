import { describe, it, expect } from 'vitest';
import { createPublicClient, getAddress, hexToBytes, http, keccak256, stringToHex, toFunctionSelector, toHex } from 'viem';
import {
  generateSealKeys,
  recipientOf,
  seal,
  open,
  ML_KEM_1024_PUBLIC_KEY_LENGTH,
} from '@qorechain/qoreseal';
import {
  deriveCanonicalPqKey,
  deriveClassicalKey,
  addressFromPublicKey,
  pqSign,
  pqVerify,
  ML_DSA_87_PUBLIC_KEY_LENGTH,
  ML_DSA_87_SIGNATURE_LENGTH,
} from '@qorechain/qoresign';
import { ERC20_ABI, IQORE_PQC_ABI, precompiles } from '@qorechain/evm';
import { NETWORKS } from '@qorechain/sdk';
import {
  CHAIN_CONFIG,
  TOKENS,
  PRECOMPILES,
  PQC_CONSTANTS,
  QORE_PQC_ABI,
  PRECOMPILE_SELECTORS,
} from '../constants';

describe('QoreChain Diana Testnet Config', () => {
  it('exports valid Chain 9800 constants and verified EVM addresses', () => {
    expect(CHAIN_CONFIG.cosmosChainId).toBe('qorechain-diana');
    expect(CHAIN_CONFIG.evmChainId).toBe(9800);
    expect(CHAIN_CONFIG.evmRpcUrl).toBe('https://evm-testnet.qore.host');
    expect(CHAIN_CONFIG.restUrl).toBe('https://api-testnet.qore.host');
    expect(CHAIN_CONFIG.cosmosChainId).toBe(NETWORKS.testnet.chainId);
    expect(CHAIN_CONFIG.evmChainId).toBe(NETWORKS.testnet.evmChainId);

    expect(TOKENS.QOR.address).toBe('0x0000000000000000000000000000000000000000');
    expect(TOKENS.QOR.decimals).toBe(18);
    expect(TOKENS.fUSD.address).toBe('0x97143B771D34ddb9130b807b135Ae675A5a963CA');
    expect(TOKENS.fUSD.decimals).toBe(6);
    expect(TOKENS.fETH.address).toBe('0x02292293c13880a26242690eb70a0e42B8E91c28');
    expect(TOKENS.fETH.decimals).toBe(18);
    expect(TOKENS.fBTC.address).toBe('0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A');
    expect(TOKENS.fBTC.decimals).toBe(8);

    expect(PRECOMPILES.pqcVerify).toBe('0x0000000000000000000000000000000000000A01');
    expect(PRECOMPILES.pqcKeyStatus).toBe('0x0000000000000000000000000000000000000A02');
    expect(getAddress(PRECOMPILES.pqcVerify)).toBe('0x0000000000000000000000000000000000000a01');
    expect(getAddress(PRECOMPILES.pqcKeyStatus)).toBe('0x0000000000000000000000000000000000000a02');
    expect(toFunctionSelector(IQORE_PQC_ABI[0])).toBe(PRECOMPILE_SELECTORS.pqcVerify);
    expect(toFunctionSelector(QORE_PQC_ABI[0])).toBe(PRECOMPILE_SELECTORS.pqcVerify);
    expect(toFunctionSelector(QORE_PQC_ABI[1])).toBe(PRECOMPILE_SELECTORS.pqcKeyStatus);

    expect(PQC_CONSTANTS.mlDsa87PublicKeyLength).toBe(2592);
    expect(PQC_CONSTANTS.mlDsa87SignatureLength).toBe(4627);
    expect(PQC_CONSTANTS.mlKem1024PublicKeyLength).toBe(1568);
  });

  it('round-trips @qorechain/qoreseal ML-KEM-1024 hybrid envelopes', () => {
    const recipientKeys = generateSealKeys();
    const outsiderKeys = generateSealKeys();
    expect(recipientKeys.mlkemPublicKey.length).toBe(ML_KEM_1024_PUBLIC_KEY_LENGTH);

    const payload = new TextEncoder().encode('qoredark-smoke-rfq');
    const envelope = seal({
      chainId: CHAIN_CONFIG.cosmosChainId,
      purpose: 'qoredark-rfq-v1',
      recipients: [recipientOf(recipientKeys)],
      plaintext: payload,
    });

    const decrypted = open({
      chainId: CHAIN_CONFIG.cosmosChainId,
      purpose: 'qoredark-rfq-v1',
      envelope,
      keys: recipientKeys,
    });
    expect(new TextDecoder().decode(decrypted)).toBe('qoredark-smoke-rfq');

    expect(() =>
      open({
        chainId: CHAIN_CONFIG.cosmosChainId,
        purpose: 'qoredark-rfq-v1',
        envelope,
        keys: outsiderKeys,
      }),
    ).toThrow();
  });

  it('signs and verifies raw 32-byte digest with @qorechain/qoresign ML-DSA-87', () => {
    // Deterministic 12-word BIP-39 test mnemonic
    const testMnemonic =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const classical = deriveClassicalKey({ mnemonic: testMnemonic, type: 'eth_secp256k1' });
    const addr = addressFromPublicKey(classical.publicKey, 'eth_secp256k1');
    const pqKey = deriveCanonicalPqKey({ mnemonic: testMnemonic, address: addr.bech32 });

    expect(pqKey.publicKey.length).toBe(ML_DSA_87_PUBLIC_KEY_LENGTH);

    const digestHex = keccak256(stringToHex('qoredark-quote-probe'));
    const digestBytes = hexToBytes(digestHex);
    const sig = pqSign(pqKey.secretKey, digestBytes);

    expect(sig.length).toBe(ML_DSA_87_SIGNATURE_LENGTH);
    expect(pqVerify(pqKey.publicKey, digestBytes, sig)).toBe(true);

    const tampered = Uint8Array.from(digestBytes);
    tampered[0] ^= 0xff;
    expect(pqVerify(pqKey.publicKey, tampered, sig)).toBe(false);
  });

  it.skipIf(process.env.QORE_LIVE_PROBE !== '1')(
    'probes live Chain 9800 tokens and PQC precompiles (0x0A01, 0x0A02)',
    async () => {
    const client = createPublicClient({
      transport: http(CHAIN_CONFIG.evmRpcUrl),
    });

    const chainId = await client.getChainId();
    expect(chainId).toBe(9800);

    for (const token of [TOKENS.fUSD, TOKENS.fETH, TOKENS.fBTC]) {
      const [symbol, decimals] = await Promise.all([
        client.readContract({
          address: token.address,
          abi: ERC20_ABI,
          functionName: 'symbol',
        }),
        client.readContract({
          address: token.address,
          abi: ERC20_ABI,
          functionName: 'decimals',
        }),
      ]);
      expect(symbol).toBe(token.symbol);
      expect(Number(decimals)).toBe(token.decimals);
    }

    // Verify 0x...0A01 accepts raw ML-DSA-87 signature over a 32-byte digest
    const testMnemonic =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    const classical = deriveClassicalKey({ mnemonic: testMnemonic, type: 'eth_secp256k1' });
    const addr = addressFromPublicKey(classical.publicKey, 'eth_secp256k1');
    const pqKey = deriveCanonicalPqKey({ mnemonic: testMnemonic, address: addr.bech32 });
    const digestHex = keccak256(stringToHex('qoredark-live-precompile-probe'));
    const digestBytes = hexToBytes(digestHex);
    const sig = pqSign(pqKey.secretKey, digestBytes);

    const validOnChain = await precompiles.pqcVerify(client, {
      pubkey: toHex(pqKey.publicKey),
      signature: toHex(sig),
      message: digestHex,
    });
    expect(validOnChain).toBe(true);

    const wrongDigest = keccak256(stringToHex('qoredark-wrong-digest'));
    const invalidOnChain = await precompiles.pqcVerify(client, {
      pubkey: toHex(pqKey.publicKey),
      signature: toHex(sig),
      message: wrongDigest,
    });
    expect(invalidOnChain).toBe(false);

    // Verify 0x...0A02 returns structured 4-output tuple for both unregistered and registered accounts
    const [unregRegistered, unregAlg, unregPubkey, unregPop] = await client.readContract({
      address: getAddress(PRECOMPILES.pqcKeyStatus),
      abi: QORE_PQC_ABI,
      functionName: 'pqcKeyStatus',
      args: ['0x000000000000000000000000000000000000dEaD'],
    });
    expect(unregRegistered).toBe(false);
    expect(unregAlg).toBe(0);
    expect(unregPubkey).toBe('0x');
    expect(unregPop).toBe(false);

    const [regRegistered, regAlg, regPubkey, regPop] = await client.readContract({
      address: getAddress(PRECOMPILES.pqcKeyStatus),
      abi: QORE_PQC_ABI,
      functionName: 'pqcKeyStatus',
      args: [addr.hex as `0x${string}`],
    });
    expect(typeof regRegistered).toBe('boolean');
    expect(typeof regAlg).toBe('number');
    expect(typeof regPop).toBe('boolean');
    if (regRegistered) {
      expect(regAlg).toBe(1);
      expect(regPubkey.length).toBe(2 + ML_DSA_87_PUBLIC_KEY_LENGTH * 2);
    }
  }, 30_000);
});
