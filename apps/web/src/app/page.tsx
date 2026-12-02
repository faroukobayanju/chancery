'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useAccount, usePublicClient, useWalletClient } from 'wagmi';
import { getAddress, hexToBytes, toHex, type Address, type Hex } from 'viem';
import { pqKeyFromSeed } from '@qorechain/qoresign';
import {
  CHAIN_CONFIG,
  PROTOCOL_CONSTANTS,
  buildAndSealAuditBundle,
  computeKemKeyHash,
  computeNetDeltas,
  computePqcKeyHash,
  computeTradeId,
  deserializeEnvelope,
  deserializeQuoteEnvelope,
  hashNettedBatch,
  sealNettingEnvelope,
  sealRfqEnvelope,
  serializeEnvelope,
  signNettedBatch,
  unsealAndVerifyQuote,
  unsealNettingEnvelope,
  verifyNettedBatchSignature,
  type AuditBundlePayload,
  type AuditQuoteRecord,
  type KemRecipient,
  type MakerDirectoryEntry,
  type NettedEpochBatch,
  type NettingProposalPayload,
  type RelayWsMessage,
  type RfqPayload,
  type SealedEnvelope,
  type TokenSymbol,
  type TrancheEscrowState,
} from '@qoredark/shared';
import {
  DEFAULT_DESK_ADDRESS,
  DEFAULT_RELAY_HTTP_URL,
  DEFAULT_RELAY_WS_URL,
  SANDBOX_MAKER_SEEDS,
  createQorechainPublicClient,
  createRandomSessionKemIdentity,
  deriveDeterministicIdentity,
  getDefaultAuditorIdentity,
  getDemoTakerIdentity,
  getTokenByAddress,
  getTokenBySymbol,
  hasLiveDeskContract,
  queryPqcKeyStatus,
  shortHex,
  type PqcKeyStatusInfo,
  type SessionKemIdentity,
} from '../lib/qorechain';
import {
  assertQuoteNotConsumed,
  buildDemoSeededVaultBalances,
  buildRandomRfqId,
  canQueueQuoteForNetting,
  computeTrancheSchedule,
  cosignNettedBatchWithSandboxMaker,
  depositErc20ToVault,
  depositNativeToVault,
  executeFillQuote,
  executeOpenTrancheEscrow,
  executeReleaseTranche,
  executeSettleNettedEpoch,
  executeSlashMakerDefault,
  fetchRelayAuditBundle,
  fetchRelayHealth,
  fetchRelayMakers,
  fetchRelayWiretap,
  generateSandboxQuotesForRfq,
  getAnchoredAuditHash,
  getSandboxMakerDirectory,
  postRelayAuditBundle,
  pruneConsumedMakerQuotes,
  readDeskPqcKeyHash,
  readProtocolFeeBps,
  readRoomInfo,
  readTakerStats,
  readTrancheEscrow,
  readVaultBalances,
  registerDeskPqcKeyTx,
  resolveNettingBatchTarget,
  sortQuotesByBestPrice,
  triggerDemoRogueWithdraw,
  validateChunkBps,
  validateDeliveredQuote,
  validateDemoNettedSettlement,
  validateDemoSettlement,
  validateMinBlockInterval,
  withdrawToStealth,
  type DecryptedDeskQuote,
  type NettedBatchQueueEntry,
  type NettedBatchReceipt,
  type OnchainRoomInfo,
  type OnchainTakerStats,
  type SettledTradeReceipt,
  type SlashedBondReceipt,
  type VaultTokenBalances,
  type WiretapFeedEvent,
} from '../lib/deskClient';
import { VaultPanel } from '../components/VaultPanel';
import { RfqDesk } from '../components/RfqDesk';
import { InspectorTabs } from '../components/InspectorTabs';
import {
  NettingDrawer,
  type MakerNettingCosignState,
  type StagedNettedBatchState,
} from '../components/NettingDrawer';
import { GitMerge, KeyRound, Radio, RefreshCw, ShieldCheck } from 'lucide-react';

function ChanceryMark() {
  return (
    <svg width="24" height="24" viewBox="0 0 256 256" fill="none" aria-hidden="true" className="shrink-0">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        d="M128 24C70.562 24 24 70.562 24 128C24 185.438 70.562 232 128 232C159.89 232 188.436 217.648 207.506 195.054L178.414 165.962C166.766 181.202 148.516 191 128 191C93.206 191 65 162.794 65 128C65 93.206 93.206 65 128 65C148.516 65 166.766 74.798 178.414 90.038L207.506 60.946C188.436 38.352 159.89 24 128 24Z"
        fill="#0C0D0D"
      />
      <rect x="106" y="106" width="44" height="44" rx="22" fill="#FF4D1C" />
      <rect x="176" y="114" width="56" height="28" rx="14" fill="#0C0D0D" />
    </svg>
  );
}

const QOREX_SIGNER_UNAVAILABLE_MSG =
  'QoreX signer unavailable — switch wallet to QoreChain Diana (Chain 9800) and wait for signer.';

