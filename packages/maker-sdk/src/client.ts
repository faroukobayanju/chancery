import WebSocket from 'ws';
import {
  concatBytes,
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  hexToBytes,
  http,
  keccak256,
  toBytes,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { recipientOf, sealKeysFromSeed } from '@qorechain/qoreseal';
import { pqKeyFromSeed, pqVerify } from '@qorechain/qoresign';
import {
  CHAIN_CONFIG,
  PROTOCOL_CONSTANTS,
  QORE_DARK_DESK_ABI,
  StaleRoomEpochError,
  TOKENS,
  computeKemKeyHash,
  computeNetDeltas,
  computePqcKeyHash,
  deserializeEnvelope,
  hashQuote,
  sealNettingEnvelope,
  serializeEnvelope,
  serializeKemRecipient,
  signAndSealQuote,
  signNettedBatch,
  unsealNettingEnvelope,
  unsealRfqEnvelope,
  type KemRecipient,
  type KemSecretKey,
  type MakerDirectoryEntry,
  type NettingCosignPayload,
  type NettingProposalPayload,
  type Quote,
  type RelayWsMessage,
  type RfqPayload,
  type SealedEnvelope,
  type SerializedSealedEnvelope,
} from '@qoredark/shared';
import { PricingEngine, type ComputedQuoteTerms, type PricingEngineConfig } from './pricing.js';

export interface DerivedMakerIdentity {
  seedHex: Hex;
  evmPrivateKey: Hex;
  address: Address;
  kemKeys: KemSecretKey;
  kemRecipient: KemRecipient;
  kemKeyHash: Hex;
  pqcKeys: { publicKey: Uint8Array; secretKey: Uint8Array };
  pqcKeyHash: Hex;
}

export function deriveMakerKeysFromSeed(seedInput: string | Uint8Array): DerivedMakerIdentity {
  const rootSeedHex =
    typeof seedInput === 'string'
      ? keccak256(toBytes(seedInput))
      : seedInput.length === 32
        ? toHex(seedInput)
        : keccak256(seedInput);
  const rootSeed = hexToBytes(rootSeedHex);

  const kemKeys = sealKeysFromSeed(rootSeed);
  const kemRecipient = recipientOf(kemKeys);
  const kemKeyHash = computeKemKeyHash(kemRecipient);

  const pqcSeed = hexToBytes(keccak256(concatBytes([rootSeed, toBytes(':qoredark-mldsa87')])));
  const pqcKeys = pqKeyFromSeed(pqcSeed);
  const pqcKeyHash = computePqcKeyHash(pqcKeys.publicKey);

  const evmPrivateKey = keccak256(concatBytes([rootSeed, toBytes(':qoredark-evm')]));
  const account = privateKeyToAccount(evmPrivateKey);

  return {
    seedHex: rootSeedHex,
    evmPrivateKey,
    address: account.address,
    kemKeys,
    kemRecipient,
    kemKeyHash,
    pqcKeys,
    pqcKeyHash,
  };
}

export function normalizeRelayWsUrl(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  if (parsed.pathname === '' || parsed.pathname === '/') {
    parsed.pathname = '/ws';
  }
  return parsed.toString();
}

export interface DarkMakerClientOptions {
  relayUrl: string;
  deskName: string;
  makerAddress: Address;
  deskAddress: Address;
  chainId?: number;
  kemKeys: KemSecretKey;
  pqcKeys: { publicKey: Uint8Array; secretKey: Uint8Array };
  supportedRoomIds?: bigint[];
  roomExpectedEpochs?: Record<string, bigint>;
  supportedTokens?: Address[];
  inventory?: Partial<Record<Address, bigint>>;
  minNotionalUsd?: number;
  maxNotionalUsd?: number;
  pricing?: PricingEngine | PricingEngineConfig;
  auditorKemRecipient?: KemRecipient | null;
  roomAuditors?: Record<string, KemRecipient>;
  autoQuote?: boolean;
  initialNonce?: bigint;
  evmPrivateKey?: Hex;
  rpcUrl?: string;
}

export interface RogueWithdrawResult {
  deskName: string;
  makerAddress: Address;
  token: Address;
  previousInventory: string;
  withdrawnAmount: string;
  mode: 'onchain' | 'simulated';
  txHash?: Hex;
}

export type RfqHandler = (rfq: RfqPayload, envelope: SealedEnvelope) => void | Promise<void>;

const PLACEHOLDER_DESK_ADDRESS = '0x0000000000000000000000000000000000009800';

export class DarkMakerClient {
  private _relayWsUrl: string;
  readonly deskName: string;
  readonly makerAddress: Address;
  readonly deskAddress: Address;
  readonly chainId: number;
  readonly kemKeys: KemSecretKey;
  readonly pqcKeys: { publicKey: Uint8Array; secretKey: Uint8Array };
  readonly kemKeyHash: Hex;
  readonly pqcKeyHash: Hex;
  readonly supportedRoomIds: bigint[];
  readonly supportedTokens: Address[];
  readonly minNotionalUsd?: number;
  readonly maxNotionalUsd?: number;
  readonly pricing: PricingEngine;
  readonly autoQuote: boolean;

  private readonly roomExpectedEpochs = new Map<string, bigint>();
  private readonly roomAuditors = new Map<string, KemRecipient>();
  private readonly defaultAuditorKemRecipient: KemRecipient | null;
  private readonly inventoryMap = new Map<string, bigint>();
  private readonly rfqHandlers = new Set<RfqHandler>();
  private readonly errorHandlers = new Set<(err: Error) => void>();
  private readonly wiretapHandlers = new Set<
    (event: Extract<RelayWsMessage, { type: 'wiretap:event' }>) => void
  >();
  private readonly cosignedBatchIds = new Set<string>();
  private readonly cosignedBatchNonces = new Set<bigint>();
  private readonly nettedQuoteHashes = new Set<string>();
  private readonly nettedQuoteNonces = new Set<bigint>();
  private readonly nettedInventoryGroupIds = new Set<bigint>();
  private readonly evmPrivateKey?: Hex;
  private readonly rpcUrl?: string;

  private nextNonce: bigint;
  private ws: WebSocket | null = null;
  private connectingPromise: Promise<void> | null = null;
  private cosignLock: Promise<void> = Promise.resolve();

  constructor(options: DarkMakerClientOptions) {
    this._relayWsUrl = normalizeRelayWsUrl(options.relayUrl);
    this.deskName = options.deskName;
    this.makerAddress = getAddress(options.makerAddress);
    this.deskAddress = getAddress(options.deskAddress);
    this.chainId = options.chainId ?? CHAIN_CONFIG.evmChainId;
    this.kemKeys = options.kemKeys;
    this.pqcKeys = options.pqcKeys;
    this.kemKeyHash = computeKemKeyHash(recipientOf(options.kemKeys));
    this.pqcKeyHash = computePqcKeyHash(options.pqcKeys.publicKey);
    this.supportedRoomIds = options.supportedRoomIds ?? [0n];
    this.supportedTokens = (
      options.supportedTokens ?? [
        TOKENS.QOR.address,
        TOKENS.fUSD.address,
        TOKENS.fETH.address,
        TOKENS.fBTC.address,
      ]
    ).map((t) => getAddress(t));
    this.minNotionalUsd = options.minNotionalUsd;
    this.maxNotionalUsd = options.maxNotionalUsd;
    this.pricing =
      options.pricing instanceof PricingEngine
        ? options.pricing
        : new PricingEngine(options.pricing);
    this.defaultAuditorKemRecipient = options.auditorKemRecipient ?? null;
    this.autoQuote = options.autoQuote ?? true;
    this.nextNonce = options.initialNonce ?? BigInt(Date.now()) * 1000n;
    this.evmPrivateKey = options.evmPrivateKey;
    this.rpcUrl = options.rpcUrl;

    if (options.roomExpectedEpochs) {
      for (const [roomId, epoch] of Object.entries(options.roomExpectedEpochs)) {
        this.roomExpectedEpochs.set(roomId, epoch);
      }
    }
    if (options.roomAuditors) {
      for (const [roomId, recipient] of Object.entries(options.roomAuditors)) {
        this.roomAuditors.set(roomId, recipient);
      }
    }
    if (options.inventory) {
      for (const [token, amount] of Object.entries(options.inventory)) {
        if (amount !== undefined) {
          this.inventoryMap.set(getAddress(token).toLowerCase(), amount);
        }
      }
    }
  }

  get relayWsUrl(): string {
    return this._relayWsUrl;
  }

  setRelayUrl(url: string): void {
    this._relayWsUrl = normalizeRelayWsUrl(url);
  }

  getDirectoryEntry(): MakerDirectoryEntry {
    return {
      makerAddress: this.makerAddress,
      deskName: this.deskName,
      kemRecipient: serializeKemRecipient(recipientOf(this.kemKeys)),
      kemKeyHash: this.kemKeyHash,
      pqcPublicKeyHex: toHex(this.pqcKeys.publicKey),
      pqcKeyHash: this.pqcKeyHash,
      supportedRoomIds: this.supportedRoomIds.map((r) => r.toString()),
      supportedTokens: [...this.supportedTokens],
      minNotionalUsd: this.minNotionalUsd,
      maxNotionalUsd: this.maxNotionalUsd,
      updatedAt: Math.floor(Date.now() / 1000),
    };
  }

  setRoomEpoch(roomId: bigint, epoch: bigint): void {
    this.roomExpectedEpochs.set(roomId.toString(), epoch);
  }

  setInventory(token: Address, amount: bigint): void {
    this.inventoryMap.set(getAddress(token).toLowerCase(), amount);
  }

  getInventory(token: Address): bigint {
    return this.inventoryMap.get(getAddress(token).toLowerCase()) ?? 0n;
  }

  restockInventory(token: Address, amount: bigint): void {
    const normalized = getAddress(token).toLowerCase();
    const prev = this.inventoryMap.get(normalized) ?? 0n;
    this.inventoryMap.set(normalized, prev + amount);
  }

  onRfq(handler: RfqHandler): () => void {
    this.rfqHandlers.add(handler);
    return () => {
      this.rfqHandlers.delete(handler);
    };
  }

  onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler);
    return () => {
      this.errorHandlers.delete(handler);
    };
  }

  onWiretap(
    handler: (event: Extract<RelayWsMessage, { type: 'wiretap:event' }>) => void,
  ): () => void {
    this.wiretapHandlers.add(handler);
    return () => {
      this.wiretapHandlers.delete(handler);
    };
  }

  async connect(options: { subscribeWiretap?: boolean } = {}): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectingPromise) return this.connectingPromise;

    this.connectingPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this._relayWsUrl);
      this.ws = ws;

      const onOpen = () => {
        ws.off('error', onConnectError);
        this.sendMessage({ type: 'maker:register', maker: this.getDirectoryEntry() });
        if (options.subscribeWiretap) {
          ws.send(JSON.stringify({ type: 'wiretap:subscribe' }));
        }
        this.connectingPromise = null;
        resolve();
      };

      const onConnectError = (err: Error) => {
        ws.off('open', onOpen);
        this.connectingPromise = null;
        if (this.ws === ws) this.ws = null;
        reject(err);
      };

      ws.once('open', onOpen);
      ws.once('error', onConnectError);

      ws.on('message', (raw) => {
        void this.handleRawMessage(raw).catch((err) => {
          this.emitError(err instanceof Error ? err : new Error(String(err)));
        });
      });

      ws.on('error', (err) => {
        this.emitError(err);
      });

      ws.on('close', () => {
        if (this.ws === ws) this.ws = null;
      });
    });

    return this.connectingPromise;
  }

  async disconnect(): Promise<void> {
    this.connectingPromise = null;
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;

    if (ws.readyState === WebSocket.CLOSED) return;

    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(fallback);
        resolve();
      };
      const fallback = setTimeout(() => {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        finish();
      }, 1_000);
      fallback.unref?.();

      ws.once('close', finish);
      try {
        ws.close();
      } catch {
        finish();
      }
    });
  }

  recordFillOutcome(
    taker: Address,
    filled: boolean,
    options?: { makerToken?: Address; groupId?: bigint; rfqId?: Hex },
  ): void {
    this.pricing.recordFillOutcome(taker, filled);
    if (options?.makerToken) {
      if (filled && options.groupId !== undefined) {
        this.pricing.markGroupConsumed(options.makerToken, options.groupId);
      } else if (!filled && options.rfqId) {
        this.pricing.releaseQuoteReservation(options.makerToken, options.rfqId);
      }
    }
  }

  async publishBlindQuote(
    rfq: RfqPayload,
    termsOverride?: ComputedQuoteTerms,
    auditorOverride?: KemRecipient,
  ): Promise<{ quote: Quote; envelope: SerializedSealedEnvelope }> {
    const available = this.getInventory(rfq.makerToken);
    const terms =
      termsOverride ?? this.pricing.computeQuote(rfq, undefined, available);

    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const proposedDeadline = nowSec + BigInt(terms.ttlSeconds);
    const deadline = proposedDeadline <= rfq.deadline ? proposedDeadline : rfq.deadline;

    const quote: Quote = {
      rfqId: rfq.rfqId,
      roomId: rfq.roomId,
      roomEpoch: rfq.roomEpoch,
      maker: this.makerAddress,
      taker: getAddress(rfq.taker),
      makerToken: getAddress(rfq.makerToken),
      makerAmount: terms.makerAmount,
      takerToken: getAddress(rfq.takerToken),
      takerAmount: rfq.takerAmount,
      deadline,
      nonce: this.nextNonce++,
      inventoryGroupId: terms.inventoryGroupId,
    };

    const auditor =
      auditorOverride ??
      this.roomAuditors.get(rfq.roomId.toString()) ??
      (rfq.roomId !== 0n ? this.defaultAuditorKemRecipient ?? undefined : undefined);

    const sealed = await signAndSealQuote(
      quote,
      this.chainId,
      this.deskAddress,
      this.pqcKeys.secretKey,
      this.pqcKeys.publicKey,
      rfq.takerKemRecipient,
      auditor,
    );
    const serialized = serializeEnvelope(sealed);
    this.sendMessage({ type: 'quote:deliver', envelope: serialized });

    return { quote, envelope: serialized };
  }

  /**
   * Validates an unsealed bilateral netting proposal (`quotes` all genuinely ML-DSA-87 signed by this Maker,
   * exact `computeNetDeltas` parity with `batch.deltas`, unexpired deadlines, zero duplicate quotes/nonces),
   * signs `hashNettedBatch` with Maker's `ML-DSA-87` key, and returns a sealed `netting:cosign` envelope.
   * Serialized via `cosignLock` to eliminate async TOCTOU races across RPC checks and state commits.
   */
  async cosignNettedBatchProposal(
    proposal: NettingProposalPayload,
    auditorOverride?: KemRecipient,
  ): Promise<{ cosignPayload: NettingCosignPayload; envelope: SerializedSealedEnvelope }> {
    const prevLock = this.cosignLock;
    let releaseLock!: () => void;
    this.cosignLock = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await prevLock;
    try {
      return await this.executeCosignNettedBatchProposal(proposal, auditorOverride);
    } finally {
      releaseLock();
    }
  }

  private async executeCosignNettedBatchProposal(
    proposal: NettingProposalPayload,
    auditorOverride?: KemRecipient,
  ): Promise<{ cosignPayload: NettingCosignPayload; envelope: SerializedSealedEnvelope }> {
    const batch = proposal.batch;
    const quotes = proposal.quotes;
    const zeroBytes32 = `0x${'00'.repeat(32)}`;
    const nowSec = BigInt(Math.floor(Date.now() / 1000));

    if (getAddress(batch.partyB).toLowerCase() !== this.makerAddress.toLowerCase()) {
      throw new Error(
        `Netted batch partyB (${batch.partyB}) does not match Maker address (${this.makerAddress})`,
      );
    }
    if (getAddress(batch.partyA).toLowerCase() === this.makerAddress.toLowerCase()) {
      throw new Error('Netted batch partyA and partyB cannot be identical');
    }
    if (batch.batchId.toLowerCase() === zeroBytes32 || batch.auditBundleHash.toLowerCase() === zeroBytes32) {
      throw new Error('Netted batch batchId and auditBundleHash must be non-zero');
    }
    if (
      quotes.length < PROTOCOL_CONSTANTS.minNettedFills ||
      quotes.length > PROTOCOL_CONSTANTS.maxNettedFills
    ) {
      throw new Error(
        `Netted batch requires ${PROTOCOL_CONSTANTS.minNettedFills}..${PROTOCOL_CONSTANTS.maxNettedFills} fills`,
      );
    }
    if (batch.fillCount !== quotes.length) {
      throw new Error(
        `Netted batch fillCount (${batch.fillCount}) does not match provided quotes (${quotes.length})`,
      );
    }
    if (!Array.isArray(batch.consumedQuotes) || batch.consumedQuotes.length !== quotes.length) {
      throw new Error(
        `Netted batch consumedQuotes length (${batch.consumedQuotes?.length ?? 0}) does not match provided quotes (${quotes.length})`,
      );
    }
    if (batch.deltas.length < 1 || batch.deltas.length > PROTOCOL_CONSTANTS.maxNettedDeltas) {
      throw new Error(`Invalid netted delta count: ${batch.deltas.length}`);
    }
    if (batch.deadline <= nowSec) {
      throw new Error('Netted batch deadline has already expired');
    }
    if (batch.deadline > nowSec + BigInt(PROTOCOL_CONSTANTS.maxQuoteTtlSeconds)) {
      throw new Error('Netted batch deadline exceeds MAX_QUOTE_TTL');
    }
    if (!this.supportedRoomIds.some((id) => id === batch.roomId)) {
      throw new Error(
        `Unsupported roomId ${batch.roomId.toString()} for Maker ${this.deskName}`,
      );
    }
    const expectedEpoch =
      batch.roomId === 0n ? undefined : this.roomExpectedEpochs.get(batch.roomId.toString());
    if (expectedEpoch !== undefined && batch.roomEpoch !== expectedEpoch) {
      throw new StaleRoomEpochError(expectedEpoch, batch.roomEpoch);
    }
    if (this.cosignedBatchIds.has(batch.batchId.toLowerCase())) {
      throw new Error(`Netted batch ${batch.batchId} has already been co-signed`);
    }
    if (this.cosignedBatchNonces.has(batch.nonce)) {
      throw new Error(`Netted batch nonce ${batch.nonce.toString()} has already been co-signed`);
    }

    const partyALower = getAddress(batch.partyA).toLowerCase();
    const seenQuoteHashes = new Set<string>();
    const seenNonces = new Set<bigint>();
    const seenGroupIds = new Set<bigint>();

    for (let i = 0; i < quotes.length; i++) {
      const rec = quotes[i];
      const q = rec.quote;
      if (getAddress(q.maker).toLowerCase() !== this.makerAddress.toLowerCase()) {
        throw new Error(`Quoted fill #${i} belongs to ${q.maker}, not ${this.makerAddress}`);
      }
      if (getAddress(q.taker).toLowerCase() !== partyALower) {
        throw new Error(`Quoted fill #${i} taker (${q.taker}) does not match batch partyA (${batch.partyA})`);
      }
      if (q.roomId !== batch.roomId || q.roomEpoch !== batch.roomEpoch) {
        throw new Error(`Quoted fill #${i} roomId/roomEpoch does not match batch`);
      }
      const ref = batch.consumedQuotes[i];
      if (
        !ref ||
        getAddress(ref.maker).toLowerCase() !== getAddress(q.maker).toLowerCase() ||
        ref.nonce !== q.nonce ||
        ref.inventoryGroupId !== q.inventoryGroupId
      ) {
        throw new Error(
          `Netted batch consumedQuotes[${i}] does not match quotes[${i}] (maker/nonce/inventoryGroupId)`,
        );
      }
      if (q.deadline <= nowSec) {
        throw new Error(`Quoted fill #${i} deadline has expired`);
      }
      if (batch.deadline > q.deadline) {
        throw new Error(
          `Quoted fill #${i} deadline (${q.deadline.toString()}) is earlier than batch deadline (${batch.deadline.toString()})`,
        );
      }

      const expectedQHash = hashQuote(this.chainId, this.deskAddress, q).toLowerCase();
      if (rec.quoteHash.toLowerCase() !== expectedQHash) {
        throw new Error(`Quoted fill #${i} quoteHash mismatch`);
      }
      if (seenQuoteHashes.has(expectedQHash) || this.nettedQuoteHashes.has(expectedQHash)) {
        throw new Error(`Quoted fill #${i} is duplicated or already netted`);
      }
      if (seenNonces.has(q.nonce) || this.nettedQuoteNonces.has(q.nonce)) {
        throw new Error(`Quoted fill #${i} reuses quote nonce ${q.nonce.toString()}`);
      }
      if (
        q.inventoryGroupId !== 0n &&
        (seenGroupIds.has(q.inventoryGroupId) ||
          this.nettedInventoryGroupIds.has(q.inventoryGroupId))
      ) {
        throw new Error(
          `Quoted fill #${i} reuses or conflicts on inventoryGroupId ${q.inventoryGroupId.toString()}`,
        );
      }

      if (computePqcKeyHash(rec.makerPublicKeyHex).toLowerCase() !== this.pqcKeyHash.toLowerCase()) {
        throw new Error(`Quoted fill #${i} public key hash does not match Maker PQC key`);
      }
      const verifiedSig = pqVerify(
        this.pqcKeys.publicKey,
        hexToBytes(expectedQHash as Hex),
        hexToBytes(rec.makerSignatureHex),
      );
      if (!verifiedSig) {
        throw new Error(`Quoted fill #${i} failed Maker ML-DSA-87 signature verification`);
      }

      seenQuoteHashes.add(expectedQHash);
      seenNonces.add(q.nonce);
      if (q.inventoryGroupId !== 0n) {
        seenGroupIds.add(q.inventoryGroupId);
      }
    }

    const expectedCalc = computeNetDeltas(
      quotes.map((r) => r.quote),
      batch.partyA,
      batch.partyB,
    );
    if (expectedCalc.deltas.length !== batch.deltas.length) {
      throw new Error(
        `Netted delta count mismatch: expected ${expectedCalc.deltas.length}, got ${batch.deltas.length}`,
      );
    }

    const expectedByToken = new Map(
      expectedCalc.deltas.map((d) => [getAddress(d.token).toLowerCase(), d]),
    );
    const seenDeltaTokens = new Set<string>();
    const makerLower = this.makerAddress.toLowerCase();
    for (const d of batch.deltas) {
      const tokKey = getAddress(d.token).toLowerCase();
      if (seenDeltaTokens.has(tokKey)) {
        throw new Error(`Duplicate netted token ${d.token} in batch`);
      }
      seenDeltaTokens.add(tokKey);
      const exp = expectedByToken.get(tokKey);
      if (
        !exp ||
        getAddress(d.from).toLowerCase() !== getAddress(exp.from).toLowerCase() ||
        getAddress(d.to).toLowerCase() !== getAddress(exp.to).toLowerCase() ||
        d.amount !== exp.amount
      ) {
        throw new Error(`Netted delta mismatch for token ${d.token}: refusing to blind-sign`);
      }
      if (getAddress(d.from).toLowerCase() === makerLower) {
        const available = this.getInventory(d.token);
        if (available < d.amount) {
          throw new Error(
            `Insufficient Maker inventory for outgoing net delta on ${d.token}: required ${d.amount.toString()}, available ${available.toString()}`,
          );
        }
      }
    }

    if (this.rpcUrl && this.deskAddress.toLowerCase() !== PLACEHOLDER_DESK_ADDRESS) {
      const chain = defineChain({
        id: this.chainId,
        name: CHAIN_CONFIG.name,
        nativeCurrency: { name: 'QOR', symbol: 'QOR', decimals: 18 },
        rpcUrls: { default: { http: [this.rpcUrl] } },
        blockExplorers: {
          default: { name: 'QoreChain Explorer', url: CHAIN_CONFIG.explorerUrl },
        },
      });
      const publicClient = createPublicClient({
        chain,
        transport: http(this.rpcUrl),
      });
      const bytecode = await publicClient.getCode({ address: this.deskAddress });
      if (bytecode && bytecode !== '0x') {
        for (let i = 0; i < quotes.length; i++) {
          const q = quotes[i].quote;
          const nonceUsedOnchain = (await publicClient.readContract({
            address: this.deskAddress,
            abi: QORE_DARK_DESK_ABI,
            functionName: 'usedNonces',
            args: [this.makerAddress, q.nonce],
          })) as boolean;
          if (nonceUsedOnchain) {
            throw new Error(
              `Quoted fill #${i} nonce ${q.nonce.toString()} is already consumed on-chain`,
            );
          }
          if (q.inventoryGroupId !== 0n) {
            const groupUsedOnchain = (await publicClient.readContract({
              address: this.deskAddress,
              abi: QORE_DARK_DESK_ABI,
              functionName: 'groupConsumed',
              args: [this.makerAddress, q.inventoryGroupId],
            })) as boolean;
            if (groupUsedOnchain) {
              throw new Error(
                `Quoted fill #${i} inventoryGroupId ${q.inventoryGroupId.toString()} is already consumed on-chain`,
              );
            }
          }
        }
      }
    }

    const signed = signNettedBatch(
      batch,
      this.chainId,
      this.deskAddress,
      this.pqcKeys.secretKey,
      this.pqcKeys.publicKey,
    );

    this.cosignedBatchIds.add(batch.batchId.toLowerCase());
    this.cosignedBatchNonces.add(batch.nonce);
    for (const qHash of seenQuoteHashes) {
      this.nettedQuoteHashes.add(qHash);
    }
    for (const qNonce of seenNonces) {
      this.nettedQuoteNonces.add(qNonce);
    }
    for (const groupId of seenGroupIds) {
      this.nettedInventoryGroupIds.add(groupId);
    }
    for (const rec of quotes) {
      if (rec.quote.inventoryGroupId !== 0n) {
        this.pricing.markGroupConsumed(rec.quote.makerToken, rec.quote.inventoryGroupId);
      }
    }

    const cosignPayload: NettingCosignPayload = {
      version: 1,
      kind: 'netting-cosign',
      batchId: batch.batchId,
      roomId: batch.roomId,
      roomEpoch: batch.roomEpoch,
      batchHash: signed.batchHash,
      partyA: getAddress(batch.partyA),
      partyB: this.makerAddress,
      makerSignatureHex: signed.signatureHex,
      makerPublicKeyHex: signed.publicKeyHex,
      createdAt: Math.floor(Date.now() / 1000),
    };

    const auditor =
      auditorOverride ??
      this.roomAuditors.get(batch.roomId.toString()) ??
      (batch.roomId !== 0n ? this.defaultAuditorKemRecipient ?? undefined : undefined);

    const sealed = await sealNettingEnvelope(cosignPayload, [proposal.takerKemRecipient], auditor);
    return {
      cosignPayload,
      envelope: serializeEnvelope(sealed),
    };
  }

  async simulateRogueWithdraw(
    token: Address,
    recipient?: Address,
  ): Promise<RogueWithdrawResult> {
    const normalizedToken = getAddress(token);
    const prevLocal = this.getInventory(normalizedToken);
    const targetRecipient = getAddress(recipient ?? this.makerAddress);

    if (this.evmPrivateKey && this.rpcUrl) {
      const chain = defineChain({
        id: this.chainId,
        name: CHAIN_CONFIG.name,
        nativeCurrency: { name: 'QOR', symbol: 'QOR', decimals: 18 },
        rpcUrls: { default: { http: [this.rpcUrl] } },
        blockExplorers: {
          default: { name: 'QoreChain Explorer', url: CHAIN_CONFIG.explorerUrl },
        },
      });
      const publicClient = createPublicClient({
        chain,
        transport: http(this.rpcUrl),
      });
      const onchainBal = await publicClient.readContract({
        address: this.deskAddress,
        abi: QORE_DARK_DESK_ABI,
        functionName: 'balances',
        args: [this.makerAddress, normalizedToken],
      });

      if (onchainBal > 0n) {
        const account = privateKeyToAccount(this.evmPrivateKey);
        const walletClient = createWalletClient({
          account,
          chain,
          transport: http(this.rpcUrl),
        });
        const txHash = await walletClient.writeContract({
          address: this.deskAddress,
          abi: QORE_DARK_DESK_ABI,
          functionName: 'withdrawTo',
          args: [normalizedToken, onchainBal, targetRecipient],
        });
        const rogueReceipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
        if (rogueReceipt.status !== 'success') {
          throw new Error(`Rogue withdrawTo transaction reverted (${txHash})`);
        }
        this.setInventory(normalizedToken, 0n);
        return {
          deskName: this.deskName,
          makerAddress: this.makerAddress,
          token: normalizedToken,
          previousInventory: prevLocal.toString(),
          withdrawnAmount: onchainBal.toString(),
          mode: 'onchain',
          txHash,
        };
      }
    }

    this.setInventory(normalizedToken, 0n);
    return {
      deskName: this.deskName,
      makerAddress: this.makerAddress,
      token: normalizedToken,
      previousInventory: prevLocal.toString(),
      withdrawnAmount: prevLocal.toString(),
      mode: 'simulated',
    };
  }

  private sendMessage(message: RelayWsMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(`DarkMakerClient (${this.deskName}) is not connected to relay`);
    }
    this.ws.send(JSON.stringify(message));
  }

  private emitError(err: Error): void {
    for (const handler of this.errorHandlers) {
      handler(err);
    }
  }

  private async handleRawMessage(raw: WebSocket.RawData): Promise<void> {
    const parsed = JSON.parse(raw.toString()) as RelayWsMessage;
    if (parsed.type === 'wiretap:event') {
      for (const handler of this.wiretapHandlers) {
        handler(parsed);
      }
      return;
    }

    if (parsed.type === 'relay:error') {
      this.emitError(new Error(`Relay error [${parsed.code}]: ${parsed.message}`));
      return;
    }

    if (parsed.type === 'netting:propose') {
      const envelope = deserializeEnvelope(parsed.envelope);
      if (envelope.kind !== 'netting-propose') {
        return;
      }
      if (!this.isTargetRecipient(envelope)) {
        return;
      }
      if (!this.supportedRoomIds.some((id) => id === envelope.roomId)) {
        return;
      }

      const expectedEpoch =
        envelope.roomId === 0n ? undefined : this.roomExpectedEpochs.get(envelope.roomId.toString());
      const unsealed = await unsealNettingEnvelope(envelope, this.kemKeys, expectedEpoch);
      if (unsealed.kind !== 'netting-propose') {
        return;
      }
      const { envelope: cosignEnv } = await this.cosignNettedBatchProposal(unsealed);
      this.sendMessage({ type: 'netting:cosign', envelope: cosignEnv });
      return;
    }

    if (parsed.type !== 'rfq:broadcast') {
      return;
    }

    const envelope = deserializeEnvelope(parsed.envelope);
    if (!this.isTargetRecipient(envelope)) {
      return;
    }
    if (!this.supportedRoomIds.some((id) => id === envelope.roomId)) {
      return;
    }

    const expectedEpoch =
      envelope.roomId === 0n ? undefined : this.roomExpectedEpochs.get(envelope.roomId.toString());
    const rfq = await unsealRfqEnvelope(envelope, this.kemKeys, expectedEpoch);

    for (const handler of this.rfqHandlers) {
      await handler(rfq, envelope);
    }

    if (!this.autoQuote) {
      return;
    }

    if (!this.supportsToken(rfq.makerToken) || !this.supportsToken(rfq.takerToken)) {
      return;
    }

    const notionalUsd = this.pricing.computeUsdNotional(rfq.takerToken, rfq.takerAmount);
    if (this.minNotionalUsd !== undefined && notionalUsd < this.minNotionalUsd) {
      return;
    }
    if (this.maxNotionalUsd !== undefined && notionalUsd > this.maxNotionalUsd) {
      return;
    }

    const available = this.getInventory(rfq.makerToken);
    if (available <= 0n) {
      return;
    }

    try {
      const terms = this.pricing.computeQuote(rfq, undefined, available);
      await this.publishBlindQuote(rfq, terms);
    } catch (err) {
      // Skip quoting gracefully on insufficient inventory or expired RFQ
      if (
        err instanceof Error &&
        (err.name === 'InsufficientInventoryError' || err.name === 'RfqExpiredError')
      ) {
        return;
      }
      throw err;
    }
  }

  private isTargetRecipient(envelope: SealedEnvelope): boolean {
    if (envelope.recipientKeyHashes.length === 0) return true;
    const myHash = this.kemKeyHash.toLowerCase();
    return envelope.recipientKeyHashes.some((h) => h.toLowerCase() === myHash);
  }

  private supportsToken(token: Address): boolean {
    const target = getAddress(token).toLowerCase();
    return this.supportedTokens.some((t) => t.toLowerCase() === target);
  }
}
