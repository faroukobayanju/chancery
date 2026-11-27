'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useAccount, usePublicClient, useWalletClient } from 'wagmi';
import { getAddress, hexToBytes, type Address, type Hex } from 'viem';
import {
  CHAIN_CONFIG,
  PROTOCOL_CONSTANTS,
  buildAndSealAuditBundle,
  computeKemKeyHash,
  computeTradeId,
  deserializeQuoteEnvelope,
  sealRfqEnvelope,
  serializeEnvelope,
  unsealAndVerifyQuote,
  type AuditBundlePayload,
  type KemRecipient,
  type MakerDirectoryEntry,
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
  computeTrancheSchedule,
  depositErc20ToVault,
  depositNativeToVault,
  executeFillQuote,
  executeOpenTrancheEscrow,
  executeReleaseTranche,
  executeSlashMakerDefault,
  fetchRelayAuditBundle,
  fetchRelayHealth,
  fetchRelayMakers,
  fetchRelayWiretap,
  generateSandboxQuotesForRfq,
  getAnchoredAuditHash,
  getSandboxMakerDirectory,
  postRelayAuditBundle,
  readProtocolFeeBps,
  readRoomInfo,
  readTakerStats,
  readTrancheEscrow,
  readVaultBalances,
  sortQuotesByBestPrice,
  triggerDemoRogueWithdraw,
  validateChunkBps,
  validateDeliveredQuote,
  validateDemoSettlement,
  validateMinBlockInterval,
  withdrawToStealth,
  type DecryptedDeskQuote,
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
import { Cpu, Lock, Radio, RefreshCw, Shield, Sparkles } from 'lucide-react';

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

  // Ephemeral CSPRNG ML-KEM-1024 + X25519 session keys per connected QoreX address
  const qorexKemCacheRef = useRef<Map<string, SessionKemIdentity>>(new Map());
  const [qorexSessionKem, setQorexSessionKem] = useState<SessionKemIdentity | null>(null);

  useEffect(() => {
    if (sessionMode === 'qorex' && connectedAddress) {
      const cacheKey = connectedAddress.toLowerCase();
      let cached = qorexKemCacheRef.current.get(cacheKey);
      if (!cached) {
        cached = createRandomSessionKemIdentity(connectedAddress);
        qorexKemCacheRef.current.set(cacheKey, cached);
      }
      setQorexSessionKem(cached);
    } else {
      setQorexSessionKem(null);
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
  const [roomId, setRoomId] = useState<bigint>(1n);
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

  // Refs for fresh WebSocket handler closures
  const takerKemKeysRef = useRef(takerKemKeys);
  const makersRef = useRef(makers);
  const roomIdRef = useRef(roomId);
  const roomEpochRef = useRef<bigint>(1n);
  const activeRfqRef = useRef<RfqPayload | null>(activeRfq);

  const effectiveRoomEpoch =
    roomId === 0n ? 0n : roomInfo && roomInfo.active && roomInfo.epoch > 0n ? roomInfo.epoch : 1n;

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
          const [bals, stats, rm, feeBps] = await Promise.all([
            readVaultBalances(publicClient, DEFAULT_DESK_ADDRESS, activeAddress),
            readTakerStats(publicClient, DEFAULT_DESK_ADDRESS, activeAddress),
            readRoomInfo(publicClient, DEFAULT_DESK_ADDRESS, roomId, activeAddress),
            sessionMode === 'qorex'
              ? readProtocolFeeBps(publicClient, DEFAULT_DESK_ADDRESS).catch(() => 0)
              : Promise.resolve(0),
          ]);
          setOnchainBalances(bals);
          setOnchainStats(stats);
          setRoomInfo(rm);
          setProtocolFeeBps(Number.isFinite(feeBps) ? feeBps : 0);
        } else {
          setRoomInfo(null);
          setProtocolFeeBps(0);
        }
      } else {
        setPqcStatus(null);
        setRoomInfo(null);
        setProtocolFeeBps(0);
      }
    } finally {
      setIsSyncingChain(false);
    }
  }, [publicClient, activeAddress, roomId, sessionMode]);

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
            const currentRfq = activeRfqRef.current;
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
              currentRfq,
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
            setRawQuotes((prev) => {
              if (prev.some((p) => p.verified.quoteHash === entry.verified.quoteHash)) {
                return prev;
              }
              return [...prev, entry];
            });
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
    settlementMode: 'instant' | 'tranche';
  }) => {
    setConsumedQuoteHashes((prev) => {
      const next = new Set(prev);
      next.add(params.winner.verified.quoteHash.toLowerCase());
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

      let vanguardQuote = rawQuotes.find(
        (q) =>
          q.verified.quote.maker.toLowerCase() === vanguardAddr &&
          !consumedQuoteHashes.has(q.verified.quoteHash.toLowerCase()),
      );

      // Ensure we hold a real unexpired ML-DSA-87 signed Vanguard quote before pulling
      if (!vanguardQuote) {
        const staleExisting = rawQuotes.find(
          (q) => q.verified.quote.maker.toLowerCase() === vanguardAddr,
        );
        if (staleExisting) {
          assertQuoteNotConsumed(staleExisting.verified.quoteHash, consumedQuoteHashes);
        }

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

        const targetKem: KemRecipient = vanguardEntry
          ? {
              mlkemPublicKey: hexToBytes(vanguardEntry.kemRecipient.mlkemPublicKeyHex),
              x25519PublicKey: vanguardEntry.kemRecipient.x25519PublicKeyHex
                ? hexToBytes(vanguardEntry.kemRecipient.x25519PublicKeyHex)
                : undefined,
            }
          : vanguardId.kemRecipient;

        const rfqEnv = await sealRfqEnvelope(
          rfq,
          [targetKem],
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

  const activeBalances = sessionMode === 'qorex' && hasLiveDesk ? onchainBalances : demoBalances;
  const activeStats = sessionMode === 'qorex' && hasLiveDesk ? onchainStats : demoStats;
  const effectiveProtocolFeeBps = sessionMode === 'qorex' && hasLiveDesk ? protocolFeeBps : 0;

  return (
    <div className="min-h-screen bg-[#070B12] text-[#E6EDF7]">
      {/* Institutional PQC Status Header */}
      <header className="sticky top-0 z-30 border-b border-[#1E2A40] bg-[#070B12]/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          {/* Left: Brand + PQC Hardware Telemetry Badges */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-8 w-8 items-center justify-center rounded border border-emerald-500/40 bg-emerald-500/10">
                <Lock className="h-4 w-4 text-emerald-400" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-sm font-bold tracking-[0.18em] text-[#E6EDF7]">
                    QOREDARK
                  </span>
                  <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    LAYER 1 OTC
                  </span>
                </div>
                <p className="text-[11px] text-[#8899B4]">
                  Post-Quantum Dark RFQ &amp; Atomic DvP
                </p>
              </div>
            </div>

            <div className="hidden h-6 w-px bg-[#1E2A40] lg:block" />

            {/* Live PQC Telemetry Pills */}
            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              <span className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0F1623] px-2 py-1 text-emerald-300">
                <Shield className="h-3 w-3" />
                ML-KEM-1024
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0F1623] px-2 py-1 text-cyan-300">
                <Cpu className="h-3 w-3" />
                ML-DSA-87
              </span>
              <span className="rounded border border-[#1E2A40] bg-[#0F1623] px-2 py-1 text-[#8899B4]">
                pqcVerify <strong className="text-[#E6EDF7]">0x0A01</strong>
              </span>
              <span className="rounded border border-[#1E2A40] bg-[#0F1623] px-2 py-1 text-[#8899B4]">
                pqcKeyStatus <strong className="text-[#E6EDF7]">0x0A02</strong>
              </span>
              <span className="rounded border border-[#1E2A40] bg-[#0F1623] px-2 py-1 text-emerald-300">
                Chain 9800 (Diana)
              </span>
            </div>
          </div>

          {/* Right: Relay Transport Badge + Demo Session + QoreX RainbowKit */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void connectToRelay()}
              title="Check / reconnect blind relay"
              className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1.5 font-mono text-[11px] transition ${
                relayMode === 'live'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-cyan-500/30 bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20'
              }`}
            >
              <Radio className="h-3 w-3" />
              {relayMode === 'live'
                ? `LIVE RELAY (${makers.length} Desks)`
                : `LOCAL PQC SANDBOX (${makers.length} Desks)`}
              <RefreshCw className="ml-0.5 h-3 w-3 opacity-70" />
            </button>

            {sessionMode !== 'qorex' && (
              <button
                type="button"
                onClick={() => setDemoEnabled((v) => !v)}
                className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold transition ${
                  demoEnabled
                    ? 'border border-sky-500/50 bg-sky-500/20 text-sky-200'
                    : 'bg-emerald-500 text-[#070B12] hover:bg-emerald-400'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                {demoEnabled ? 'Demo Taker Active' : '1-Click Demo Taker'}
              </button>
            )}

            <ConnectButton
              accountStatus="address"
              chainStatus="icon"
              showBalance={false}
            />
          </div>
        </div>
      </header>

      {/* Main Institutional Trading Grid */}
      <main className="mx-auto max-w-[1600px] px-4 py-5 sm:px-6">
        <div className="grid grid-cols-1 gap-5 xl:grid-cols-12">
          {/* Left Column: DarkVault & PQC Identity */}
          <div className="xl:col-span-4">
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
          <div className="flex flex-col gap-5 xl:col-span-8">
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
      <footer className="mt-6 border-t border-[#1E2A40] bg-[#0B0F17] py-3">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2 px-4 text-[11px] text-[#586984] sm:px-6">
          <span>
            <strong className="text-[#8899B4]">Honest Threat Model:</strong> RFQs &amp; losing
            quotes stay ML-KEM-1024 + X25519 encrypted off-chain; winning fills settle atomically via
            ML-DSA-87 (<code className="text-[#8899B4]">0x0A01</code>) with net deltas observable on
            Chain 9800 EVM.
          </span>
          <span className="font-mono text-[10px]">
            Desk {shortHex(DEFAULT_DESK_ADDRESS, 6, 4)} · Auditor KEM{' '}
            {shortHex(auditorIdentity.kemKeyHash, 6, 4)}
          </span>
        </div>
      </footer>
    </div>
  );
}
