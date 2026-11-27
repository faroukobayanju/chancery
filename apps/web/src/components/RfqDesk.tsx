'use client';

import { useEffect, useState } from 'react';
import { parseUnits, type Address, type Hex } from 'viem';
import {
  AlertTriangle,
  ArrowRightLeft,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Flame,
  GitMerge,
  KeyRound,
  Layers,
  Lock,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldCheck,
  Shuffle,
  Sparkles,
  Zap,
} from 'lucide-react';
import type {
  MakerDirectoryEntry,
  NettingCalculation,
  TokenSymbol,
  TrancheEscrowState,
} from '@qoredark/shared';
import {
  TOKEN_LIST,
  explorerTxUrl,
  generateFreshStealthAddress,
  getTokenByAddress,
  getTokenBySymbol,
  shortHex,
  type PqcKeyStatusInfo,
} from '../lib/qorechain';
import {
  computeTrancheSchedule,
  formatEffectivePrice,
  formatTokenAmount,
  generateRandomChunkBps,
  validateChunkBps,
  validateMinBlockInterval,
  type DecryptedDeskQuote,
  type NettedBatchQueueEntry,
  type OnchainRoomInfo,
  type SettledTradeReceipt,
  type SlashedBondReceipt,
} from '../lib/deskClient';

const QUICK_PAIRS: readonly { pay: TokenSymbol; receive: TokenSymbol; size: string }[] = [
  { pay: 'fETH', receive: 'fUSD', size: '10' },
  { pay: 'fBTC', receive: 'fUSD', size: '1' },
  { pay: 'QOR', receive: 'fUSD', size: '5000' },
  { pay: 'fUSD', receive: 'fETH', size: '32000' },
];

const DEFAULT_TRANCHE_PRESETS: Record<number, number[]> = {
  2: [5500, 4500],
  3: [3500, 4000, 2500],
  4: [2000, 3000, 2500, 2500],
  5: [1500, 2500, 2000, 2500, 1500],
};

export interface RfqDeskProps {
  sessionMode: 'qorex' | 'demo' | 'disconnected';
  activeAddress: Address | null;
  relayMode: 'live' | 'sandbox';
  makers: MakerDirectoryEntry[];
  selectedMakerAddresses: string[];
  onToggleMaker: (makerAddress: string) => void;
  roomId: bigint;
  onChangeRoom: (roomId: bigint) => void;
  roomEpoch: bigint;
  roomInfo: OnchainRoomInfo | null;
  auditorKemKeyHash: Hex;
  pqcStatus: PqcKeyStatusInfo | null;
  rankedQuotes: DecryptedDeskQuote[];
  consumedQuoteHashes: ReadonlySet<string>;
  selectedQuoteId: string | null;
  onSelectQuote: (id: string) => void;
  isSealingRfq: boolean;
  isSettling: boolean;
  isSlashing: boolean;
  releasingEscrowId: Hex | null;
  trancheEscrows: TrancheEscrowState[];
  currentBlockNumber: bigint;
  protocolFeeBps: number;
  lastSettledReceipt: SettledTradeReceipt | null;
  lastSlashReceipt: SlashedBondReceipt | null;
  vanguardPulled: boolean;
  deskError: string | null;
  onBroadcastRfq: (params: {
    takerTokenSymbol: TokenSymbol;
    makerTokenSymbol: TokenSymbol;
    takerAmountRaw: bigint;
  }) => Promise<void>;
  onExecuteAtomicDvp: (quoteEntry: DecryptedDeskQuote) => Promise<void>;
  onOpenTrancheEscrow: (
    quoteEntry: DecryptedDeskQuote,
    config: {
      chunkBps: number[];
      minBlockInterval: bigint;
      takerStealthRecipient: Address;
    },
  ) => Promise<void>;
  onReleaseTranche: (escrowId: Hex) => Promise<void>;
  onAdvanceDemoBlocks: (blocks: bigint) => void;
  onRefreshBlock: () => Promise<void>;
  nettingQueue: NettedBatchQueueEntry[];
  nettingCalculation: NettingCalculation | null;
  isStagingNettingSample: boolean;
  onQueueQuoteForNetting: (quoteEntry: DecryptedDeskQuote) => void;
  onOpenNettingDrawer: () => void;
  onStageOffsettingSample: () => Promise<void>;
  onSimulateRogueAndSlash: (params: {
    takerTokenSymbol: TokenSymbol;
    makerTokenSymbol: TokenSymbol;
    takerAmountRaw: bigint;
  }) => Promise<void>;
  onRestockVanguard: (makerTokenSymbol: TokenSymbol) => Promise<void>;
}