export default function HomePage() {
  const { address: connectedAddress, isConnected } = useAccount();
  const wagmiPublicClient = usePublicClient({ chainId: CHAIN_CONFIG.evmChainId });
  const { data: walletClient } = useWalletClient({ chainId: CHAIN_CONFIG.evmChainId });

  const fallbackPublicClient = useMemo(() => createQorechainPublicClient(), []);
  const publicClient = wagmiPublicClient ?? fallbackPublicClient;

  // Session mode: QoreX connected wallet OR 1-Click Demo Taker Session
  const [demoEnabled, setDemoEnabled] = useState<boolean>(false);
  const demoIdentity = useMemo(() => getDemoTakerIdentity(), []);
  const auditorIdentity = useMemo(() => getDefaultAuditorIdentity(), []);

  const sessionMode: 'qorex' | 'demo' | 'disconnected' =
    isConnected && connectedAddress
      ? 'qorex'
      : demoEnabled
        ? 'demo'
        : 'disconnected';

  const activeAddress: Address | null =
    sessionMode === 'qorex'
      ? connectedAddress ?? null
      : sessionMode === 'demo'
        ? demoIdentity.address
        : null;

  // Ephemeral CSPRNG ML-KEM-1024 + X25519 and ML-DSA-87 session keys per connected QoreX address
  const qorexKemCacheRef = useRef<Map<string, SessionKemIdentity>>(new Map());
  const qorexPqcCacheRef = useRef<
    Map<
      string,
      {
        publicKey: Uint8Array;
        secretKey: Uint8Array;
        publicKeyHex: Hex;
        pqcKeyHash: Hex;
      }
    >
  >(new Map());
  const [qorexSessionKem, setQorexSessionKem] = useState<SessionKemIdentity | null>(null);
  const [qorexSessionPqc, setQorexSessionPqc] = useState<{
    publicKey: Uint8Array;
    secretKey: Uint8Array;
    publicKeyHex: Hex;
    pqcKeyHash: Hex;
  } | null>(null);

  useEffect(() => {
    if (sessionMode === 'qorex' && connectedAddress) {
      const cacheKey = connectedAddress.toLowerCase();
      let cachedKem = qorexKemCacheRef.current.get(cacheKey);
      if (!cachedKem) {
        cachedKem = createRandomSessionKemIdentity(connectedAddress);
        qorexKemCacheRef.current.set(cacheKey, cachedKem);
      }
      setQorexSessionKem(cachedKem);

      let cachedPqc = qorexPqcCacheRef.current.get(cacheKey);
      if (!cachedPqc) {
        const seed = new Uint8Array(32);
        globalThis.crypto.getRandomValues(seed);
        const kp = pqKeyFromSeed(seed);
        cachedPqc = {
          publicKey: kp.publicKey,
          secretKey: kp.secretKey,
          publicKeyHex: toHex(kp.publicKey),
          pqcKeyHash: computePqcKeyHash(kp.publicKey),
        };
        qorexPqcCacheRef.current.set(cacheKey, cachedPqc);
      }
      setQorexSessionPqc(cachedPqc);
    } else {
      setQorexSessionKem(null);
      setQorexSessionPqc(null);
    }
  }, [sessionMode, connectedAddress]);

  const activeKemIdentity =
    sessionMode === 'qorex'
      ? qorexSessionKem
      : sessionMode === 'demo'
        ? demoIdentity
        : null;

  const takerKemKeys = activeKemIdentity?.kemKeys ?? null;
  const takerKemRecipient = activeKemIdentity?.kemRecipient ?? null;
  const takerKemKeyHash = activeKemIdentity?.kemKeyHash ?? null;

  const activeTakerPqcKeys =
    sessionMode === 'qorex'
      ? qorexSessionPqc
      : sessionMode === 'demo'
        ? {
            publicKey: demoIdentity.pqcKeys.publicKey,
            secretKey: demoIdentity.pqcKeys.secretKey,
            publicKeyHex: toHex(demoIdentity.pqcKeys.publicKey),
            pqcKeyHash: demoIdentity.pqcKeyHash,
          }
        : null;

  // Relay & Maker directory state
  const [relayMode, setRelayMode] = useState<'live' | 'sandbox'>('sandbox');
  const [makers, setMakers] = useState<MakerDirectoryEntry[]>(() => getSandboxMakerDirectory());
  const [selectedMakerAddresses, setSelectedMakerAddresses] = useState<string[]>(() =>
    getSandboxMakerDirectory().map((m) => m.makerAddress.toLowerCase()),
  );
  const [wiretapEvents, setWiretapEvents] = useState<WiretapFeedEvent[]>([]);
  const wsRef = useRef<WebSocket | null>(null);

  // Chain 9800 & Vault state
  const [hasLiveDesk, setHasLiveDesk] = useState<boolean>(false);
  const [pqcStatus, setPqcStatus] = useState<PqcKeyStatusInfo | null>(null);
  const [roomId, setRoomId] = useState<bigint>(0n);
  const [roomInfo, setRoomInfo] = useState<OnchainRoomInfo | null>(null);
  const [demoBalances, setDemoBalances] = useState<VaultTokenBalances[]>(() =>
    buildDemoSeededVaultBalances(),
  );
  const [onchainBalances, setOnchainBalances] = useState<VaultTokenBalances[]>(() =>
    buildDemoSeededVaultBalances().map((b) => ({
      ...b,
      vaultBalance: 0n,
      walletBalance: 0n,
    })),
  );
  const [demoStats, setDemoStats] = useState<OnchainTakerStats>({
    settledFills: 0n,
    trancheAborts: 0n,
    settledNotional: 0n,
  });
  const [onchainStats, setOnchainStats] = useState<OnchainTakerStats>({
    settledFills: 0n,
    trancheAborts: 0n,
    settledNotional: 0n,
  });
  const [isSyncingChain, setIsSyncingChain] = useState<boolean>(false);

  // Active RFQ & Quotes state
  const [activeRfq, setActiveRfq] = useState<RfqPayload | null>(null);
  const [rawQuotes, setRawQuotes] = useState<DecryptedDeskQuote[]>([]);
  const [selectedQuoteId, setSelectedQuoteId] = useState<string | null>(null);
  const [isSealingRfq, setIsSealingRfq] = useState<boolean>(false);
  const [isSettling, setIsSettling] = useState<boolean>(false);
  const [isSlashing, setIsSlashing] = useState<boolean>(false);
  const [deskError, setDeskError] = useState<string | null>(null);

  const [lastSettledReceipt, setLastSettledReceipt] = useState<SettledTradeReceipt | null>(null);
  const [lastSlashReceipt, setLastSlashReceipt] = useState<SlashedBondReceipt | null>(null);
  const [consumedQuoteHashes, setConsumedQuoteHashes] = useState<Set<string>>(() => new Set());
  const [trancheEscrows, setTrancheEscrows] = useState<TrancheEscrowState[]>([]);
  const [releasingEscrowId, setReleasingEscrowId] = useState<Hex | null>(null);
  const [currentBlockNumber, setCurrentBlockNumber] = useState<bigint>(100n);
  const [protocolFeeBps, setProtocolFeeBps] = useState<number>(0);
  const [vanguardPulled, setVanguardPulled] = useState<boolean>(false);
  const [auditEnvelope, setAuditEnvelope] = useState<SealedEnvelope | null>(null);
  const [auditBundleHash, setAuditBundleHash] = useState<Hex | null>(null);
  const [onchainAnchoredHash, setOnchainAnchoredHash] = useState<Hex | null>(null);

  // Layer 2: Netted Epoch Batch Clearing state
  const [nettingQueue, setNettingQueue] = useState<NettedBatchQueueEntry[]>([]);
  const [isNettingDrawerOpen, setIsNettingDrawerOpen] = useState<boolean>(false);
  const [stagedNettedBatch, setStagedNettedBatch] = useState<StagedNettedBatchState | null>(null);
  const [makerCosign, setMakerCosign] = useState<MakerNettingCosignState | null>(null);
  const [takerDeskPqcKeyBound, setTakerDeskPqcKeyBound] = useState<boolean>(false);
  const [isBindingTakerPqcKey, setIsBindingTakerPqcKey] = useState<boolean>(false);
  const [isStagingNettingSample, setIsStagingNettingSample] = useState<boolean>(false);
  const [isRequestingNettingCosign, setIsRequestingNettingCosign] = useState<boolean>(false);
  const [isSettlingNetted, setIsSettlingNetted] = useState<boolean>(false);
  const [nettedError, setNettedError] = useState<string | null>(null);
  const [lastNettedReceipt, setLastNettedReceipt] = useState<NettedBatchReceipt | null>(null);

  const pendingSampleRfqsRef = useRef<
    Map<
      string,
      {
        rfq: RfqPayload;
        targetMakerLower?: string;
        collected: DecryptedDeskQuote[];
      }
    >
  >(new Map());
  const pendingCosignResolversRef = useRef<
    Map<
      string,
      {
        batch: NettedEpochBatch;
        expectedMakerPqcHash: Hex;
        resolve: (cosign: MakerNettingCosignState) => void;
        reject: (err: Error) => void;
      }
    >
  >(new Map());

  // Refs for fresh WebSocket handler closures
  const takerKemKeysRef = useRef(takerKemKeys);
  const makersRef = useRef(makers);
  const roomIdRef = useRef(roomId);
  const roomEpochRef = useRef<bigint>(0n);
  const activeRfqRef = useRef<RfqPayload | null>(activeRfq);
  const prevActiveAddressRef = useRef<Address | null>(activeAddress);

  const effectiveRoomEpoch =
    roomId === 0n ? 0n : roomInfo && roomInfo.active && roomInfo.epoch > 0n ? roomInfo.epoch : 1n;

  useEffect(() => {
    const prev = prevActiveAddressRef.current;
    if (prev?.toLowerCase() === activeAddress?.toLowerCase()) return;
    prevActiveAddressRef.current = activeAddress;

    setActiveRfq(null);
    setRawQuotes([]);
    setSelectedQuoteId(null);
    setNettingQueue([]);
    setStagedNettedBatch(null);
    setMakerCosign(null);
    setAuditEnvelope(null);
    setAuditBundleHash(null);
    setOnchainAnchoredHash(null);
    setLastSettledReceipt(null);
    setLastSlashReceipt(null);
    setLastNettedReceipt(null);
    setVanguardPulled(false);
    setDeskError(null);
    setNettedError(null);
    pendingSampleRfqsRef.current.clear();
    for (const pending of pendingCosignResolversRef.current.values()) {
      pending.reject(new Error('Active session changed while waiting for Maker co-signature'));
    }
    pendingCosignResolversRef.current.clear();
  }, [activeAddress]);

  useEffect(() => {
    takerKemKeysRef.current = takerKemKeys;
  }, [takerKemKeys]);
  useEffect(() => {
    makersRef.current = makers;
  }, [makers]);
  useEffect(() => {
    roomIdRef.current = roomId;
  }, [roomId]);
  useEffect(() => {
    roomEpochRef.current = effectiveRoomEpoch;
  }, [effectiveRoomEpoch]);
  useEffect(() => {
    activeRfqRef.current = activeRfq;
  }, [activeRfq]);

  const rankedQuotes = useMemo(() => sortQuotesByBestPrice(rawQuotes), [rawQuotes]);

  // Sync Chain 9800 precompile 0x0A02 + optional deployed desk balances
  const syncChainState = useCallback(async () => {
    setIsSyncingChain(true);
    try {
      const [deskLive, liveBlock] = await Promise.all([
        hasLiveDeskContract(publicClient, DEFAULT_DESK_ADDRESS),
        publicClient.getBlockNumber().catch(() => null),
      ]);
      setHasLiveDesk(deskLive);
      if (liveBlock !== null) {
        setCurrentBlockNumber((prev) => (liveBlock > prev ? liveBlock : prev));
      }

      if (activeAddress) {
        const pqc = await queryPqcKeyStatus(publicClient, activeAddress);
        setPqcStatus(pqc);

        if (deskLive) {
          const [bals, stats, rm, feeBps, boundHash] = await Promise.all([
            readVaultBalances(publicClient, DEFAULT_DESK_ADDRESS, activeAddress),
            readTakerStats(publicClient, DEFAULT_DESK_ADDRESS, activeAddress),
            readRoomInfo(publicClient, DEFAULT_DESK_ADDRESS, roomId, activeAddress),
            sessionMode === 'qorex'
              ? readProtocolFeeBps(publicClient, DEFAULT_DESK_ADDRESS).catch(() => 0)
              : Promise.resolve(0),
            readDeskPqcKeyHash(publicClient, DEFAULT_DESK_ADDRESS, activeAddress).catch(
              () => '0x0000000000000000000000000000000000000000000000000000000000000000' as Hex,
            ),
          ]);
          setOnchainBalances(bals);
          setOnchainStats(stats);
          setRoomInfo(rm);
          setProtocolFeeBps(Number.isFinite(feeBps) ? feeBps : 0);
          const sessionPqcHash = activeTakerPqcKeys?.pqcKeyHash.toLowerCase();
          const deskMatches = Boolean(
            sessionPqcHash && boundHash.toLowerCase() === sessionPqcHash,
          );
          const precompileMatches = Boolean(
            sessionPqcHash &&
              pqc.registered &&
              pqc.pubkeyHash?.toLowerCase() === sessionPqcHash,
          );
          setTakerDeskPqcKeyBound(deskMatches || precompileMatches);
        } else {
          setRoomInfo(null);
          setProtocolFeeBps(0);
          setTakerDeskPqcKeyBound(false);
        }
      } else {
        setPqcStatus(null);
        setRoomInfo(null);
        setProtocolFeeBps(0);
        setTakerDeskPqcKeyBound(false);
      }
    } catch (err) {
      setDeskError(
        `Chain 9800 sync warning: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setIsSyncingChain(false);
    }
  }, [publicClient, activeAddress, roomId, sessionMode, activeTakerPqcKeys?.pqcKeyHash]);

  useEffect(() => {
    void syncChainState();
  }, [syncChainState]);

  const refreshBlockAndActiveEscrows = useCallback(async () => {
    const liveBlock = await publicClient.getBlockNumber().catch(() => null);
    if (liveBlock !== null) {
      setCurrentBlockNumber((prev) => (liveBlock > prev ? liveBlock : prev));
    }

    if (!hasLiveDesk) return;
    const incompleteOnchain = trancheEscrows.filter(
      (e) => e.mode === 'onchain' && e.releasedCount < e.makerChunks.length,
    );
    if (incompleteOnchain.length === 0) return;

    const updates = await Promise.all(
      incompleteOnchain.map(async (escrow) => {
        try {
          const refreshed = await readTrancheEscrow(
            publicClient,
            DEFAULT_DESK_ADDRESS,
            escrow.escrowId,
          );
          return { escrowId: escrow.escrowId, refreshed };
        } catch {
          return null;
        }
      }),
    );

    setTrancheEscrows((prev) =>
      prev.map((item) => {
        const match = updates.find((u) => u && u.escrowId === item.escrowId);
        if (!match) return item;
        return {
          ...item,
          releasedCount: match.refreshed.releasedCount,
          lastReleaseBlock: match.refreshed.lastReleaseBlock,
        };
      }),
    );
  }, [publicClient, hasLiveDesk, trancheEscrows]);

  const hasActiveOnchainEscrow = useMemo(
    () =>
      trancheEscrows.some(
        (e) => e.mode === 'onchain' && e.releasedCount < e.makerChunks.length,
      ),
    [trancheEscrows],
  );

  useEffect(() => {
    if (!hasActiveOnchainEscrow) return;
    const timer = setInterval(() => {
      void refreshBlockAndActiveEscrows();
    }, 4000);
    return () => clearInterval(timer);
  }, [hasActiveOnchainEscrow, refreshBlockAndActiveEscrows]);

  // Connect to Blind Relay WS + HTTP with graceful Local PQC Sandbox fallback
  const connectToRelay = useCallback(async () => {
    try {
      const health = await fetchRelayHealth(DEFAULT_RELAY_HTTP_URL);
      if (!health.ok) throw new Error('Relay unhealthy');

      const [remoteMakers, remoteWiretap] = await Promise.all([
        fetchRelayMakers(DEFAULT_RELAY_HTTP_URL),
        fetchRelayWiretap(DEFAULT_RELAY_HTTP_URL),
      ]);

      if (remoteMakers.length > 0) {
        setMakers(remoteMakers);
        setSelectedMakerAddresses((prev) =>
          prev.length > 0 ? prev : remoteMakers.map((m) => m.makerAddress.toLowerCase()),
        );
      }
      setWiretapEvents(remoteWiretap);

      if (wsRef.current) {
        wsRef.current.close();
      }

      const ws = new WebSocket(DEFAULT_RELAY_WS_URL);
      wsRef.current = ws;

      ws.onopen = () => {
        setRelayMode('live');
        ws.send(JSON.stringify({ type: 'wiretap:subscribe', enabled: true }));
        if (activeAddress && takerKemKeyHash) {
          ws.send(
            JSON.stringify({
              type: 'taker:register',
              taker: activeAddress,
              kemKeyHash: takerKemKeyHash,
            }),
          );
        }
      };

      ws.onmessage = async (msgEvent) => {
        try {
          const parsed = JSON.parse(String(msgEvent.data)) as RelayWsMessage;
          if (parsed.type === 'maker:directory') {
            if (parsed.makers.length > 0) {
              setMakers(parsed.makers);
              setSelectedMakerAddresses((prev) => {
                const validSet = new Set(parsed.makers.map((m) => m.makerAddress.toLowerCase()));
                const kept = prev.filter((a) => validSet.has(a));
                return kept.length > 0 ? kept : Array.from(validSet);
              });
            }
            return;
          }

          if (parsed.type === 'wiretap:event') {
            setWiretapEvents((prev) => [...prev.slice(-79), parsed]);
            return;
          }

          if (parsed.type === 'relay:error') {
            setDeskError(`Relay error [${parsed.code}]: ${parsed.message}`);
            return;
          }

          if (parsed.type === 'quote:deliver') {
            const kemKeys = takerKemKeysRef.current;
            if (!kemKeys) return;
            const quoteEnv = deserializeQuoteEnvelope(parsed.envelope);
            const rfqKey = quoteEnv.rfqId.toLowerCase();
            const sampleSlot = pendingSampleRfqsRef.current.get(rfqKey);
            const targetRfq = sampleSlot?.rfq ?? activeRfqRef.current;
            const expectedEpoch =
              quoteEnv.roomId === 0n ? undefined : roomEpochRef.current;
            const verified = await unsealAndVerifyQuote(
              quoteEnv,
              kemKeys,
              CHAIN_CONFIG.evmChainId,
              DEFAULT_DESK_ADDRESS,
              expectedEpoch,
            );
            const validation = validateDeliveredQuote(
              verified,
              targetRfq,
              makersRef.current,
            );
            if (!validation.valid) {
              setDeskError(`Rejected invalid quote: ${validation.reason}`);
              return;
            }
            const entry: DecryptedDeskQuote = {
              id: `${verified.quote.maker.toLowerCase()}-${verified.quote.nonce.toString()}`,
              deskName: validation.makerEntry.deskName,
              verified,
              envelope: quoteEnv,
              receivedAtMs: Date.now(),
            };
            if (sampleSlot) {
              sampleSlot.collected.push(entry);
              return;
            }
            setRawQuotes((prev) => {
              if (prev.some((p) => p.verified.quoteHash === entry.verified.quoteHash)) {
                return prev;
              }
              return [...prev, entry];
            });
            return;
          }

          if (parsed.type === 'netting:cosign') {
            const kemKeys = takerKemKeysRef.current;
            if (!kemKeys) return;
            const cosignEnv = deserializeEnvelope(parsed.envelope);
            if (cosignEnv.kind !== 'netting-cosign') return;
            const expectedEpoch =
              cosignEnv.roomId === 0n ? undefined : roomEpochRef.current;
            const unsealed = await unsealNettingEnvelope(cosignEnv, kemKeys, expectedEpoch);
            if (unsealed.kind !== 'netting-cosign') return;

            const batchKey = unsealed.batchId.toLowerCase();
            const pending = pendingCosignResolversRef.current.get(batchKey);
            if (!pending) return;

            try {
              const expectedHash = hashNettedBatch(
                CHAIN_CONFIG.evmChainId,
                DEFAULT_DESK_ADDRESS,
                pending.batch,
              );
              if (unsealed.batchHash.toLowerCase() !== expectedHash.toLowerCase()) {
                throw new Error('Maker co-signature batchHash mismatch');
              }
              if (
                getAddress(unsealed.partyB).toLowerCase() !==
                getAddress(pending.batch.partyB).toLowerCase()
              ) {
                throw new Error('Maker co-signature partyB mismatch');
              }
              if (
                computePqcKeyHash(unsealed.makerPublicKeyHex).toLowerCase() !==
                pending.expectedMakerPqcHash.toLowerCase()
              ) {
                throw new Error('Maker co-signature ML-DSA-87 key hash mismatch');
              }
              const sigOk = verifyNettedBatchSignature(
                pending.batch,
                CHAIN_CONFIG.evmChainId,
                DEFAULT_DESK_ADDRESS,
                unsealed.makerSignatureHex,
                unsealed.makerPublicKeyHex,
              );
              if (!sigOk) {
                throw new Error('Maker ML-DSA-87 co-signature failed verification');
              }
              pendingCosignResolversRef.current.delete(batchKey);
              pending.resolve({
                signatureHex: unsealed.makerSignatureHex,
                publicKeyHex: unsealed.makerPublicKeyHex,
                pqcKeyHash: computePqcKeyHash(unsealed.makerPublicKeyHex),
                batchHash: unsealed.batchHash,
                verified: true,
              });
            } catch (err) {
              pendingCosignResolversRef.current.delete(batchKey);
              pending.reject(err instanceof Error ? err : new Error(String(err)));
            }
          }
        } catch (err) {
          setDeskError(err instanceof Error ? err.message : String(err));
        }
      };

      ws.onerror = () => {
        setRelayMode('sandbox');
        setMakers(getSandboxMakerDirectory());
      };

      ws.onclose = () => {
        if (wsRef.current === ws) {
          setRelayMode('sandbox');
        }
      };
    } catch {
      setRelayMode('sandbox');
      const sandboxMakers = getSandboxMakerDirectory();
      setMakers(sandboxMakers);
      setSelectedMakerAddresses((prev) =>
        prev.length > 0 ? prev : sandboxMakers.map((m) => m.makerAddress.toLowerCase()),
      );
    }
  }, [activeAddress, takerKemKeyHash]);

  useEffect(() => {
    void connectToRelay();
    return () => {
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [connectToRelay]);

  // Re-register taker key hash whenever session updates on an open live WS
  useEffect(() => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN && activeAddress && takerKemKeyHash) {
      ws.send(
        JSON.stringify({
          type: 'taker:register',
          taker: activeAddress,
          kemKeyHash: takerKemKeyHash,
        }),
      );
    }
  }, [activeAddress, takerKemKeyHash]);

  // Auto-select top quote when rankedQuotes updates
  useEffect(() => {
    if (rankedQuotes.length > 0 && !rankedQuotes.some((q) => q.id === selectedQuoteId)) {
      setSelectedQuoteId(rankedQuotes[0].id);
    }
  }, [rankedQuotes, selectedQuoteId]);

  const handleToggleMaker = (makerAddressLower: string) => {
    setSelectedMakerAddresses((prev) =>
      prev.includes(makerAddressLower)
        ? prev.filter((a) => a !== makerAddressLower)
        : [...prev, makerAddressLower],
    );
  };

  // Vault Deposit / Withdraw Handlers
  const handleDeposit = async (symbol: TokenSymbol, amountRaw: bigint): Promise<Hex | null> => {
    if (!activeAddress) throw new Error('Connect QoreX or start Demo Session first');
    const tokenCfg = getTokenBySymbol(symbol);

    if (sessionMode === 'qorex' && hasLiveDesk) {
      if (!walletClient) {
        throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
      }
      const txHash = tokenCfg.isNative
        ? await depositNativeToVault(walletClient, publicClient, DEFAULT_DESK_ADDRESS, amountRaw)
        : await depositErc20ToVault(
            walletClient,
            publicClient,
            DEFAULT_DESK_ADDRESS,
            tokenCfg.address,
            amountRaw,
          );
      await syncChainState();
      return txHash;
    }

    const current = demoBalances.find((row) => row.symbol === symbol);
    if (!current || current.walletBalance < amountRaw) {
      throw new Error(`Insufficient demo wallet ${symbol} balance`);
    }

    setDemoBalances((prev) =>
      prev.map((row) =>
        row.symbol === symbol
          ? {
              ...row,
              vaultBalance: row.vaultBalance + amountRaw,
              walletBalance: row.walletBalance - amountRaw,
            }
          : row,
      ),
    );
    return null;
  };

  const handleWithdrawTo = async (
    symbol: TokenSymbol,
    amountRaw: bigint,
    recipient: Address,
  ): Promise<Hex | null> => {
    if (!activeAddress) throw new Error('Connect QoreX or start Demo Session first');
    const tokenCfg = getTokenBySymbol(symbol);

    if (sessionMode === 'qorex' && hasLiveDesk) {
      if (!walletClient) {
        throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
      }
      const txHash = await withdrawToStealth(
        walletClient,
        publicClient,
        DEFAULT_DESK_ADDRESS,
        tokenCfg.address,
        amountRaw,
        recipient,
      );
      await syncChainState();
      return txHash;
    }

    const current = demoBalances.find((row) => row.symbol === symbol);
    if (!current || current.vaultBalance < amountRaw) {
      throw new Error(`Insufficient DarkVault ${symbol} balance`);
    }

    setDemoBalances((prev) =>
      prev.map((row) =>
        row.symbol === symbol
          ? {
              ...row,
              vaultBalance: row.vaultBalance - amountRaw,
            }
          : row,
      ),
    );
    return null;
  };

  // Seal & Broadcast Multi-Recipient ML-KEM-1024 RFQ
  const handleBroadcastRfq = async ({
    takerTokenSymbol,
    makerTokenSymbol,
    takerAmountRaw,
  }: {
    takerTokenSymbol: TokenSymbol;
    makerTokenSymbol: TokenSymbol;
    takerAmountRaw: bigint;
  }) => {
    if (!activeAddress || !takerKemRecipient || !takerKemKeys) return;
    setDeskError(null);
    setIsSealingRfq(true);
    setRawQuotes([]);
    setSelectedQuoteId(null);

    try {
      const takerToken = getTokenBySymbol(takerTokenSymbol);
      const makerToken = getTokenBySymbol(makerTokenSymbol);
      const nowSec = Math.floor(Date.now() / 1000);

      const rfq: RfqPayload = {
        rfqId: buildRandomRfqId(),
        roomId,
        roomEpoch: effectiveRoomEpoch,
        taker: activeAddress,
        takerToken: takerToken.address,
        takerAmount: takerAmountRaw,
        makerToken: makerToken.address,
        deadline: BigInt(nowSec + PROTOCOL_CONSTANTS.maxQuoteTtlSeconds),
        takerKemRecipient,
        createdAt: nowSec,
      };
      setActiveRfq(rfq);

      const selectedMakers = makers.filter((m) =>
        selectedMakerAddresses.includes(m.makerAddress.toLowerCase()),
      );
      const makerRecipients: KemRecipient[] = selectedMakers.map((m) => ({
        mlkemPublicKey: hexToBytes(m.kemRecipient.mlkemPublicKeyHex),
        x25519PublicKey: m.kemRecipient.x25519PublicKeyHex
          ? hexToBytes(m.kemRecipient.x25519PublicKeyHex)
          : undefined,
      }));

      if (makerRecipients.length === 0) {
        throw new Error('Select at least one Maker desk to receive the sealed RFQ.');
      }

      const rfqEnvelope = await sealRfqEnvelope(
        rfq,
        makerRecipients,
        roomId !== 0n ? auditorIdentity.kemRecipient : undefined,
      );

      if (relayMode === 'live' && wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: 'rfq:broadcast',
            envelope: serializeEnvelope(rfqEnvelope),
          }),
        );
        // Brief window for autonomous bots to respond
        await new Promise((r) => setTimeout(r, 350));
      } else {
        const rfqWireEvent: WiretapFeedEvent = {
          type: 'wiretap:event',
          channel: 'rfq',
          envelope: serializeEnvelope(rfqEnvelope),
          observedAt: Date.now(),
        };

        const { envelopes, deskNamesByMaker } = await generateSandboxQuotesForRfq(rfqEnvelope, {
          chainId: CHAIN_CONFIG.evmChainId,
          deskAddress: DEFAULT_DESK_ADDRESS,
          auditorKemRecipient: auditorIdentity.kemRecipient,
          vanguardRoguePulled: vanguardPulled,
        });

        const decryptedList: DecryptedDeskQuote[] = [];
        const quoteWireEvents: WiretapFeedEvent[] = [];

        for (const env of envelopes) {
          quoteWireEvents.push({
            type: 'wiretap:event',
            channel: 'quote',
            envelope: serializeEnvelope(env),
            observedAt: Date.now(),
          });
          const verified = await unsealAndVerifyQuote(
            env,
            takerKemKeys,
            CHAIN_CONFIG.evmChainId,
            DEFAULT_DESK_ADDRESS,
            roomId === 0n ? undefined : effectiveRoomEpoch,
          );
          decryptedList.push({
            id: `${verified.quote.maker.toLowerCase()}-${verified.quote.nonce.toString()}`,
            deskName: deskNamesByMaker[verified.quote.maker.toLowerCase()] ?? 'Maker Desk',
            verified,
            envelope: env,
            receivedAtMs: Date.now(),
          });
        }

        setWiretapEvents((prev) => [...prev.slice(-70), rfqWireEvent, ...quoteWireEvents]);
        setRawQuotes(decryptedList);
      }
    } catch (err) {
      setDeskError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSealingRfq(false);
    }
  };

  const sealWinnerAuditBundle = async (
    rfq: RfqPayload,
    winner: DecryptedDeskQuote,
    mode: 'instant' | 'tranche',
  ) => {
    const bundlePayload: AuditBundlePayload = {
      version: 1,
      rfq,
      winningQuoteHash: winner.verified.quoteHash,
      allQuotes: rankedQuotes.map((entry) => ({
        quote: entry.verified.quote,
        quoteHash: entry.verified.quoteHash,
        makerSignatureHex: entry.verified.makerSignatureHex,
        makerPublicKeyHex: entry.verified.makerPublicKeyHex,
        selected: entry.verified.quoteHash === winner.verified.quoteHash,
      })),
      settlementMode: mode,
      createdAt: Math.floor(Date.now() / 1000),
    };
    return buildAndSealAuditBundle(bundlePayload, auditorIdentity.kemRecipient);
  };

  const finalizeSettlementAudit = async (params: {
    tradeId: Hex;
    winner: DecryptedDeskQuote;
    sealedAudit: SealedEnvelope;
    bundleHash: Hex;
    anchoredHash: Hex;
    txHash?: Hex;
    settleMode: 'onchain' | 'sandbox';
    settlementMode: 'instant' | 'tranche' | 'netted';
    extraConsumedHashes?: Hex[];
  }) => {
    setConsumedQuoteHashes((prev) => {
      const next = new Set(prev);
      next.add(params.winner.verified.quoteHash.toLowerCase());
      for (const h of params.extraConsumedHashes ?? []) {
        next.add(h.toLowerCase());
      }
      return next;
    });

    if (relayMode === 'live') {
      try {
        await postRelayAuditBundle(DEFAULT_RELAY_HTTP_URL, params.tradeId, params.sealedAudit);
      } catch {
        // Retain sealed bundle locally even if relay storage rejects/times out
      }
    } else {
      setWiretapEvents((prev) => [
        ...prev.slice(-79),
        {
          type: 'wiretap:event',
          channel: 'audit',
          envelope: serializeEnvelope(params.sealedAudit),
          observedAt: Date.now(),
        },
      ]);
    }

    setAuditEnvelope(params.sealedAudit);
    setAuditBundleHash(params.bundleHash);
    setOnchainAnchoredHash(params.anchoredHash);
    setLastSettledReceipt({
      tradeId: params.tradeId,
      quoteHash: params.winner.verified.quoteHash,
      auditBundleHash: params.bundleHash,
      txHash: params.txHash,
      mode: params.settleMode,
      settlementMode: params.settlementMode,
      winningQuote: params.winner,
      settledAtMs: Date.now(),
    });
  };

  // Atomic DvP Settlement + Audit Bundle Sealing
  const handleExecuteAtomicDvp = async (winner: DecryptedDeskQuote) => {
    if (!activeRfq) return;
    setDeskError(null);
    setIsSettling(true);

    try {
      assertQuoteNotConsumed(winner.verified.quoteHash, consumedQuoteHashes);
      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      if (winner.verified.quote.deadline <= nowSec) {
        throw new Error('Quote deadline has already expired');
      }

      const isLiveExecution = sessionMode === 'qorex' && hasLiveDesk;
      if (isLiveExecution && !walletClient) {
        throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
      }
      if (!isLiveExecution) {
        validateDemoSettlement(
          winner.verified.quote,
          winner.verified.quoteHash,
          demoBalances,
          consumedQuoteHashes,
        );
      }

      const { envelope: sealedAudit, bundleHash } = await sealWinnerAuditBundle(
        activeRfq,
        winner,
        'instant',
      );

      let txHash: Hex | undefined;
      let tradeId: Hex;
      let anchoredHash: Hex = bundleHash;
      let settleMode: 'onchain' | 'sandbox' = 'sandbox';

      if (isLiveExecution) {
        if (!walletClient) throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
        const res = await executeFillQuote(
          walletClient,
          publicClient,
          DEFAULT_DESK_ADDRESS,
          winner.verified,
          bundleHash,
        );
        txHash = res.txHash;
        tradeId = res.tradeId;
        settleMode = 'onchain';
        try {
          anchoredHash = await getAnchoredAuditHash(publicClient, DEFAULT_DESK_ADDRESS, tradeId);
        } catch {
          anchoredHash = bundleHash;
        }
        await syncChainState();
      } else {
        const blockNum = await publicClient.getBlockNumber().catch(() => 1n);
        tradeId = computeTradeId(winner.verified.quoteHash, bundleHash, blockNum);
        const q = winner.verified.quote;
        const payCfg = getTokenByAddress(q.takerToken);
        const recvCfg = getTokenByAddress(q.makerToken);

        setDemoBalances((prev) =>
          prev.map((row) => {
            if (payCfg && row.symbol === payCfg.symbol) {
              return { ...row, vaultBalance: row.vaultBalance - q.takerAmount };
            }
            if (recvCfg && row.symbol === recvCfg.symbol) {
              return { ...row, vaultBalance: row.vaultBalance + q.makerAmount };
            }
            return row;
          }),
        );
        setDemoStats((prev) => ({
          settledFills: prev.settledFills + 1n,
          trancheAborts: prev.trancheAborts,
          settledNotional: prev.settledNotional + q.takerAmount,
        }));
      }

      await finalizeSettlementAudit({
        tradeId,
        winner,
        sealedAudit,
        bundleHash,
        anchoredHash,
        txHash,
        settleMode,
        settlementMode: 'instant',
      });
    } catch (err) {
      setDeskError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSettling(false);
    }
  };

  // Layer 2: Split-Tranche Stealth Escrow Opening
  const handleOpenTrancheEscrow = async (
    winner: DecryptedDeskQuote,
    config: {
      chunkBps: number[];
      minBlockInterval: bigint;
      takerStealthRecipient: Address;
    },
  ) => {
    if (!activeRfq) return;
    setDeskError(null);
    setIsSettling(true);

    try {
      assertQuoteNotConsumed(winner.verified.quoteHash, consumedQuoteHashes);
      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      if (winner.verified.quote.deadline <= nowSec) {
        throw new Error('Quote deadline has already expired');
      }
      const bpsCheck = validateChunkBps(config.chunkBps);
      if (!bpsCheck.valid) throw new Error(bpsCheck.reason);
      const intervalCheck = validateMinBlockInterval(config.minBlockInterval);
      if (!intervalCheck.valid) throw new Error(intervalCheck.reason);

      const takerStealth = getAddress(config.takerStealthRecipient);
      if (takerStealth === '0x0000000000000000000000000000000000000000') {
        throw new Error('Taker stealth recipient must be non-zero');
      }
      const makerStealth = getAddress(winner.verified.quote.maker);

      const isLiveExecution = sessionMode === 'qorex' && hasLiveDesk;
      if (isLiveExecution && !walletClient) {
        throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
      }
      if (!isLiveExecution) {
        validateDemoSettlement(
          winner.verified.quote,
          winner.verified.quoteHash,
          demoBalances,
          consumedQuoteHashes,
        );
      }

      const { envelope: sealedAudit, bundleHash } = await sealWinnerAuditBundle(
        activeRfq,
        winner,
        'tranche',
      );

      const q = winner.verified.quote;
      let txHash: Hex | undefined;
      let escrowId: Hex;
      let anchoredHash: Hex = bundleHash;
      let settleMode: 'onchain' | 'sandbox' = 'sandbox';
      let escrowState: TrancheEscrowState;

      if (isLiveExecution) {
        if (!walletClient) throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
        const res = await executeOpenTrancheEscrow(
          walletClient,
          publicClient,
          DEFAULT_DESK_ADDRESS,
          winner.verified,
          bundleHash,
          {
            chunkBps: config.chunkBps,
            minBlockInterval: config.minBlockInterval,
            takerStealthRecipient: takerStealth,
            makerStealthRecipient: makerStealth,
          },
        );
        txHash = res.txHash;
        escrowId = res.escrowId;
        settleMode = 'onchain';
        setCurrentBlockNumber((prev) => (res.blockNumber > prev ? res.blockNumber : prev));

        const onchain = await readTrancheEscrow(publicClient, DEFAULT_DESK_ADDRESS, escrowId);
        const netMakerAmount = onchain.makerChunks.reduce((acc, v) => acc + v, 0n);
        const protocolFee = q.makerAmount - netMakerAmount;

        try {
          anchoredHash = await getAnchoredAuditHash(publicClient, DEFAULT_DESK_ADDRESS, escrowId);
        } catch {
          anchoredHash = bundleHash;
        }

        escrowState = {
          ...onchain,
          escrowId,
          rfqId: q.rfqId,
          roomId: q.roomId,
          quoteHash: winner.verified.quoteHash,
          auditBundleHash: bundleHash,
          chunkBps: [...config.chunkBps],
          protocolFee,
          netMakerAmount,
          takerAmount: q.takerAmount,
          mode: 'onchain',
          openTxHash: txHash,
          releaseTxHashes: [],
          deskName: winner.deskName,
          openedAtMs: Date.now(),
        };
        await syncChainState();
      } else {
        const liveBlock = await publicClient.getBlockNumber().catch(() => null);
        const openBlock =
          liveBlock !== null && liveBlock > currentBlockNumber ? liveBlock : currentBlockNumber;
        setCurrentBlockNumber(openBlock);

        escrowId = computeTradeId(winner.verified.quoteHash, bundleHash, openBlock);
        const schedule = computeTrancheSchedule(q.makerAmount, q.takerAmount, config.chunkBps, 0);

        const payCfg = getTokenByAddress(q.takerToken);
        setDemoBalances((prev) =>
          prev.map((row) =>
            payCfg && row.symbol === payCfg.symbol
              ? { ...row, vaultBalance: row.vaultBalance - q.takerAmount }
              : row,
          ),
        );
        setDemoStats((prev) => ({
          settledFills: prev.settledFills + 1n,
          trancheAborts: prev.trancheAborts,
          settledNotional: prev.settledNotional + q.takerAmount,
        }));

        escrowState = {
          escrowId,
          rfqId: q.rfqId,
          roomId: q.roomId,
          quoteHash: winner.verified.quoteHash,
          auditBundleHash: bundleHash,
          maker: getAddress(q.maker),
          taker: getAddress(q.taker),
          makerToken: getAddress(q.makerToken),
          takerToken: getAddress(q.takerToken),
          takerStealthRecipient: takerStealth,
          makerStealthRecipient: makerStealth,
          makerChunks: schedule.makerChunks,
          takerChunks: schedule.takerChunks,
          chunkBps: [...config.chunkBps],
          minBlockInterval: config.minBlockInterval,
          lastReleaseBlock: openBlock,
          releasedCount: 0,
          protocolFee: schedule.protocolFee,
          netMakerAmount: schedule.netMakerAmount,
          takerAmount: q.takerAmount,
          mode: 'sandbox',
          releaseTxHashes: [],
          deskName: winner.deskName,
          openedAtMs: Date.now(),
        };
      }

      setTrancheEscrows((prev) => [escrowState, ...prev]);

      await finalizeSettlementAudit({
        tradeId: escrowId,
        winner,
        sealedAudit,
        bundleHash,
        anchoredHash,
        txHash,
        settleMode,
        settlementMode: 'tranche',
      });
    } catch (err) {
      setDeskError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSettling(false);
    }
  };

  // Layer 2: Permissionless Tranche Release Crank
  const handleReleaseTranche = async (escrowId: Hex) => {
    const target = trancheEscrows.find((e) => e.escrowId === escrowId);
    if (!target || target.releasedCount >= target.makerChunks.length) return;

    setDeskError(null);
    setReleasingEscrowId(escrowId);
    try {
      if (target.mode === 'onchain') {
        if (!walletClient) {
          throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
        }
        const res = await executeReleaseTranche(
          walletClient,
          publicClient,
          DEFAULT_DESK_ADDRESS,
          escrowId,
        );
        const refreshed = await readTrancheEscrow(publicClient, DEFAULT_DESK_ADDRESS, escrowId);
        setCurrentBlockNumber((prev) => (res.blockNumber > prev ? res.blockNumber : prev));
        setTrancheEscrows((prev) =>
          prev.map((item) =>
            item.escrowId === escrowId
              ? {
                  ...item,
                  releasedCount: refreshed.releasedCount,
                  lastReleaseBlock: refreshed.lastReleaseBlock,
                  releaseTxHashes: [...item.releaseTxHashes, res.txHash],
                }
              : item,
          ),
        );
        await syncChainState();
      } else {
        const nextUnlockBlock = target.lastReleaseBlock + target.minBlockInterval;
        if (currentBlockNumber < nextUnlockBlock) {
          throw new Error(
            `IntervalNotElapsed: wait until block #${nextUnlockBlock.toString()} (currently #${currentBlockNumber.toString()})`,
          );
        }
        const idx = target.releasedCount;
        const makerOut = target.makerChunks[idx];
        const recvCfg = getTokenByAddress(target.makerToken);

        if (
          recvCfg &&
          activeAddress &&
          target.takerStealthRecipient.toLowerCase() === activeAddress.toLowerCase()
        ) {
          setDemoBalances((prev) =>
            prev.map((row) =>
              row.symbol === recvCfg.symbol
                ? { ...row, walletBalance: row.walletBalance + makerOut }
                : row,
            ),
          );
        }

        setTrancheEscrows((prev) =>
          prev.map((item) =>
            item.escrowId === escrowId
              ? {
                  ...item,
                  releasedCount: idx + 1,
                  lastReleaseBlock: currentBlockNumber,
                }
              : item,
          ),
        );
      }
    } catch (err) {
      setDeskError(err instanceof Error ? err.message : String(err));
    } finally {
      setReleasingEscrowId(null);
    }
  };

  const handleAdvanceDemoBlocks = (blocks: bigint) => {
    if (blocks <= 0n) return;
    setCurrentBlockNumber((prev) => prev + blocks);
  };

  // Rogue Maker Pull + Deterministic 50/50 Bond Slash Demo
  const handleSimulateRogueAndSlash = async ({
    takerTokenSymbol,
    makerTokenSymbol,
    takerAmountRaw,
  }: {
    takerTokenSymbol: TokenSymbol;
    makerTokenSymbol: TokenSymbol;
    takerAmountRaw: bigint;
  }) => {
    if (!activeAddress || !takerKemRecipient || !takerKemKeys) return;
    setDeskError(null);
    setIsSlashing(true);

    try {
      if (vanguardPulled) {
        throw new Error(
          'Vanguard Desk liquidity already pulled/slashed — click Restock Vanguard Desk to reset.',
        );
      }
      if (sessionMode === 'qorex' && hasLiveDesk && !walletClient) {
        throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
      }

      const vanguardId = deriveDeterministicIdentity(SANDBOX_MAKER_SEEDS.vanguard);
      const vanguardEntry = makers.find((m) =>
        m.deskName.toLowerCase().includes('vanguard'),
      );
      const vanguardAddr = (vanguardEntry?.makerAddress ?? vanguardId.address).toLowerCase();
      const nowSecBig = BigInt(Math.floor(Date.now() / 1000));

      let vanguardQuote = rawQuotes.find(
        (q) =>
          q.verified.quote.maker.toLowerCase() === vanguardAddr &&
          !consumedQuoteHashes.has(q.verified.quoteHash.toLowerCase()) &&
          q.verified.quote.deadline > nowSecBig,
      );

      // Ensure we hold a real unexpired ML-DSA-87 signed Vanguard quote before pulling
      if (!vanguardQuote) {
        const takerToken = getTokenBySymbol(takerTokenSymbol);
        const makerToken = getTokenBySymbol(makerTokenSymbol);
        const nowSec = Math.floor(Date.now() / 1000);
        const rfq: RfqPayload = {
          rfqId: buildRandomRfqId(),
          roomId,
          roomEpoch: effectiveRoomEpoch,
          taker: activeAddress,
          takerToken: takerToken.address,
          takerAmount: takerAmountRaw,
          makerToken: makerToken.address,
          deadline: BigInt(nowSec + PROTOCOL_CONSTANTS.maxQuoteTtlSeconds),
          takerKemRecipient,
          createdAt: nowSec,
        };
        setActiveRfq(rfq);

        if (relayMode === 'live') {
          if (!vanguardEntry) {
            throw new Error(
              'Vanguard RWA Desk is not registered on the live relay — wait for maker directory sync or switch to sandbox mode.',
            );
          }
          if (wsRef.current?.readyState !== WebSocket.OPEN) {
            throw new Error(
              'Live relay WebSocket is disconnected — reconnect relay to request a live Vanguard quote.',
            );
          }
          const liveKem: KemRecipient = {
            mlkemPublicKey: hexToBytes(vanguardEntry.kemRecipient.mlkemPublicKeyHex),
            x25519PublicKey: vanguardEntry.kemRecipient.x25519PublicKeyHex
              ? hexToBytes(vanguardEntry.kemRecipient.x25519PublicKeyHex)
              : undefined,
          };
          const rfqEnv = await sealRfqEnvelope(
            rfq,
            [liveKem],
            roomId !== 0n ? auditorIdentity.kemRecipient : undefined,
          );
          const rfqKey = rfq.rfqId.toLowerCase();
          pendingSampleRfqsRef.current.set(rfqKey, {
            rfq,
            targetMakerLower: vanguardAddr,
            collected: [],
          });
          try {
            wsRef.current.send(
              JSON.stringify({
                type: 'rfq:broadcast',
                envelope: serializeEnvelope(rfqEnv),
              }),
            );
            const waitUntil = Date.now() + 3000;
            while (Date.now() < waitUntil) {
              const slot = pendingSampleRfqsRef.current.get(rfqKey);
              const found = slot?.collected.find(
                (c) => c.verified.quote.maker.toLowerCase() === vanguardAddr,
              );
              if (found) {
                vanguardQuote = found;
                break;
              }
              await new Promise((r) => setTimeout(r, 60));
            }
          } finally {
            pendingSampleRfqsRef.current.delete(rfqKey);
          }
          if (!vanguardQuote) {
            throw new Error(
              'Timed out awaiting a live Vanguard RWA Desk quote over WS relay — ensure Vanguard is online and funded.',
            );
          }
          setRawQuotes((prev) =>
            prev.some((p) => p.verified.quoteHash === vanguardQuote!.verified.quoteHash)
              ? prev
              : [...prev, vanguardQuote!],
          );
        } else {
          const rfqEnv = await sealRfqEnvelope(
            rfq,
            [vanguardId.kemRecipient],
            roomId !== 0n ? auditorIdentity.kemRecipient : undefined,
          );
          const { envelopes } = await generateSandboxQuotesForRfq(rfqEnv, {
            chainId: CHAIN_CONFIG.evmChainId,
            deskAddress: DEFAULT_DESK_ADDRESS,
            auditorKemRecipient: auditorIdentity.kemRecipient,
            vanguardRoguePulled: false,
          });
          if (envelopes.length === 0) {
            throw new Error('Could not obtain Vanguard RWA Desk quote for slash simulation');
          }
          const verified = await unsealAndVerifyQuote(
            envelopes[0],
            takerKemKeys,
            CHAIN_CONFIG.evmChainId,
            DEFAULT_DESK_ADDRESS,
            roomId === 0n ? undefined : effectiveRoomEpoch,
          );
          vanguardQuote = {
            id: `${verified.quote.maker.toLowerCase()}-${verified.quote.nonce.toString()}`,
            deskName: 'Vanguard RWA Desk',
            verified,
            envelope: envelopes[0],
            receivedAtMs: Date.now(),
          };
          setRawQuotes((prev) => [...prev, vanguardQuote!]);
        }
      }

      assertQuoteNotConsumed(vanguardQuote.verified.quoteHash, consumedQuoteHashes);

      // 1. Pull Vanguard's liquidity before quote expiry
      if (relayMode === 'live') {
        await triggerDemoRogueWithdraw(DEFAULT_RELAY_HTTP_URL, {
          token: vanguardQuote.verified.quote.makerToken,
          action: 'withdraw',
        });
      }
      setVanguardPulled(true);

      // 2. Execute slashMakerDefault (on-chain if deployed + QoreX, else deterministic simulation)
      if (sessionMode === 'qorex' && hasLiveDesk) {
        if (!walletClient) {
          throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
        }
        const slashRes = await executeSlashMakerDefault(
          walletClient,
          publicClient,
          DEFAULT_DESK_ADDRESS,
          vanguardQuote.verified,
        );
        setLastSlashReceipt(slashRes);
        await syncChainState();
      } else {
        const q = vanguardQuote.verified.quote;
        const slashedAmount = (q.makerAmount * BigInt(PROTOCOL_CONSTANTS.slashBps)) / 10_000n;
        const finalSlash = slashedAmount > 0n ? slashedAmount : 1n;
        const takerCompensation = finalSlash / 2n || 1n;
        const treasuryShare = finalSlash - takerCompensation;

        const tokCfg = getTokenByAddress(q.makerToken);
        if (tokCfg) {
          setDemoBalances((prev) =>
            prev.map((row) =>
              row.symbol === tokCfg.symbol
                ? { ...row, vaultBalance: row.vaultBalance + takerCompensation }
                : row,
            ),
          );
        }

        setLastSlashReceipt({
          quoteHash: vanguardQuote.verified.quoteHash,
          maker: q.maker,
          bondToken: q.makerToken,
          slashedAmount: finalSlash,
          takerCompensation,
          treasuryShare,
          mode: 'sandbox',
        });
      }

      setConsumedQuoteHashes((prev) => {
        const next = new Set(prev);
        next.add(vanguardQuote!.verified.quoteHash.toLowerCase());
        return next;
      });
    } catch (err) {
      setDeskError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSlashing(false);
    }
  };

  const handleRestockVanguard = async (makerTokenSymbol: TokenSymbol) => {
    setDeskError(null);
    try {
      if (relayMode === 'live') {
        await triggerDemoRogueWithdraw(DEFAULT_RELAY_HTTP_URL, {
          token: makerTokenSymbol,
          action: 'restock',
        });
      }
      const vanguardId = deriveDeterministicIdentity(SANDBOX_MAKER_SEEDS.vanguard);
      const vanguardEntry = makers.find((m) =>
        m.deskName.toLowerCase().includes('vanguard'),
      );
      const vanguardAddr = (vanguardEntry?.makerAddress ?? vanguardId.address).toLowerCase();
      const pruned = pruneConsumedMakerQuotes(
        rawQuotes,
        vanguardAddr,
        consumedQuoteHashes,
        selectedQuoteId,
      );
      setRawQuotes(pruned.quotes);
      setSelectedQuoteId(pruned.selectedQuoteId);
      setVanguardPulled(false);
      setLastSlashReceipt(null);
    } catch (err) {
      setDeskError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFetchRemoteAudit = async (tradeId: Hex) => {
    try {
      if (relayMode === 'live') {
        const serialized = await fetchRelayAuditBundle(DEFAULT_RELAY_HTTP_URL, tradeId);
        const envelope: SealedEnvelope = {
          version: serialized.version,
          kind: serialized.kind,
          chainId: serialized.chainId,
          purpose: serialized.purpose,
          roomId: BigInt(serialized.roomId),
          roomEpoch: BigInt(serialized.roomEpoch),
          envelopeId: serialized.envelopeId,
          recipientKeyHashes: serialized.recipientKeyHashes,
          ciphertextHex: serialized.ciphertextHex,
          createdAt: serialized.createdAt,
        };
        let anchoredHash = auditBundleHash ?? ('0x' as Hex);
        if (hasLiveDesk) {
          const onchain = await getAnchoredAuditHash(publicClient, DEFAULT_DESK_ADDRESS, tradeId);
          if (onchain !== '0x0000000000000000000000000000000000000000000000000000000000000000') {
            anchoredHash = onchain;
          }
        }
        return { envelope, anchoredHash };
      }
    } catch {
      // Fallback to local bundle state
    }
    if (auditEnvelope && (onchainAnchoredHash ?? auditBundleHash)) {
      return {
        envelope: auditEnvelope,
        anchoredHash: (onchainAnchoredHash ?? auditBundleHash)!,
      };
    }
    return null;
  };

  // Layer 2: Bilateral Netted Epoch Batch Clearing Handlers
  const targetNettingMakerAddress =
    nettingQueue[0]?.quoteEntry.verified.quote.maker ?? null;
  const targetNettingDeskName =
    nettingQueue[0]?.quoteEntry.deskName ?? null;

  const nettingCalculation = useMemo(() => {
    if (!activeAddress || nettingQueue.length < 2 || !targetNettingMakerAddress) {
      return null;
    }
    try {
      return computeNetDeltas(
        nettingQueue.map((item) => item.quoteEntry.verified.quote),
        activeAddress,
        targetNettingMakerAddress,
      );
    } catch {
      return null;
    }
  }, [activeAddress, nettingQueue, targetNettingMakerAddress]);

  const invalidateNettedSigningState = () => {
    setStagedNettedBatch(null);
    setMakerCosign(null);
    setNettedError(null);
  };

  const handleQueueQuoteForNetting = (quoteEntry: DecryptedDeskQuote) => {
    if (!activeRfq) return;
    const check = canQueueQuoteForNetting(nettingQueue, quoteEntry, consumedQuoteHashes);
    if (!check.ok) {
      setDeskError(check.reason);
      return;
    }

    const qHashLower = quoteEntry.verified.quoteHash.toLowerCase();
    const allQuotesFromRound: AuditQuoteRecord[] = rankedQuotes.map((entry) => ({
      quote: entry.verified.quote,
      quoteHash: entry.verified.quoteHash,
      makerSignatureHex: entry.verified.makerSignatureHex,
      makerPublicKeyHex: entry.verified.makerPublicKeyHex,
      selected: entry.verified.quoteHash.toLowerCase() === qHashLower,
    }));

    setNettingQueue((prev) => {
      if (prev.length >= PROTOCOL_CONSTANTS.maxNettedFills) return prev;
      return [
        ...prev,
        {
          id: qHashLower,
          quoteEntry,
          rfq: activeRfq,
          allQuotesFromRound,
        },
      ];
    });
    invalidateNettedSigningState();
  };

  const handleRemoveQueuedQuote = (id: string) => {
    setNettingQueue((prev) => prev.filter((item) => item.id !== id));
    invalidateNettedSigningState();
  };

  const handleClearNettingQueue = () => {
    setNettingQueue([]);
    invalidateNettedSigningState();
  };

  const handleStageOffsettingSample = async () => {
    if (!activeAddress || !takerKemRecipient || !takerKemKeys) return;
    setNettedError(null);
    setDeskError(null);
    setIsStagingNettingSample(true);

    try {
      const fEth = getTokenBySymbol('fETH');
      const fUsd = getTokenBySymbol('fUSD');
      const sampleLegs: readonly {
        takerToken: Address;
        makerToken: Address;
        takerAmount: bigint;
      }[] = [
        { takerToken: fEth.address, makerToken: fUsd.address, takerAmount: 10n * 10n ** 18n },
        { takerToken: fUsd.address, makerToken: fEth.address, takerAmount: 19_200n * 10n ** 6n },
        { takerToken: fEth.address, makerToken: fUsd.address, takerAmount: 2n * 10n ** 18n },
      ];

      const { roomId: targetRoomId, roomEpoch: targetRoomEpoch } = resolveNettingBatchTarget(
        nettingQueue,
        roomId,
        effectiveRoomEpoch,
        sampleLegs.length,
      );

      const existingMakerLower = nettingQueue[0]?.quoteEntry.verified.quote.maker.toLowerCase();
      const targetRoomStr = targetRoomId.toString();
      const roomCompatibleMakers = makers.filter(
        (m) => m.supportedRoomIds.length === 0 || m.supportedRoomIds.includes(targetRoomStr),
      );
      const preferredAtlas = roomCompatibleMakers.find((m) =>
        m.deskName.toLowerCase().includes('atlas'),
      );
      const selectedMakerPool = roomCompatibleMakers.filter((m) =>
        selectedMakerAddresses.includes(m.makerAddress.toLowerCase()),
      );
      const targetMakerEntry =
        (existingMakerLower
          ? makers.find((m) => m.makerAddress.toLowerCase() === existingMakerLower)
          : undefined) ??
        preferredAtlas ??
        selectedMakerPool[0] ??
        roomCompatibleMakers[0];
      if (!targetMakerEntry) {
        throw new Error('No Maker desk available to stage offsetting sample fills.');
      }

      const targetRecipient: KemRecipient = {
        mlkemPublicKey: hexToBytes(targetMakerEntry.kemRecipient.mlkemPublicKeyHex),
        x25519PublicKey: targetMakerEntry.kemRecipient.x25519PublicKeyHex
          ? hexToBytes(targetMakerEntry.kemRecipient.x25519PublicKeyHex)
          : undefined,
      };
      const targetMakerLower = targetMakerEntry.makerAddress.toLowerCase();

      const stagedEntries: NettedBatchQueueEntry[] = [];
      const newWireEvents: WiretapFeedEvent[] = [];

      for (const leg of sampleLegs) {
        const nowSec = Math.floor(Date.now() / 1000);
        const rfq: RfqPayload = {
          rfqId: buildRandomRfqId(),
          roomId: targetRoomId,
          roomEpoch: targetRoomEpoch,
          taker: activeAddress,
          takerToken: leg.takerToken,
          takerAmount: leg.takerAmount,
          makerToken: leg.makerToken,
          deadline: BigInt(nowSec + PROTOCOL_CONSTANTS.maxQuoteTtlSeconds),
          takerKemRecipient,
          createdAt: nowSec,
        };

        const rfqEnvelope = await sealRfqEnvelope(
          rfq,
          [targetRecipient],
          targetRoomId !== 0n ? auditorIdentity.kemRecipient : undefined,
        );

        let matchedQuote: DecryptedDeskQuote | undefined;
        let roundRecords: AuditQuoteRecord[] = [];

        if (relayMode === 'live' && wsRef.current?.readyState === WebSocket.OPEN) {
          const rfqKey = rfq.rfqId.toLowerCase();
          pendingSampleRfqsRef.current.set(rfqKey, {
            rfq,
            targetMakerLower,
            collected: [],
          });
          wsRef.current.send(
            JSON.stringify({
              type: 'rfq:broadcast',
              envelope: serializeEnvelope(rfqEnvelope),
            }),
          );
          const deadlineWait = Date.now() + 3000;
          while (Date.now() < deadlineWait) {
            const slot = pendingSampleRfqsRef.current.get(rfqKey);
            const found = slot?.collected.find(
              (c) => c.verified.quote.maker.toLowerCase() === targetMakerLower,
            );
            if (found) {
              matchedQuote = found;
              roundRecords = slot!.collected.map((c) => ({
                quote: c.verified.quote,
                quoteHash: c.verified.quoteHash,
                makerSignatureHex: c.verified.makerSignatureHex,
                makerPublicKeyHex: c.verified.makerPublicKeyHex,
                selected: c.verified.quoteHash === found.verified.quoteHash,
              }));
              break;
            }
            await new Promise((r) => setTimeout(r, 60));
          }
          pendingSampleRfqsRef.current.delete(rfqKey);
        } else {
          newWireEvents.push({
            type: 'wiretap:event',
            channel: 'rfq',
            envelope: serializeEnvelope(rfqEnvelope),
            observedAt: Date.now(),
          });
          const { envelopes, deskNamesByMaker } = await generateSandboxQuotesForRfq(
            rfqEnvelope,
            {
              chainId: CHAIN_CONFIG.evmChainId,
              deskAddress: DEFAULT_DESK_ADDRESS,
              auditorKemRecipient: auditorIdentity.kemRecipient,
              vanguardRoguePulled: vanguardPulled,
            },
          );
          const decrypted: DecryptedDeskQuote[] = [];
          for (const env of envelopes) {
            newWireEvents.push({
              type: 'wiretap:event',
              channel: 'quote',
              envelope: serializeEnvelope(env),
              observedAt: Date.now(),
            });
            const verified = await unsealAndVerifyQuote(
              env,
              takerKemKeys,
              CHAIN_CONFIG.evmChainId,
              DEFAULT_DESK_ADDRESS,
              targetRoomId === 0n ? undefined : targetRoomEpoch,
            );
            decrypted.push({
              id: `${verified.quote.maker.toLowerCase()}-${verified.quote.nonce.toString()}`,
              deskName: deskNamesByMaker[verified.quote.maker.toLowerCase()] ?? targetMakerEntry.deskName,
              verified,
              envelope: env,
              receivedAtMs: Date.now(),
            });
          }
          matchedQuote = decrypted.find(
            (d) => d.verified.quote.maker.toLowerCase() === targetMakerLower,
          );
          if (matchedQuote) {
            roundRecords = decrypted.map((c) => ({
              quote: c.verified.quote,
              quoteHash: c.verified.quoteHash,
              makerSignatureHex: c.verified.makerSignatureHex,
              makerPublicKeyHex: c.verified.makerPublicKeyHex,
              selected: c.verified.quoteHash === matchedQuote!.verified.quoteHash,
            }));
          }
        }

        if (!matchedQuote) {
          throw new Error(
            `Maker ${targetMakerEntry.deskName} did not return a quote for offsetting sample leg.`,
          );
        }

        stagedEntries.push({
          id: matchedQuote.verified.quoteHash.toLowerCase(),
          quoteEntry: matchedQuote,
          rfq,
          allQuotesFromRound: roundRecords,
        });
      }

      if (newWireEvents.length > 0) {
        setWiretapEvents((prev) => [...prev.slice(-70), ...newWireEvents]);
      }
      setNettingQueue((prev) => {
        const seen = new Set(prev.map((p) => p.id));
        const additions = stagedEntries.filter((e) => !seen.has(e.id));
        return [...prev, ...additions].slice(0, PROTOCOL_CONSTANTS.maxNettedFills);
      });
      invalidateNettedSigningState();
      setIsNettingDrawerOpen(true);
    } catch (err) {
      setNettedError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsStagingNettingSample(false);
    }
  };

  const handleBindTakerDeskPqcKey = async () => {
    if (!activeTakerPqcKeys || !walletClient || !hasLiveDesk) {
      setNettedError(QOREX_SIGNER_UNAVAILABLE_MSG);
      return;
    }
    setNettedError(null);
    setIsBindingTakerPqcKey(true);
    try {
      await registerDeskPqcKeyTx(
        walletClient,
        publicClient,
        DEFAULT_DESK_ADDRESS,
        activeTakerPqcKeys.publicKeyHex,
      );
      await syncChainState();
    } catch (err) {
      setNettedError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsBindingTakerPqcKey(false);
    }
  };

  const handleRequestMakerCosign = async () => {
    if (!activeAddress || !takerKemRecipient || !takerKemKeys || nettingQueue.length < 2) {
      return;
    }
    setNettedError(null);
    setIsRequestingNettingCosign(true);

    try {
      const partyA = getAddress(activeAddress);
      const partyB = getAddress(nettingQueue[0].quoteEntry.verified.quote.maker);
      const batchRoomId = nettingQueue[0].quoteEntry.verified.quote.roomId;
      const batchRoomEpoch = nettingQueue[0].quoteEntry.verified.quote.roomEpoch;
      const calc = computeNetDeltas(
        nettingQueue.map((item) => item.quoteEntry.verified.quote),
        partyA,
        partyB,
      );
      if (calc.deltas.length === 0) {
        throw new Error(
          'All queued flows net to 0 delta — at least 1 non-zero NetDelta is required on-chain.',
        );
      }

      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      let minQuoteDeadline = nettingQueue[0].quoteEntry.verified.quote.deadline;
      for (const item of nettingQueue) {
        if (item.quoteEntry.verified.quote.deadline < minQuoteDeadline) {
          minQuoteDeadline = item.quoteEntry.verified.quote.deadline;
        }
      }
      if (minQuoteDeadline <= nowSec) {
        throw new Error('One or more queued quotes have already expired.');
      }

      const maxBatchDeadline = nowSec + BigInt(PROTOCOL_CONSTANTS.maxQuoteTtlSeconds - 10);
      const deadline = minQuoteDeadline <= maxBatchDeadline ? minQuoteDeadline : maxBatchDeadline;
      const batchId = buildRandomRfqId();
      const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 999));

      // Combine all itemized fills + competing quotes into one Auditor Best-Execution Bundle
      const seenAuditQuotes = new Map<string, AuditQuoteRecord>();
      for (const entry of nettingQueue) {
        for (const rec of entry.allQuotesFromRound) {
          const k = rec.quoteHash.toLowerCase();
          const prev = seenAuditQuotes.get(k);
          seenAuditQuotes.set(k, {
            ...rec,
            selected: Boolean(prev?.selected || rec.selected),
          });
        }
        const q = entry.quoteEntry.verified;
        seenAuditQuotes.set(q.quoteHash.toLowerCase(), {
          quote: q.quote,
          quoteHash: q.quoteHash,
          makerSignatureHex: q.makerSignatureHex,
          makerPublicKeyHex: q.makerPublicKeyHex,
          selected: true,
        });
      }

      const provisionalBatch: NettedEpochBatch = {
        batchId,
        roomId: batchRoomId,
        roomEpoch: batchRoomEpoch,
        partyA,
        partyB,
        deadline,
        nonce,
        fillCount: nettingQueue.length,
        auditBundleHash: `0x${'00'.repeat(32)}`,
        deltas: calc.deltas,
        consumedQuotes: nettingQueue.map((item) => ({
          maker: getAddress(item.quoteEntry.verified.quote.maker),
          nonce: item.quoteEntry.verified.quote.nonce,
          inventoryGroupId: item.quoteEntry.verified.quote.inventoryGroupId,
        })),
      };

      const auditBundlePayload: AuditBundlePayload = {
        version: 1,
        rfq: nettingQueue[0].rfq,
        allQuotes: Array.from(seenAuditQuotes.values()),
        winningQuoteHash: nettingQueue[0].quoteEntry.verified.quoteHash,
        settlementMode: 'netted',
        tradeId: batchId,
        createdAt: Number(nowSec),
      };

      const { envelope: sealedAudit, bundleHash: auditBundleHash } =
        await buildAndSealAuditBundle(auditBundlePayload, auditorIdentity.kemRecipient);

      const batch: NettedEpochBatch = {
        ...provisionalBatch,
        auditBundleHash,
      };
      const batchHash = hashNettedBatch(
        CHAIN_CONFIG.evmChainId,
        DEFAULT_DESK_ADDRESS,
        batch,
      );

      const proposal: NettingProposalPayload = {
        version: 1,
        kind: 'netting-propose',
        batch,
        quotes: nettingQueue.map((item) => ({
          quote: item.quoteEntry.verified.quote,
          quoteHash: item.quoteEntry.verified.quoteHash,
          makerSignatureHex: item.quoteEntry.verified.makerSignatureHex,
          makerPublicKeyHex: item.quoteEntry.verified.makerPublicKeyHex,
          selected: true,
        })),
        takerKemRecipient,
        createdAt: Number(nowSec),
      };

      const makerDirEntry = makers.find(
        (m) => m.makerAddress.toLowerCase() === partyB.toLowerCase(),
      );
      if (!makerDirEntry) {
        throw new Error(`Maker directory entry not found for ${partyB}`);
      }

      let verifiedCosign: MakerNettingCosignState;

      if (relayMode === 'live' && wsRef.current?.readyState === WebSocket.OPEN) {
        const makerKemRecipient: KemRecipient = {
          mlkemPublicKey: hexToBytes(makerDirEntry.kemRecipient.mlkemPublicKeyHex),
          x25519PublicKey: makerDirEntry.kemRecipient.x25519PublicKeyHex
            ? hexToBytes(makerDirEntry.kemRecipient.x25519PublicKeyHex)
            : undefined,
        };
        const propEnv = await sealNettingEnvelope(
          proposal,
          [makerKemRecipient],
          batchRoomId !== 0n ? auditorIdentity.kemRecipient : undefined,
        );

        const batchKey = batchId.toLowerCase();
        const cosignPromise = new Promise<MakerNettingCosignState>((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingCosignResolversRef.current.delete(batchKey);
            reject(new Error('Timed out waiting for Maker ML-DSA-87 co-signature over relay'));
          }, 10_000);
          pendingCosignResolversRef.current.set(batchKey, {
            batch,
            expectedMakerPqcHash: makerDirEntry.pqcKeyHash,
            resolve: (c) => {
              clearTimeout(timer);
              resolve(c);
            },
            reject: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
        });

        wsRef.current.send(
          JSON.stringify({
            type: 'netting:propose',
            envelope: serializeEnvelope(propEnv),
          }),
        );
        verifiedCosign = await cosignPromise;
      } else {
        const sandboxRes = await cosignNettedBatchWithSandboxMaker(
          proposal,
          takerKemKeys,
          CHAIN_CONFIG.evmChainId,
          DEFAULT_DESK_ADDRESS,
          auditorIdentity.kemRecipient,
        );

        setWiretapEvents((prev) => [
          ...prev.slice(-76),
          {
            type: 'wiretap:event',
            channel: 'netting-propose',
            envelope: serializeEnvelope(sandboxRes.proposalEnvelope),
            observedAt: Date.now(),
          },
          {
            type: 'wiretap:event',
            channel: 'netting-cosign',
            envelope: serializeEnvelope(sandboxRes.cosignEnvelope),
            observedAt: Date.now(),
          },
        ]);

        if (
          computePqcKeyHash(sandboxRes.cosign.makerPublicKeyHex).toLowerCase() !==
          makerDirEntry.pqcKeyHash.toLowerCase()
        ) {
          throw new Error('Sandbox Maker co-signature key hash mismatch');
        }

        verifiedCosign = {
          signatureHex: sandboxRes.cosign.makerSignatureHex,
          publicKeyHex: sandboxRes.cosign.makerPublicKeyHex,
          pqcKeyHash: computePqcKeyHash(sandboxRes.cosign.makerPublicKeyHex),
          batchHash: sandboxRes.cosign.batchHash,
          verified: true,
        };
      }

      setStagedNettedBatch({
        batch,
        batchHash,
        calculation: calc,
        auditBundleHash,
        sealedAudit,
      });
      setMakerCosign(verifiedCosign);
    } catch (err) {
      setNettedError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsRequestingNettingCosign(false);
    }
  };

  const handleExecuteNettedSettlement = async () => {
    if (!stagedNettedBatch || !makerCosign?.verified || !activeTakerPqcKeys) return;
    setNettedError(null);
    setIsSettlingNetted(true);

    try {
      const { batch, batchHash, auditBundleHash: bundleHash, sealedAudit } = stagedNettedBatch;
      if (!activeAddress || activeAddress.toLowerCase() !== batch.partyA.toLowerCase()) {
        throw new Error(
          `Active session (${activeAddress ?? 'none'}) does not match staged batch partyA (${batch.partyA})`,
        );
      }
      const nowSec = BigInt(Math.floor(Date.now() / 1000));
      if (batch.deadline <= nowSec) {
        throw new Error('Netted batch deadline has already expired');
      }
      for (let i = 0; i < nettingQueue.length; i++) {
        if (nettingQueue[i].quoteEntry.verified.quote.deadline <= nowSec) {
          throw new Error(`Queued quote #${i + 1} deadline has already expired`);
        }
      }
      const queuedHashes = nettingQueue.map((item) => item.quoteEntry.verified.quoteHash);
      const queuedForValidation = nettingQueue.map((item) => ({
        quote: item.quoteEntry.verified.quote,
        quoteHash: item.quoteEntry.verified.quoteHash,
      }));

      const sigBValid = verifyNettedBatchSignature(
        batch,
        CHAIN_CONFIG.evmChainId,
        DEFAULT_DESK_ADDRESS,
        makerCosign.signatureHex,
        makerCosign.publicKeyHex,
      );
      if (!sigBValid) {
        throw new Error('Maker ML-DSA-87 co-signature failed verification');
      }

      const takerSig = signNettedBatch(
        batch,
        CHAIN_CONFIG.evmChainId,
        DEFAULT_DESK_ADDRESS,
        activeTakerPqcKeys.secretKey,
        activeTakerPqcKeys.publicKey,
      );
      const sigAValid = verifyNettedBatchSignature(
        batch,
        CHAIN_CONFIG.evmChainId,
        DEFAULT_DESK_ADDRESS,
        takerSig.signatureHex,
        takerSig.publicKeyHex,
      );
      if (!sigAValid) {
        throw new Error('Taker ML-DSA-87 signature failed verification');
      }

      const isLiveExecution = sessionMode === 'qorex' && hasLiveDesk;
      if (isLiveExecution && !walletClient) {
        throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
      }

      let txHash: Hex | undefined;
      let anchoredHash: Hex = bundleHash;
      let settleMode: 'onchain' | 'sandbox' = 'sandbox';

      if (isLiveExecution) {
        if (!walletClient) throw new Error(QOREX_SIGNER_UNAVAILABLE_MSG);
        const res = await executeSettleNettedEpoch(
          walletClient,
          publicClient,
          DEFAULT_DESK_ADDRESS,
          batch,
          takerSig.signatureHex,
          takerSig.publicKeyHex,
          makerCosign.signatureHex,
          makerCosign.publicKeyHex,
        );
        txHash = res.txHash;
        settleMode = 'onchain';
        try {
          anchoredHash = await getAnchoredAuditHash(
            publicClient,
            DEFAULT_DESK_ADDRESS,
            batch.batchId,
          );
        } catch {
          anchoredHash = bundleHash;
        }
        await syncChainState();
      } else {
        validateDemoNettedSettlement(
          batch,
          demoBalances,
          queuedForValidation,
          consumedQuoteHashes,
          nowSec,
        );
        const partyALower = batch.partyA.toLowerCase();
        const partyAOutgoing = batch.deltas.reduce(
          (sum, d) => (d.from.toLowerCase() === partyALower ? sum + d.amount : sum),
          0n,
        );

        setDemoBalances((prev) =>
          prev.map((row) => {
            let nextVault = row.vaultBalance;
            for (const d of batch.deltas) {
              if (d.token.toLowerCase() !== row.address.toLowerCase()) continue;
              if (d.from.toLowerCase() === partyALower) {
                nextVault -= d.amount;
              } else if (d.to.toLowerCase() === partyALower) {
                nextVault += d.amount;
              }
            }
            return nextVault === row.vaultBalance ? row : { ...row, vaultBalance: nextVault };
          }),
        );

        setDemoStats((prev) => ({
          settledFills: prev.settledFills + BigInt(batch.fillCount),
          trancheAborts: prev.trancheAborts,
          settledNotional: prev.settledNotional + partyAOutgoing,
        }));
      }

      const primaryWinner = nettingQueue[0].quoteEntry;
      await finalizeSettlementAudit({
        tradeId: batch.batchId,
        winner: primaryWinner,
        sealedAudit,
        bundleHash,
        anchoredHash,
        txHash,
        settleMode,
        settlementMode: 'netted',
        extraConsumedHashes: queuedHashes,
      });

      setLastNettedReceipt({
        batchId: batch.batchId,
        batchHash,
        auditBundleHash: bundleHash,
        fillCount: batch.fillCount,
        deltaCount: batch.deltas.length,
        deltas: batch.deltas,
        partyA: batch.partyA,
        partyB: batch.partyB,
        deskName: primaryWinner.deskName,
        txHash,
        mode: settleMode,
        settledAtMs: Date.now(),
      });

      setNettingQueue([]);
      setStagedNettedBatch(null);
      setMakerCosign(null);
    } catch (err) {
      setNettedError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSettlingNetted(false);
    }
  };

  const activeBalances = sessionMode === 'qorex' && hasLiveDesk ? onchainBalances : demoBalances;
  const activeStats = sessionMode === 'qorex' && hasLiveDesk ? onchainStats : demoStats;
  const effectiveProtocolFeeBps = sessionMode === 'qorex' && hasLiveDesk ? protocolFeeBps : 0;

  return (
    <div className="min-h-screen bg-[#F7F8FA] text-[#0C0D0D]">
      {/* Floating Centered Pill Navbar */}
      <div className="sticky top-3 z-30 px-4 pt-3 sm:px-6 lg:px-8">
        <header className="mx-auto flex max-w-[1160px] flex-wrap items-center justify-between gap-2.5 rounded-3xl border border-[#E2E8F0] bg-white/90 px-3 py-1.5 shadow-[0_2px_12px_rgba(15,23,42,0.06)] backdrop-blur-md md:rounded-full">
          {/* Left: Chancery Geometric Mark + Wordmark + Chain 9800 Status */}
          <div className="flex items-center gap-2.5 pl-1">
            <ChanceryMark />
            <span className="font-display text-[15px] font-semibold tracking-[-0.03em] text-[#0C0D0D]">
              Chancery
            </span>
            <span className="text-xs text-[#CBD5E1]" aria-hidden="true">
              /
            </span>
            <span
              title={
                relayMode === 'live'
                  ? 'Live Relay connected on QoreChain Diana (Chain 9800)'
                  : 'Local PQC Sandbox active on QoreChain Diana (Chain 9800)'
              }
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#475569]"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  relayMode === 'live' ? 'bg-[#0F766E]' : 'bg-[#FFB347]'
                }`}
              />
              <span>Chain</span>
              <span className="font-mono tabular-nums font-semibold text-[#0F172A]">9800</span>
            </span>
          </div>

          {/* Center: Clean Pill Room Switcher */}
          <div
            role="group"
            aria-label="Trading Room"
            className="inline-flex items-center gap-1 rounded-full border border-[#E2E8F0] bg-[#F1F5F9] p-1"
          >
            <button
              type="button"
              onClick={() => setRoomId(0n)}
              aria-pressed={roomId === 0n}
              className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                roomId === 0n
                  ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                  : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
              }`}
            >
              Open Room 0
            </button>
            <button
              type="button"
              onClick={() => setRoomId(1n)}
              aria-pressed={roomId === 1n}
              className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                roomId === 1n
                  ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                  : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
              }`}
            >
              <ShieldCheck
                className={`h-3.5 w-3.5 ${roomId === 1n ? 'text-[#0F766E]' : 'text-[#475569]'}`}
                strokeWidth={1.75}
              />
              <span>RWA Room 1</span>
              <span className="rounded-full border border-[#99F6E4] bg-[#F0FDFA] px-2 py-0.5 font-mono text-[11px] font-medium text-[#0F766E]">
                0x0A02
              </span>
            </button>
          </div>

          {/* Right: Demo Taker Pill + RainbowKit ConnectButton */}
          <div className="flex flex-wrap items-center gap-2">
            {sessionMode !== 'qorex' && (
              <button
                type="button"
                onClick={() => setDemoEnabled((v) => !v)}
                className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-xs font-semibold transition-colors ${
                  demoEnabled
                    ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                    : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#0F172A] hover:bg-[#E2E8F0]'
                }`}
              >
                <KeyRound
                  className={`h-3.5 w-3.5 ${demoEnabled ? 'text-[#0F766E]' : 'text-[#FF4D1C]'}`}
                  strokeWidth={1.75}
                />
                {demoEnabled ? 'Demo Taker Active' : 'Demo Taker'}
              </button>
            )}

            <ConnectButton
              accountStatus="address"
              chainStatus="icon"
              showBalance={false}
            />
          </div>
        </header>
      </div>

      {/* Compact Editorial Hero Band */}
      <section className="mx-auto max-w-2xl px-4 pb-8 pt-10 text-center sm:px-6">
        <h1 className="font-display text-4xl font-semibold leading-[1.08] tracking-[-0.035em] text-[#0C0D0D] sm:text-5xl">
          Block trades sealed against{' '}
          <span className="text-[#FF4D1C]">Q-Day.</span>
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-[#475569]">
          Rival desks never see your quote. Rogue makers get slashed on-chain. Auditors verify
          every fill.
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              if (sessionMode === 'disconnected') {
                setDemoEnabled(true);
              }
              document.getElementById('desk')?.scrollIntoView({ behavior: 'smooth' });
            }}
            className="inline-flex min-h-[42px] items-center gap-2 rounded-full bg-[#0C0D0D] px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B]"
          >
            <KeyRound className="h-3.5 w-3.5 text-[#FF4D1C]" strokeWidth={1.75} />
            {sessionMode === 'demo'
              ? 'Demo Session Active'
              : sessionMode === 'qorex'
                ? 'Jump to Live Desk'
                : 'Start 1-Click Demo'}
          </button>

          <a
            href="https://explore.qore.network/address/0xeEB70eda747159DC88dDF5698DD7E6F098469540"
            target="_blank"
            rel="noreferrer"
            className="inline-flex min-h-[42px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-white px-5 py-2 text-xs font-semibold text-[#0F172A] transition-colors hover:border-[#94A3B8] hover:bg-[#F1F5F9]"
          >
            <span>Live Contract</span>
            <span className="font-mono">0xeEB7...9540</span>
            <span aria-hidden="true">↗</span>
          </a>
        </div>
        <p className="mt-2.5 text-xs text-[#526075]">
          Explore without a wallet. Quotes seal locally via ML-KEM-1024 and verify on QoreChain{' '}
          <code className="font-mono text-[#0F172A]">0x0A01</code>.
        </p>
      </section>

      {/* Main Institutional Trading Workspace */}
      <main id="desk" className="mx-auto max-w-[1440px] scroll-mt-24 px-4 pb-8 sm:px-6 lg:px-8">
        {/* Workspace Title & Operational Controls */}
        <div className="mb-6 flex flex-col gap-3 border-b border-[#E2E8F0] pb-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="font-display text-lg font-semibold tracking-[-0.02em] text-[#0F172A]">
              Post-Quantum Sealed OTC Desk
            </h2>
            <p className="mt-1 max-w-[68ch] text-xs leading-relaxed text-[#475569]">
              Bilateral dark RFQs sealed via ML-KEM-1024 + X25519 with ML-DSA-87 firm quote
              verification (<code className="font-mono text-[#0F172A]">0x0A01</code> /{' '}
              <code className="font-mono text-[#0F172A]">0x0A02</code>) on QoreChain Diana.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => void connectToRelay()}
              title="Check or reconnect blind relay"
              className="inline-flex min-h-[38px] items-center gap-2 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-4 py-1.5 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
            >
              <Radio
                className={`h-3.5 w-3.5 ${relayMode === 'live' ? 'text-[#0F766E]' : 'text-[#B45309]'}`}
                strokeWidth={1.75}
              />
              <span>
                {relayMode === 'live'
                  ? `Live Relay (${makers.length} Desks)`
                  : `Local PQC Sandbox (${makers.length} Desks)`}
              </span>
              <RefreshCw className="h-3.5 w-3.5 text-[#475569]" strokeWidth={1.75} />
            </button>

            <button
              type="button"
              onClick={() => setIsNettingDrawerOpen(true)}
              className="inline-flex min-h-[38px] items-center gap-2 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-4 py-1.5 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
            >
              <GitMerge className="h-3.5 w-3.5 text-[#FF4D1C]" strokeWidth={1.75} />
              <span>Netting Batch</span>
              <span className="rounded-full bg-[#0C0D0D] px-2 py-0.5 font-mono text-xs tabular-nums text-white">
                {nettingQueue.length}
              </span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 lg:items-start">
          {/* Left Column: Vault & PQC Identity */}
          <div className="lg:col-span-4">
            <VaultPanel
              sessionMode={sessionMode}
              activeAddress={activeAddress}
              takerKemKeyHash={takerKemKeyHash}
              deskAddress={DEFAULT_DESK_ADDRESS}
              hasLiveDesk={hasLiveDesk}
              pqcStatus={pqcStatus}
              balances={activeBalances}
              takerStats={activeStats}
              isBusy={isSyncingChain}
              onRefresh={() => void syncChainState()}
              onDeposit={handleDeposit}
              onWithdrawTo={handleWithdrawTo}
              onStartDemoSession={() => setDemoEnabled(true)}
            />
          </div>

          {/* Right Column: RFQ Desk + 3-Perspective Inspector */}
          <div className="flex flex-col gap-6 lg:col-span-8">
            <RfqDesk
              sessionMode={sessionMode}
              activeAddress={activeAddress}
              relayMode={relayMode}
              makers={makers}
              selectedMakerAddresses={selectedMakerAddresses}
              onToggleMaker={handleToggleMaker}
              roomId={roomId}
              onChangeRoom={setRoomId}
              roomEpoch={effectiveRoomEpoch}
              roomInfo={roomInfo}
              auditorKemKeyHash={auditorIdentity.kemKeyHash}
              pqcStatus={pqcStatus}
              rankedQuotes={rankedQuotes}
              consumedQuoteHashes={consumedQuoteHashes}
              selectedQuoteId={selectedQuoteId}
              onSelectQuote={setSelectedQuoteId}
              isSealingRfq={isSealingRfq}
              isSettling={isSettling}
              isSlashing={isSlashing}
              releasingEscrowId={releasingEscrowId}
              trancheEscrows={trancheEscrows}
              currentBlockNumber={currentBlockNumber}
              protocolFeeBps={effectiveProtocolFeeBps}
              lastSettledReceipt={lastSettledReceipt}
              lastSlashReceipt={lastSlashReceipt}
              vanguardPulled={vanguardPulled}
              deskError={deskError}
              onBroadcastRfq={handleBroadcastRfq}
              onExecuteAtomicDvp={handleExecuteAtomicDvp}
              onOpenTrancheEscrow={handleOpenTrancheEscrow}
              onReleaseTranche={handleReleaseTranche}
              onAdvanceDemoBlocks={handleAdvanceDemoBlocks}
              onRefreshBlock={refreshBlockAndActiveEscrows}
              nettingQueue={nettingQueue}
              nettingCalculation={nettingCalculation}
              isStagingNettingSample={isStagingNettingSample}
              onQueueQuoteForNetting={handleQueueQuoteForNetting}
              onOpenNettingDrawer={() => setIsNettingDrawerOpen(true)}
              onStageOffsettingSample={handleStageOffsettingSample}
              onSimulateRogueAndSlash={handleSimulateRogueAndSlash}
              onRestockVanguard={handleRestockVanguard}
            />

            <InspectorTabs
              deskAddress={DEFAULT_DESK_ADDRESS}
              roomEpoch={effectiveRoomEpoch}
              rankedQuotes={rankedQuotes}
              settledReceipt={lastSettledReceipt}
              wiretapEvents={wiretapEvents}
              auditEnvelope={auditEnvelope}
              auditBundleHash={auditBundleHash}
              onchainAnchoredHash={onchainAnchoredHash}
              onFetchRemoteAudit={handleFetchRemoteAudit}
            />
          </div>
        </div>
      </main>

      {/* Honest Cryptographic Boundary Footer */}
      <footer className="mt-8 border-t border-[#E2E8F0] bg-white py-5">
        <div className="mx-auto flex max-w-[1440px] flex-col gap-2 px-4 text-xs leading-relaxed text-[#475569] sm:px-6 lg:flex-row lg:items-center lg:justify-between lg:px-8">
          <span>
            <strong className="font-semibold text-[#0C0D0D]">Honest Threat Model:</strong> RFQs and
            losing quotes stay ML-KEM-1024 + X25519 encrypted off-chain; winning fills settle
            atomically via ML-DSA-87 (<code className="font-mono text-[#0F172A]">0x0A01</code>) with
            net deltas observable on Chain 9800 EVM.
          </span>
          <span className="shrink-0 whitespace-nowrap font-mono text-xs tabular-nums text-[#0F172A]">
            Desk {shortHex(DEFAULT_DESK_ADDRESS, 6, 4)} · Auditor KEM{' '}
            {shortHex(auditorIdentity.kemKeyHash, 6, 4)}
          </span>
        </div>
      </footer>

      <NettingDrawer
        isOpen={isNettingDrawerOpen}
        onClose={() => setIsNettingDrawerOpen(false)}
        sessionMode={sessionMode}
        relayMode={relayMode}
        activeAddress={activeAddress}
        hasLiveDesk={hasLiveDesk}
        roomId={roomId}
        roomEpoch={effectiveRoomEpoch}
        protocolFeeBps={effectiveProtocolFeeBps}
        queue={nettingQueue}
        liveCalculation={nettingCalculation}
        targetDeskName={targetNettingDeskName}
        consumedQuoteHashes={consumedQuoteHashes}
        takerPqcPublicKeyHex={activeTakerPqcKeys?.publicKeyHex ?? null}
        takerDeskPqcKeyBound={takerDeskPqcKeyBound}
        isBindingTakerPqcKey={isBindingTakerPqcKey}
        isStagingSample={isStagingNettingSample}
        isRequestingCosign={isRequestingNettingCosign}
        isSettlingNetted={isSettlingNetted}
        stagedBatch={stagedNettedBatch}
        makerCosign={makerCosign}
        nettedError={nettedError}
        lastNettedReceipt={lastNettedReceipt}
        onRemoveQueuedQuote={handleRemoveQueuedQuote}
        onClearQueue={handleClearNettingQueue}
        onStageOffsettingSample={handleStageOffsettingSample}
        onBindTakerDeskPqcKey={handleBindTakerDeskPqcKey}
        onRequestMakerCosign={handleRequestMakerCosign}
        onExecuteNettedSettlement={handleExecuteNettedSettlement}
      />
    </div>
  );
}