export function RfqDesk({
  sessionMode,
  activeAddress,
  relayMode,
  makers,
  selectedMakerAddresses,
  onToggleMaker,
  roomId,
  onChangeRoom,
  roomEpoch,
  roomInfo,
  auditorKemKeyHash,
  pqcStatus,
  rankedQuotes,
  consumedQuoteHashes,
  selectedQuoteId,
  onSelectQuote,
  isSealingRfq,
  isSettling,
  isSlashing,
  releasingEscrowId,
  trancheEscrows,
  currentBlockNumber,
  protocolFeeBps = 0,
  lastSettledReceipt,
  lastSlashReceipt,
  vanguardPulled,
  deskError,
  onBroadcastRfq,
  onExecuteAtomicDvp,
  onOpenTrancheEscrow,
  onReleaseTranche,
  onAdvanceDemoBlocks,
  onRefreshBlock,
  nettingQueue,
  nettingCalculation,
  isStagingNettingSample,
  onQueueQuoteForNetting,
  onOpenNettingDrawer,
  onStageOffsettingSample,
  onSimulateRogueAndSlash,
  onRestockVanguard,
}: RfqDeskProps) {
  const [takerTokenSymbol, setTakerTokenSymbol] = useState<TokenSymbol>('fETH');
  const [makerTokenSymbol, setMakerTokenSymbol] = useState<TokenSymbol>('fUSD');
  const [amountInput, setAmountInput] = useState<string>('10');
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));

  // Layer 2: Settlement Mode & Split-Tranche Stealth Escrow Config
  const [settlementMode, setSettlementMode] = useState<'instant' | 'tranche' | 'netted'>('instant');
  const [chunkBps, setChunkBps] = useState<number[]>([3500, 4000, 2500]);
  const [minBlockIntervalInput, setMinBlockIntervalInput] = useState<string>('2');
  const [takerStealthRecipient, setTakerStealthRecipient] = useState<string>('');
  const [generatedStealthKey, setGeneratedStealthKey] = useState<Hex | null>(null);
  const [revealStealthKey, setRevealStealthKey] = useState(false);
  const [copiedStealth, setCopiedStealth] = useState(false);
  const [copiedStealthKey, setCopiedStealthKey] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const selectedQuote =
    rankedQuotes.find((q) => q.id === selectedQuoteId) ?? rankedQuotes[0] ?? null;
  const selectedQuoteExpired = selectedQuote
    ? Number(selectedQuote.verified.quote.deadline) <= nowSec
    : false;

  const parseAmountSafe = (): bigint | null => {
    try {
      const cfg = getTokenBySymbol(takerTokenSymbol);
      const val = parseUnits(amountInput.trim() || '0', cfg.decimals);
      return val > 0n ? val : null;
    } catch {
      return null;
    }
  };

  const handleBroadcastClick = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = parseAmountSafe();
    if (!raw || takerTokenSymbol === makerTokenSymbol) return;
    await onBroadcastRfq({
      takerTokenSymbol,
      makerTokenSymbol,
      takerAmountRaw: raw,
    });
  };

  const handleRogueTestClick = async () => {
    const raw = parseAmountSafe() ?? parseUnits('10', getTokenBySymbol(takerTokenSymbol).decimals);
    await onSimulateRogueAndSlash({
      takerTokenSymbol,
      makerTokenSymbol,
      takerAmountRaw: raw,
    });
  };

  const handleSwapDirection = () => {
    setTakerTokenSymbol(makerTokenSymbol);
    setMakerTokenSymbol(takerTokenSymbol);
  };

  const sameTokenError = takerTokenSymbol === makerTokenSymbol;
  const parsedAmount = parseAmountSafe();

  const chunkValidation = validateChunkBps(chunkBps);
  const parsedInterval = (() => {
    const trimmed = minBlockIntervalInput.trim();
    if (!/^\d+$/.test(trimmed)) return 0n;
    return BigInt(trimmed);
  })();
  const intervalValidation = validateMinBlockInterval(parsedInterval);
  const validStealthAddr =
    /^0x[0-9a-fA-F]{40}$/.test(takerStealthRecipient.trim()) &&
    takerStealthRecipient.trim().toLowerCase() !== '0x0000000000000000000000000000000000000000';

  const chunkSum = chunkBps.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0);

  const previewSchedule = (() => {
    if (!selectedQuote || !chunkValidation.valid) return null;
    try {
      return computeTrancheSchedule(
        selectedQuote.verified.quote.makerAmount,
        selectedQuote.verified.quote.takerAmount,
        chunkBps,
        protocolFeeBps,
      );
    } catch {
      return null;
    }
  })();

  const handleSetTrancheCount = (count: number) => {
    setChunkBps([...(DEFAULT_TRANCHE_PRESETS[count] ?? [3500, 4000, 2500])]);
  };

  const handleRandomizeSplit = () => {
    setChunkBps(generateRandomChunkBps(chunkBps.length));
  };

  const handleUpdateChunkBps = (index: number, rawValue: string) => {
    const num = Number.parseInt(rawValue, 10);
    setChunkBps((prev) =>
      prev.map((val, i) => (i === index ? (Number.isFinite(num) && num >= 0 ? num : 0) : val)),
    );
  };

  const handleGenerateStealth = () => {
    const fresh = generateFreshStealthAddress();
    setTakerStealthRecipient(fresh.address);
    setGeneratedStealthKey(fresh.privateKey);
    setRevealStealthKey(false);
    setCopiedStealth(false);
    setCopiedStealthKey(false);
  };

  const handleCopyStealth = async () => {
    if (!takerStealthRecipient) return;
    try {
      await navigator.clipboard.writeText(takerStealthRecipient);
      setCopiedStealth(true);
      setTimeout(() => setCopiedStealth(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const handleCopyStealthKey = async () => {
    if (!generatedStealthKey) return;
    try {
      await navigator.clipboard.writeText(generatedStealthKey);
      setCopiedStealthKey(true);
      setTimeout(() => setCopiedStealthKey(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  return (
    <section className="rounded-lg border border-[#1E2A40] bg-[#0F1623] p-4 shadow-lg">
      {/* Header + Room Mode Toggle */}
      <div className="flex flex-col gap-3 border-b border-[#1E2A40] pb-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2">
            <Lock className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
              Sealed Bilateral Dark RFQ Desk
            </h2>
            <span
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[10px] font-semibold ${
                relayMode === 'live'
                  ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : 'border border-cyan-500/30 bg-cyan-500/10 text-cyan-300'
              }`}
            >
              <Radio className="h-2.5 w-2.5" />
              {relayMode === 'live' ? 'LIVE RELAY' : 'LOCAL PQC SANDBOX'}
            </span>
          </div>
          <p className="mt-1 text-xs text-[#8899B4]">
            RFQs seal to selected Makers via hybrid ML-KEM-1024 + X25519. Competing quotes stay
            cryptographically blind forever.
          </p>
        </div>

        {/* Room Toggle */}
        <div className="flex flex-wrap gap-1.5 rounded-md border border-[#1E2A40] bg-[#0B0F17] p-1">
          <button
            type="button"
            onClick={() => onChangeRoom(0n)}
            className={`rounded px-3 py-1.5 text-xs font-medium transition ${
              roomId === 0n
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                : 'text-[#8899B4] hover:text-[#E6EDF7] border border-transparent'
            }`}
          >
            Open Dark Desk — Room 0
          </button>
          <button
            type="button"
            onClick={() => onChangeRoom(1n)}
            className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition ${
              roomId === 1n
                ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                : 'text-[#8899B4] hover:text-[#E6EDF7] border border-transparent'
            }`}
          >
            <Shield className="h-3.5 w-3.5" />
            Institutional RWA Room — Room 1
          </button>
        </div>
      </div>

      {/* Institutional Room 1 Telemetry Strip */}
      {roomId === 1n && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded border border-cyan-500/25 bg-cyan-500/5 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-cyan-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              RWA GATING ACTIVE
            </span>
            <span className="font-mono text-[11px] text-[#8899B4]">
              roomEpoch: <strong className="text-[#E6EDF7]">{roomEpoch.toString()}</strong>
            </span>
            <span className="font-mono text-[11px] text-[#8899B4]">
              Auditor KEM:{' '}
              <strong className="text-cyan-300">{shortHex(auditorKemKeyHash, 6, 4)}</strong>
            </span>
            <span className="font-mono text-[11px] text-[#8899B4]">
              pqcKeyStatus(0x0A02):{' '}
              <strong className={pqcStatus?.registered ? 'text-emerald-300' : 'text-amber-300'}>
                {pqcStatus?.registered ? 'READY' : 'SANDBOX / UNREGISTERED'}
              </strong>
            </span>
          </div>
          {roomInfo && (
            <span className="font-mono text-[10px] text-[#8899B4]">
              on-chain member: {roomInfo.takerIsMember ? 'ALLOWLISTED' : 'NOT ON ALLOWLIST'}
            </span>
          )}
        </div>
      )}

      {/* RFQ Composition Form */}
      <form onSubmit={handleBroadcastClick} className="mt-4 space-y-4">
        {/* Quick Pair Presets */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8899B4]">
            1. Configure Confidential Block RFQ
          </span>
          <div className="flex flex-wrap gap-1.5">
            {QUICK_PAIRS.map((preset) => (
              <button
                key={`${preset.pay}-${preset.receive}`}
                type="button"
                onClick={() => {
                  setTakerTokenSymbol(preset.pay);
                  setMakerTokenSymbol(preset.receive);
                  setAmountInput(preset.size);
                }}
                className="rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-1 font-mono text-[10px] text-[#8899B4] hover:border-emerald-500/40 hover:text-emerald-300"
              >
                {preset.size} {preset.pay} → {preset.receive}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
          {/* Pay Token & Block Size */}
          <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-3 md:col-span-6">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#586984]">
              <span>You Pay (Taker Size)</span>
              <span className="font-mono">{getTokenBySymbol(takerTokenSymbol).name}</span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <select
                aria-label="Pay Token"
                value={takerTokenSymbol}
                onChange={(e) => setTakerTokenSymbol(e.target.value as TokenSymbol)}
                className="w-28 rounded border border-[#1E2A40] bg-[#0F1623] px-2.5 py-2 font-mono text-xs font-semibold text-[#E6EDF7] focus:border-emerald-500 focus:outline-none"
              >
                {TOKEN_LIST.map((t) => (
                  <option key={t.symbol} value={t.symbol}>
                    {t.symbol}
                  </option>
                ))}
              </select>
              <input
                type="text"
                value={amountInput}
                onChange={(e) => setAmountInput(e.target.value)}
                placeholder="Block size"
                className="min-w-0 flex-1 rounded border border-[#1E2A40] bg-[#0F1623] px-3 py-2 font-mono text-sm font-semibold text-[#E6EDF7] tabular-nums focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Swap Direction Button */}
          <div className="flex items-center justify-center md:col-span-1">
            <button
              type="button"
              onClick={handleSwapDirection}
              title="Swap trade direction"
              className="rounded-full border border-[#1E2A40] bg-[#0B0F17] p-2 text-[#8899B4] transition hover:border-emerald-500/40 hover:text-emerald-300"
            >
              <ArrowRightLeft className="h-4 w-4" />
            </button>
          </div>

          {/* Receive Token */}
          <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-3 md:col-span-5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#586984]">
              <span>You Receive (Quote Asset)</span>
              <span className="font-mono">{getTokenBySymbol(makerTokenSymbol).name}</span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <select
                aria-label="Receive Token"
                value={makerTokenSymbol}
                onChange={(e) => setMakerTokenSymbol(e.target.value as TokenSymbol)}
                className="w-28 rounded border border-[#1E2A40] bg-[#0F1623] px-2.5 py-2 font-mono text-xs font-semibold text-[#E6EDF7] focus:border-emerald-500 focus:outline-none"
              >
                {TOKEN_LIST.map((t) => (
                  <option key={t.symbol} value={t.symbol}>
                    {t.symbol}
                  </option>
                ))}
              </select>
              <div className="flex-1 rounded border border-[#1E2A40]/60 bg-[#0F1623]/60 px-3 py-2 font-mono text-xs text-[#8899B4]">
                Competitive sealed bids
              </div>
            </div>
          </div>
        </div>

        {sameTokenError && (
          <p className="text-xs text-red-400">
            Pay token and receive token must differ.
          </p>
        )}

        {/* Invited Maker Recipients */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8899B4]">
              2. Select Invited Maker Desks (Multi-Recipient ML-KEM-1024 Keys)
            </span>
            <span className="font-mono text-[11px] text-[#586984]">
              {selectedMakerAddresses.length} / {makers.length} selected
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            {makers.map((maker) => {
              const lower = maker.makerAddress.toLowerCase();
              const isChecked = selectedMakerAddresses.includes(lower);
              const supportsRoom =
                maker.supportedRoomIds.length === 0 ||
                maker.supportedRoomIds.includes(roomId.toString());
              const isVanguardPulled =
                maker.deskName.toLowerCase().includes('vanguard') && vanguardPulled;

              return (
                <label
                  key={maker.makerAddress}
                  className={`flex cursor-pointer flex-col justify-between rounded border p-2.5 transition ${
                    isChecked
                      ? 'border-emerald-500/50 bg-emerald-500/10'
                      : 'border-[#1E2A40] bg-[#0B0F17] hover:border-[#2C3D5B]'
                  } ${!supportsRoom ? 'opacity-50' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => onToggleMaker(lower)}
                        className="h-3.5 w-3.5 rounded border-[#2C3D5B] bg-[#070B12] accent-emerald-500"
                      />
                      <span className="text-xs font-semibold text-[#E6EDF7]">
                        {maker.deskName}
                      </span>
                    </div>
                    {isVanguardPulled && (
                      <span className="rounded bg-red-500/20 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-red-300">
                        PULLED
                      </span>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-1 font-mono text-[10px] text-[#8899B4]">
                    <span className="rounded bg-[#070B12] px-1.5 py-0.5 text-cyan-300">
                      KEM {shortHex(maker.kemKeyHash, 5, 4)}
                    </span>
                    <span>
                      {maker.maxNotionalUsd
                        ? `≤$${(maker.maxNotionalUsd / 1000).toLocaleString()}k`
                        : 'Open Cap'}
                    </span>
                  </div>
                </label>
              );
            })}
          </div>
        </div>

        {/* Broadcast CTA */}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <button
            type="submit"
            disabled={
              isSealingRfq ||
              !activeAddress ||
              sameTokenError ||
              !parsedAmount ||
              selectedMakerAddresses.length === 0
            }
            className="inline-flex flex-1 items-center justify-center gap-2 rounded bg-emerald-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-[#070B12] shadow transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Lock className="h-3.5 w-3.5" />
            {isSealingRfq
              ? 'Sealing ML-KEM-1024 Envelope & Awaiting Blind Quotes...'
              : 'Seal & Broadcast Dark RFQ (ML-KEM-1024)'}
          </button>

          <button
            type="button"
            disabled={isSlashing || !activeAddress || sameTokenError || vanguardPulled}
            onClick={handleRogueTestClick}
            className="inline-flex items-center justify-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Flame className="h-3.5 w-3.5 text-amber-400" />
            {isSlashing
              ? 'Slashing Bond...'
              : vanguardPulled
                ? 'Vanguard Pulled & Slashed'
                : 'Test Rogue Maker Pull → Slash Bond'}
          </button>
        </div>

        {!activeAddress && (
          <p className="text-xs text-amber-300">
            Activate the 1-Click Demo Taker Session or connect QoreX Wallet to seal and broadcast RFQs.
          </p>
        )}
      </form>

      {deskError && (
        <div className="mt-3 flex items-start gap-2 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
          <span>{deskError}</span>
        </div>
      )}

      {/* Live Decrypted Quotes Ladder */}
      <div className="mt-5 border-t border-[#1E2A40] pt-4">
        <div className="mb-2.5 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
              3. Decrypted Blind Quotes ({rankedQuotes.length})
            </h3>
            <span className="font-mono text-[10px] text-emerald-300">
              RANKED BY BEST EFFECTIVE PRICE
            </span>
          </div>
          {sessionMode === 'demo' && (
            <span className="font-mono text-[10px] text-sky-300">
              DEMO SIGNER ACTIVE
            </span>
          )}
        </div>

        {rankedQuotes.length === 0 ? (
          <div className="rounded border border-dashed border-[#1E2A40] bg-[#0B0F17] p-5 text-center text-xs text-[#586984]">
            Broadcast a sealed RFQ above to receive ML-DSA-87 signed, ML-KEM-1024 sealed blind
            quotes from competing desks.
          </div>
        ) : (
          <div className="space-y-2">
            {rankedQuotes.map((entry, idx) => {
              const q = entry.verified.quote;
              const makerCfg = getTokenByAddress(q.makerToken);
              const takerCfg = getTokenByAddress(q.takerToken);
              const makerDec = makerCfg?.decimals ?? 18;
              const takerDec = takerCfg?.decimals ?? 18;
              const effPrice = formatEffectivePrice(
                q.makerAmount,
                makerDec,
                q.takerAmount,
                takerDec,
                4,
              );
              const ttlRemaining = Math.max(0, Number(q.deadline) - nowSec);
              const isExpired = Number(q.deadline) <= nowSec;
              const isBest = idx === 0;
              const isSelected = selectedQuote?.id === entry.id;
              const isConsumed = consumedQuoteHashes.has(
                entry.verified.quoteHash.toLowerCase(),
              );

              return (
                <div
                  key={entry.id}
                  onClick={() => onSelectQuote(entry.id)}
                  className={`cursor-pointer rounded border p-3 transition ${
                    isConsumed || isExpired
                      ? 'border-slate-700/80 bg-[#0B0F17]/70 opacity-70'
                      : isSelected
                        ? 'border-emerald-500/60 bg-emerald-500/10'
                        : 'border-[#1E2A40] bg-[#0B0F17] hover:border-[#2C3D5B]'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      {isBest && (
                        <span className="rounded bg-emerald-500 px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#070B12]">
                          #1 BEST
                        </span>
                      )}
                      {isConsumed && (
                        <span className="rounded bg-slate-700 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-200">
                          CONSUMED
                        </span>
                      )}
                      {!isConsumed && isExpired && (
                        <span className="rounded bg-red-500/20 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-red-300">
                          EXPIRED
                        </span>
                      )}
                      <span className="text-xs font-semibold text-[#E6EDF7]">
                        {entry.deskName}
                      </span>
                      <span className="font-mono text-[10px] text-[#586984]">
                        {shortHex(q.maker, 5, 4)}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
                        <CheckCircle2 className="h-2.5 w-2.5" />
                        ML-DSA-87
                      </span>
                      <span className="rounded border border-[#1E2A40] bg-[#0F1623] px-1.5 py-0.5 font-mono text-[10px] text-cyan-300">
                        invGrp #{q.inventoryGroupId.toString()}
                      </span>
                    </div>

                    <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
                      <span className="inline-flex items-center gap-1 text-[11px] text-[#8899B4]">
                        <Clock className="h-3 w-3 text-amber-400" />
                        <span className={ttlRemaining <= 20 ? 'text-red-400' : 'text-[#E6EDF7]'}>
                          {ttlRemaining}s
                        </span>
                      </span>
                      <span className="text-sm font-bold text-emerald-300">
                        {effPrice}{' '}
                        <span className="text-[10px] font-normal text-[#8899B4]">
                          {makerCfg?.symbol ?? 'TOK'}/{takerCfg?.symbol ?? 'TOK'}
                        </span>
                      </span>
                    </div>
                  </div>

                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[#1E2A40]/60 pt-2 font-mono text-[11px] tabular-nums text-[#8899B4]">
                    <span>
                      Receive:{' '}
                      <strong className="text-[#E6EDF7]">
                        {formatTokenAmount(q.makerAmount, makerDec, 4)} {makerCfg?.symbol ?? ''}
                      </strong>{' '}
                      for{' '}
                      <strong className="text-[#E6EDF7]">
                        {formatTokenAmount(q.takerAmount, takerDec, 4)} {takerCfg?.symbol ?? ''}
                      </strong>
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-[#586984]">
                        qHash {shortHex(entry.verified.quoteHash, 6, 4)}
                      </span>
                      {(() => {
                        const qHashLower = entry.verified.quoteHash.toLowerCase();
                        const alreadyQueued = nettingQueue.some(
                          (item) => item.quoteEntry.verified.quoteHash.toLowerCase() === qHashLower,
                        );
                        const firstQueued = nettingQueue[0]?.quoteEntry.verified.quote;
                        const compatible =
                          !firstQueued ||
                          (firstQueued.maker.toLowerCase() === q.maker.toLowerCase() &&
                            firstQueued.roomId === q.roomId &&
                            firstQueued.roomEpoch === q.roomEpoch);

                        return (
                          <button
                            type="button"
                            disabled={isConsumed || isExpired || alreadyQueued || !compatible}
                            onClick={(e) => {
                              e.stopPropagation();
                              onQueueQuoteForNetting(entry);
                            }}
                            title={
                              isExpired
                                ? 'Quote expired — broadcast a fresh RFQ'
                                : alreadyQueued
                                  ? 'Already queued in Netted Batch'
                                  : !compatible
                                    ? 'Same Maker & Room required for bilateral netting'
                                    : 'Add quote to bilateral Netted Batch'
                            }
                            className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-semibold transition ${
                              alreadyQueued
                                ? 'border-cyan-500/40 bg-cyan-500/15 text-cyan-200'
                                : 'border-[#1E2A40] bg-[#0F1623] text-[#8899B4] hover:border-cyan-500/40 hover:text-cyan-200 disabled:cursor-not-allowed disabled:opacity-40'
                            }`}
                          >
                            {alreadyQueued ? (
                              <>
                                <Check className="h-2.5 w-2.5" />
                                Queued
                              </>
                            ) : (
                              <>
                                <Plus className="h-2.5 w-2.5" />
                                Queue
                              </>
                            )}
                          </button>
                        );
                      })()}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {(selectedQuote || activeAddress) && (
          <div className="mt-3 space-y-3 rounded border border-[#1E2A40] bg-[#0B0F17] p-3">
                {/* Settlement Mode Selector */}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
                      4. Settlement Mode
                    </div>
                    <p className="text-[11px] text-[#8899B4]">
                      Choose atomic DvP, time-spaced stealth tranches, or dual-signed netted epoch
                      clearing.
                    </p>
                  </div>

                  <div className="flex flex-wrap gap-1.5 rounded-md border border-[#1E2A40] bg-[#070B12] p-1">
                    <button
                      type="button"
                      onClick={() => setSettlementMode('instant')}
                      className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition ${
                        settlementMode === 'instant'
                          ? 'border border-cyan-500/40 bg-cyan-500/20 text-cyan-200'
                          : 'border border-transparent text-[#8899B4] hover:text-[#E6EDF7]'
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5" />
                      Instant DvP
                    </button>
                    <button
                      type="button"
                      onClick={() => setSettlementMode('tranche')}
                      className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition ${
                        settlementMode === 'tranche'
                          ? 'border border-emerald-500/40 bg-emerald-500/20 text-emerald-200'
                          : 'border border-transparent text-[#8899B4] hover:text-[#E6EDF7]'
                      }`}
                    >
                      <Layers className="h-3.5 w-3.5" />
                      Split Tranche
                    </button>
                    <button
                      type="button"
                      onClick={() => setSettlementMode('netted')}
                      className={`inline-flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-medium transition ${
                        settlementMode === 'netted'
                          ? 'border border-purple-500/40 bg-purple-500/20 text-purple-200'
                          : 'border border-transparent text-[#8899B4] hover:text-[#E6EDF7]'
                      }`}
                    >
                      <GitMerge className="h-3.5 w-3.5" />
                      Netted Batch
                      {nettingQueue.length > 0 && (
                        <span className="rounded bg-purple-500/30 px-1.5 py-0.5 font-mono text-[10px] font-bold text-purple-100">
                          {nettingQueue.length}
                        </span>
                      )}
                    </button>
                  </div>
                </div>

                {settlementMode === 'instant' ? (
                  selectedQuote ? (
                    <div className="space-y-1.5">
                      <button
                        type="button"
                        disabled={
                          isSettling ||
                          selectedQuoteExpired ||
                          consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                        }
                        onClick={() => onExecuteAtomicDvp(selectedQuote)}
                        className="inline-flex w-full items-center justify-center gap-2 rounded bg-cyan-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-[#070B12] shadow transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        <Zap className="h-4 w-4" />
                        {isSettling
                          ? 'Anchoring Audit Bundle & Executing Atomic DvP...'
                          : consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                            ? `Quote Consumed (${selectedQuote.deskName})`
                            : selectedQuoteExpired
                              ? `Quote Expired (${selectedQuote.deskName})`
                              : `Execute Atomic DvP with ${selectedQuote.deskName}`}
                      </button>
                      {selectedQuoteExpired && (
                        <p className="text-[11px] text-amber-300">
                          Selected quote TTL expired — broadcast a fresh RFQ above before settling.
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="border-t border-[#1E2A40] pt-3 text-xs text-[#8899B4]">
                      Broadcast a sealed RFQ above and select a quote to execute Instant DvP, or
                      switch to{' '}
                      <button
                        type="button"
                        onClick={() => setSettlementMode('netted')}
                        className="font-semibold text-purple-300 underline"
                      >
                        Netted Batch
                      </button>{' '}
                      to stage multi-fill epoch netting.
                    </p>
                  )
                ) : settlementMode === 'netted' ? (
                  <div className="space-y-3 border-t border-[#1E2A40] pt-3">
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#1E2A40] bg-[#0F1623] p-3 text-xs">
                      <div className="space-y-0.5">
                        <div className="font-semibold text-[#E6EDF7]">
                          Bilateral Multi-Fill Netted Epoch Queue ({nettingQueue.length} / 64)
                        </div>
                        <p className="font-mono text-[11px] text-[#8899B4]">
                          {nettingCalculation
                            ? `${nettingCalculation.fillCount} fills (${nettingCalculation.grossLegCount} gross legs) → ${nettingCalculation.netDeltaCount} net delta${nettingCalculation.netDeltaCount === 1 ? '' : 's'} · 0 fill prices in calldata`
                            : 'Queue 2+ quotes from the same Maker (e.g. opposite-direction RFQs) or stage 3 offsetting fills.'}
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {selectedQuote && (
                          <button
                            type="button"
                            disabled={
                              selectedQuoteExpired ||
                              consumedQuoteHashes.has(
                                selectedQuote.verified.quoteHash.toLowerCase(),
                              ) ||
                              nettingQueue.some(
                                (item) =>
                                  item.quoteEntry.verified.quoteHash.toLowerCase() ===
                                  selectedQuote.verified.quoteHash.toLowerCase(),
                              )
                            }
                            onClick={() => onQueueQuoteForNetting(selectedQuote)}
                            className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1.5 font-mono text-[11px] text-cyan-200 hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <Plus className="h-3.5 w-3.5" />
                            {selectedQuoteExpired ? 'Selected Quote Expired' : 'Queue Selected Quote'}
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={!activeAddress || isStagingNettingSample}
                          onClick={() => void onStageOffsettingSample()}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          <Sparkles className="h-3.5 w-3.5" />
                          {isStagingNettingSample
                            ? 'Staging 3 Fills...'
                            : 'Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)'}
                        </button>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={onOpenNettingDrawer}
                      className="inline-flex w-full items-center justify-center gap-2 rounded bg-purple-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-white shadow transition hover:bg-purple-400"
                    >
                      <GitMerge className="h-4 w-4" />
                      Open Netted Epoch Clearing Drawer ({nettingQueue.length} Queued)
                    </button>
                  </div>
                ) : selectedQuote ? (
                  <div className="space-y-3 border-t border-[#1E2A40] pt-3">
                    {/* Tranche Count + Randomize */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-[#8899B4]">
                          Tranches (2–5)
                        </span>
                        <div className="flex gap-1">
                          {[2, 3, 4, 5].map((cnt) => (
                            <button
                              key={cnt}
                              type="button"
                              onClick={() => handleSetTrancheCount(cnt)}
                              className={`rounded border px-2 py-0.5 font-mono text-[11px] transition ${
                                chunkBps.length === cnt
                                  ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                                  : 'border-[#1E2A40] bg-[#0F1623] text-[#8899B4] hover:text-[#E6EDF7]'
                              }`}
                            >
                              {cnt}x
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-2">
                        <span
                          className={`font-mono text-[11px] ${
                            chunkValidation.valid ? 'text-emerald-300' : 'text-red-400'
                          }`}
                        >
                          Sum: {chunkSum.toLocaleString()} / 10,000 bps (
                          {(chunkSum / 100).toFixed(2)}%)
                        </span>
                        <button
                          type="button"
                          onClick={handleRandomizeSplit}
                          className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] text-emerald-300 hover:bg-emerald-500/20"
                        >
                          <Shuffle className="h-3 w-3" />
                          Randomize Split
                        </button>
                      </div>
                    </div>

                    {/* Per-Chunk Basis Point Inputs & Amount Preview */}
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:grid-cols-5">
                      {chunkBps.map((bps, idx) => {
                        const selQ = selectedQuote.verified.quote;
                        const makerCfg = getTokenByAddress(selQ.makerToken);
                        const takerCfg = getTokenByAddress(selQ.takerToken);
                        return (
                          <div
                            key={idx}
                            className="rounded border border-[#1E2A40] bg-[#0F1623] p-2"
                          >
                            <div className="flex items-center justify-between font-mono text-[10px] text-[#8899B4]">
                              <span>Chunk #{idx + 1}</span>
                              <span className="text-emerald-300">
                                {(bps / 100).toFixed(1)}%
                              </span>
                            </div>
                            <input
                              type="number"
                              min={1}
                              max={9999}
                              aria-label={`Chunk ${idx + 1} bps`}
                              value={bps}
                              onChange={(e) => handleUpdateChunkBps(idx, e.target.value)}
                              className="mt-1 w-full rounded border border-[#1E2A40] bg-[#070B12] px-2 py-1 font-mono text-xs text-[#E6EDF7] focus:border-emerald-500 focus:outline-none"
                            />
                            {previewSchedule && (
                              <div className="mt-1 space-y-0.5 font-mono text-[10px] tabular-nums text-[#8899B4]">
                                <div className="truncate text-emerald-300">
                                  +
                                  {formatTokenAmount(
                                    previewSchedule.makerChunks[idx],
                                    makerCfg?.decimals ?? 18,
                                    3,
                                  )}{' '}
                                  {makerCfg?.symbol ?? ''}
                                </div>
                                <div className="truncate text-[#586984]">
                                  -
                                  {formatTokenAmount(
                                    previewSchedule.takerChunks[idx],
                                    takerCfg?.decimals ?? 18,
                                    3,
                                  )}{' '}
                                  {takerCfg?.symbol ?? ''}
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {!chunkValidation.valid && (
                      <p className="font-mono text-[11px] text-red-400">
                        {chunkValidation.reason}
                      </p>
                    )}

                    {/* Block Interval & Stealth Recipients */}
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                      <div className="rounded border border-[#1E2A40] bg-[#0F1623] p-2.5 md:col-span-4">
                        <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#8899B4]">
                          <span>Min Block Interval</span>
                          <span className="font-mono text-[#586984]">1–1000 blks</span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1.5">
                          <input
                            type="number"
                            min={1}
                            max={1000}
                            aria-label="Min Block Interval"
                            value={minBlockIntervalInput}
                            onChange={(e) => setMinBlockIntervalInput(e.target.value)}
                            className="w-20 rounded border border-[#1E2A40] bg-[#070B12] px-2 py-1 font-mono text-xs text-[#E6EDF7] focus:border-emerald-500 focus:outline-none"
                          />
                          <div className="flex flex-wrap gap-1">
                            {['1', '2', '5', '10'].map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => setMinBlockIntervalInput(preset)}
                                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                                  minBlockIntervalInput === preset
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                    : 'border-[#1E2A40] bg-[#070B12] text-[#8899B4]'
                                }`}
                              >
                                {preset}b
                              </button>
                            ))}
                          </div>
                        </div>
                        {!intervalValidation.valid && (
                          <p className="mt-1 font-mono text-[10px] text-red-400">
                            {intervalValidation.reason}
                          </p>
                        )}
                      </div>

                      <div className="rounded border border-[#1E2A40] bg-[#0F1623] p-2.5 md:col-span-8">
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] uppercase tracking-wider text-[#8899B4]">
                          <span>Taker Stealth Recipient (Receives Maker Chunks)</span>
                          <span className="font-mono text-[#586984]">
                            Maker proceeds → {shortHex(selectedQuote.verified.quote.maker, 5, 4)} (authorized)
                          </span>
                        </div>
                        <div className="mt-1.5 flex items-center gap-1.5">
                          <input
                            type="text"
                            value={takerStealthRecipient}
                            onChange={(e) => {
                              setTakerStealthRecipient(e.target.value);
                              setGeneratedStealthKey(null);
                              setRevealStealthKey(false);
                              setCopiedStealthKey(false);
                            }}
                            placeholder="0x... Fresh Stealth Recipient Address"
                            className="min-w-0 flex-1 rounded border border-[#1E2A40] bg-[#070B12] px-2.5 py-1.5 font-mono text-[11px] text-[#E6EDF7] placeholder:text-[#586984] focus:border-emerald-500 focus:outline-none"
                          />
                          <button
                            type="button"
                            onClick={handleGenerateStealth}
                            className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[11px] text-emerald-300 hover:bg-emerald-500/20"
                          >
                            <KeyRound className="h-3 w-3" />
                            Fresh Stealth Address
                          </button>
                          {takerStealthRecipient && (
                            <button
                              type="button"
                              onClick={handleCopyStealth}
                              title="Copy stealth recipient address"
                              className="rounded border border-[#1E2A40] bg-[#070B12] p-1.5 text-[#8899B4] hover:text-[#E6EDF7]"
                            >
                              {copiedStealth ? (
                                <Check className="h-3.5 w-3.5 text-emerald-400" />
                              ) : (
                                <Copy className="h-3.5 w-3.5" />
                              )}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>

                    {generatedStealthKey && (
                      <div className="space-y-1.5 rounded border border-amber-500/35 bg-amber-500/5 p-2.5 font-mono text-[10px] text-amber-200">
                        <div className="flex flex-wrap items-center justify-between gap-1.5">
                          <span className="text-emerald-300">
                            Ephemeral Stealth Tranche Key (RAM only)
                          </span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setRevealStealthKey((v) => !v)}
                              className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-0.5 text-[10px] text-[#E6EDF7] hover:border-emerald-500/40"
                            >
                              {revealStealthKey ? (
                                <>
                                  <EyeOff className="h-3 w-3" />
                                  Hide
                                </>
                              ) : (
                                <>
                                  <Eye className="h-3 w-3" />
                                  Reveal Key
                                </>
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={handleCopyStealthKey}
                              className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-[#0B0F17] px-2 py-0.5 text-[10px] text-emerald-200 hover:bg-emerald-500/15"
                            >
                              {copiedStealthKey ? (
                                <>
                                  <Check className="h-3 w-3 text-emerald-400" />
                                  Copied
                                </>
                              ) : (
                                <>
                                  <Copy className="h-3 w-3" />
                                  Copy Key
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                        <div className="break-all rounded bg-[#070B12] px-2 py-1 text-[#E6EDF7]">
                          {revealStealthKey
                            ? generatedStealthKey
                            : `${generatedStealthKey.slice(0, 10)}${'•'.repeat(48)}${generatedStealthKey.slice(-6)}`}
                        </div>
                        <p className="font-sans text-[10px] text-amber-300/90">
                          Save this private key before opening the Tranche Escrow — it exists only
                          in browser RAM and controls the released stealth funds.
                        </p>
                      </div>
                    )}

                    <button
                      type="button"
                      disabled={
                        isSettling ||
                        selectedQuoteExpired ||
                        consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase()) ||
                        !chunkValidation.valid ||
                        !intervalValidation.valid ||
                        !validStealthAddr
                      }
                      onClick={() =>
                        onOpenTrancheEscrow(selectedQuote, {
                          chunkBps,
                          minBlockInterval: parsedInterval,
                          takerStealthRecipient: takerStealthRecipient.trim() as Address,
                        })
                      }
                      className="inline-flex w-full items-center justify-center gap-2 rounded bg-emerald-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-[#070B12] shadow transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Layers className="h-4 w-4" />
                      {isSettling
                        ? 'Anchoring Audit Bundle & Opening Tranche Escrow...'
                        : consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                          ? `Quote Consumed (${selectedQuote.deskName})`
                          : selectedQuoteExpired
                            ? `Quote Expired (${selectedQuote.deskName})`
                            : !validStealthAddr
                              ? 'Enter or Generate Fresh Stealth Address to Open Escrow'
                              : `Open Split-Tranche Escrow (${chunkBps.length} Chunks) with ${selectedQuote.deskName}`}
                    </button>
                    {selectedQuoteExpired && (
                      <p className="text-[11px] text-amber-300">
                        Selected quote TTL expired — broadcast a fresh RFQ above before opening an escrow.
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="border-t border-[#1E2A40] pt-3 text-xs text-[#8899B4]">
                    Broadcast a sealed RFQ above and select a quote to configure Instant DvP or
                    Split-Tranche Escrow, or switch to{' '}
                    <button
                      type="button"
                      onClick={() => setSettlementMode('netted')}
                      className="font-semibold text-purple-300 underline"
                    >
                      Netted Batch
                    </button>{' '}
                    to stage multi-fill epoch netting.
                  </p>
                )}
              </div>
        )}
      </div>

      {/* Active Split-Tranche Stealth Escrow Schedule Panel */}
      {trancheEscrows.length > 0 && (
        <div className="mt-5 border-t border-[#1E2A40] pt-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-emerald-400" />
              <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
                Split-Tranche Stealth Escrow Schedule ({trancheEscrows.length})
              </h3>
            </div>
            <div className="flex items-center gap-2 font-mono text-[10px] text-[#8899B4]">
              <span>Block #{currentBlockNumber.toString()}</span>
              <button
                type="button"
                onClick={() => void onRefreshBlock()}
                title="Refresh block height & escrow status"
                className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-0.5 text-[#8899B4] hover:text-[#E6EDF7]"
              >
                <RefreshCw className="h-2.5 w-2.5" />
                Sync
              </button>
            </div>
          </div>

          {trancheEscrows.map((escrow) => {
            const total = escrow.makerChunks.length;
            const completed = escrow.releasedCount >= total;
            const nextUnlockBlock = escrow.lastReleaseBlock + escrow.minBlockInterval;
            const remainingBlocks =
              currentBlockNumber >= nextUnlockBlock ? 0n : nextUnlockBlock - currentBlockNumber;
            const makerCfg = getTokenByAddress(escrow.makerToken);
            const takerCfg = getTokenByAddress(escrow.takerToken);
            const makerDec = makerCfg?.decimals ?? 18;
            const takerDec = takerCfg?.decimals ?? 18;
            const makerSym = makerCfg?.symbol ?? 'TOK';
            const takerSym = takerCfg?.symbol ?? 'TOK';
            const releasedMakerTotal = escrow.makerChunks
              .slice(0, escrow.releasedCount)
              .reduce((a, b) => a + b, 0n);

            return (
              <div
                key={escrow.escrowId}
                className={`rounded border p-3.5 ${
                  completed
                    ? 'border-emerald-500/40 bg-emerald-500/5'
                    : 'border-cyan-500/35 bg-[#0B0F17]'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2A40] pb-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded px-2 py-0.5 font-mono text-[10px] font-bold ${
                        completed
                          ? 'bg-emerald-500 text-[#070B12]'
                          : 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/40'
                      }`}
                    >
                      {escrow.releasedCount}/{total} {completed ? 'COMPLETED' : 'RELEASED'}
                    </span>
                    <span className="text-xs font-semibold text-[#E6EDF7]">
                      {escrow.deskName ?? 'Maker Desk'}
                    </span>
                    <span className="font-mono text-[10px] text-[#8899B4]">
                      escrow {shortHex(escrow.escrowId, 6, 4)}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 font-mono text-[10px]">
                    <span
                      className={`rounded px-1.5 py-0.5 ${
                        escrow.mode === 'onchain'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-sky-500/15 text-sky-300'
                      }`}
                    >
                      {escrow.mode === 'onchain' ? 'CHAIN 9800' : 'SANDBOX ESCROW'}
                    </span>
                    {escrow.openTxHash && (
                      <a
                        href={explorerTxUrl(escrow.openTxHash)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-emerald-300 underline"
                      >
                        open tx
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    )}
                  </div>
                </div>

                {/* Stealth Address & Totals Telemetry */}
                <div className="mt-2.5 grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-3">
                  <div className="rounded border border-[#1E2A40] bg-[#0F1623] p-2">
                    <div className="text-[10px] text-[#586984]">Taker Stealth Recipient</div>
                    <div className="mt-0.5 truncate text-emerald-300">
                      {shortHex(escrow.takerStealthRecipient, 8, 6)}
                    </div>
                  </div>
                  <div className="rounded border border-[#1E2A40] bg-[#0F1623] p-2">
                    <div className="text-[10px] text-[#586984]">Delivered to Stealth</div>
                    <div className="mt-0.5 text-[#E6EDF7] tabular-nums">
                      {formatTokenAmount(releasedMakerTotal, makerDec, 4)} /{' '}
                      {formatTokenAmount(escrow.netMakerAmount, makerDec, 4)} {makerSym}
                    </div>
                  </div>
                  <div className="rounded border border-[#1E2A40] bg-[#0F1623] p-2">
                    <div className="text-[10px] text-[#586984]">Block Interval Guard</div>
                    <div className="mt-0.5 text-cyan-300 tabular-nums">
                      {completed
                        ? 'All tranches delivered (0 dust)'
                        : remainingBlocks === 0n
                          ? `Ready! (#${currentBlockNumber.toString()} ≥ #${nextUnlockBlock.toString()})`
                          : `Wait ${remainingBlocks.toString()} blk(s) (#${nextUnlockBlock.toString()})`}
                    </div>
                  </div>
                </div>

                {/* Per-Chunk Breakdown */}
                <div className="mt-2.5 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-5">
                  {escrow.makerChunks.map((mChunk, idx) => {
                    const tChunk = escrow.takerChunks[idx] ?? 0n;
                    const isReleased = idx < escrow.releasedCount;
                    const isNextReady =
                      !isReleased && idx === escrow.releasedCount && remainingBlocks === 0n;
                    const relTxHash = escrow.releaseTxHashes[idx];
                    const weightPct = escrow.chunkBps[idx]
                      ? `${(escrow.chunkBps[idx] / 100).toFixed(1)}%`
                      : `Chunk ${idx + 1}`;

                    return (
                      <div
                        key={idx}
                        className={`rounded border p-2 font-mono text-[10px] tabular-nums ${
                          isReleased
                            ? 'border-emerald-500/40 bg-emerald-500/10'
                            : isNextReady
                              ? 'border-cyan-500/50 bg-cyan-500/10'
                              : 'border-[#1E2A40] bg-[#0F1623]'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-semibold text-[#E6EDF7]">
                            #{idx + 1} ({weightPct})
                          </span>
                          <span
                            className={`rounded px-1 py-0.5 text-[9px] font-bold ${
                              isReleased
                                ? 'bg-emerald-500/20 text-emerald-300'
                                : isNextReady
                                  ? 'bg-cyan-500/20 text-cyan-200'
                                  : 'bg-slate-800 text-[#8899B4]'
                            }`}
                          >
                            {isReleased ? 'RELEASED' : isNextReady ? 'READY' : 'LOCKED'}
                          </span>
                        </div>
                        <div className="mt-1 truncate text-emerald-300">
                          +{formatTokenAmount(mChunk, makerDec, 4)} {makerSym}
                        </div>
                        <div className="truncate text-[#8899B4]">
                          -{formatTokenAmount(tChunk, takerDec, 4)} {takerSym}
                        </div>
                        {relTxHash && (
                          <a
                            href={explorerTxUrl(relTxHash)}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-1 inline-flex items-center gap-0.5 text-[9px] text-emerald-300 underline"
                          >
                            tx {shortHex(relTxHash, 4, 3)}
                            <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Permissionless Crank & Sandbox Block Controls */}
                {!completed && (
                  <div className="mt-3 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={releasingEscrowId === escrow.escrowId || remainingBlocks > 0n}
                      onClick={() => onReleaseTranche(escrow.escrowId)}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded bg-cyan-500 px-3 py-2 text-xs font-bold uppercase tracking-wider text-[#070B12] transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <Play className="h-3.5 w-3.5" />
                      {releasingEscrowId === escrow.escrowId
                        ? `Releasing Tranche ${escrow.releasedCount + 1}/${total}...`
                        : remainingBlocks > 0n
                          ? `Interval Locked (${remainingBlocks.toString()} blk remaining)`
                          : `Release Next Tranche (${escrow.releasedCount + 1}/${total})`}
                    </button>

                    {escrow.mode === 'sandbox' && remainingBlocks > 0n && (
                      <button
                        type="button"
                        onClick={() => onAdvanceDemoBlocks(remainingBlocks)}
                        className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 font-mono text-[11px] font-semibold text-amber-200 hover:bg-amber-500/20"
                      >
                        <Clock className="h-3.5 w-3.5 text-amber-400" />
                        Advance +{remainingBlocks.toString()} Demo Block
                        {remainingBlocks === 1n ? '' : 's'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Rogue Maker Slash Receipt Card */}
      {(lastSlashReceipt || vanguardPulled) && (
        <div className="mt-4 rounded border border-amber-500/40 bg-amber-500/10 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Flame className="h-4 w-4 text-amber-400" />
              <span className="text-xs font-semibold uppercase tracking-wider text-amber-200">
                Rogue Maker Default &amp; 50/50 Bond Slash Guardrail
              </span>
            </div>
            <button
              type="button"
              onClick={() => onRestockVanguard(makerTokenSymbol)}
              className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-[#070B12] px-2.5 py-1 font-mono text-[10px] text-amber-200 hover:bg-amber-500/20"
            >
              <RotateCcw className="h-3 w-3" />
              Restock Vanguard Desk
            </button>
          </div>

          {lastSlashReceipt && (
            <div className="mt-2.5 grid grid-cols-1 gap-2 font-mono text-xs tabular-nums sm:grid-cols-3">
              {(() => {
                const tokenCfg = getTokenByAddress(lastSlashReceipt.bondToken);
                const dec = tokenCfg?.decimals ?? 6;
                const sym = tokenCfg?.symbol ?? 'TOK';
                return (
                  <>
                    <div className="rounded border border-amber-500/30 bg-[#0B0F17] p-2">
                      <div className="text-[10px] text-[#8899B4]">Total Slashed (5% / Bond)</div>
                      <div className="mt-0.5 font-semibold text-amber-300">
                        {formatTokenAmount(lastSlashReceipt.slashedAmount, dec, 4)} {sym}
                      </div>
                    </div>
                    <div className="rounded border border-emerald-500/30 bg-[#0B0F17] p-2">
                      <div className="text-[10px] text-[#8899B4]">50% Taker Compensation</div>
                      <div className="mt-0.5 font-semibold text-emerald-300">
                        +{formatTokenAmount(lastSlashReceipt.takerCompensation, dec, 4)} {sym}
                      </div>
                    </div>
                    <div className="rounded border border-cyan-500/30 bg-[#0B0F17] p-2">
                      <div className="text-[10px] text-[#8899B4]">50% Treasury Penalty</div>
                      <div className="mt-0.5 font-semibold text-cyan-300">
                        +{formatTokenAmount(lastSlashReceipt.treasuryShare, dec, 4)} {sym}
                      </div>
                    </div>
                  </>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {/* Quick Settlement Banner */}
      {lastSettledReceipt && (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
            <span>
              {lastSettledReceipt.settlementMode === 'tranche'
                ? 'Opened Split-Tranche Escrow with '
                : lastSettledReceipt.settlementMode === 'netted'
                  ? 'Settled Netted Epoch Batch with '
                  : 'Settled atomic DvP with '}
              <strong>{lastSettledReceipt.winningQuote.deskName}</strong> —{' '}
              {lastSettledReceipt.settlementMode === 'tranche'
                ? 'Escrow ID '
                : lastSettledReceipt.settlementMode === 'netted'
                  ? 'Batch ID '
                  : 'Trade ID '}
              <span className="font-mono">{shortHex(lastSettledReceipt.tradeId, 6, 4)}</span>
            </span>
          </div>
          <span className="font-mono text-[10px] uppercase text-emerald-300">
            {lastSettledReceipt.mode === 'onchain' ? 'CHAIN 9800 TX' : 'DEMO PQC RECEIPT'}
          </span>
        </div>
      )}
    </section>
  );
}
