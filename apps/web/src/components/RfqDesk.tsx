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
  ShieldCheck,
  Shuffle,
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
    <section className="divide-y divide-[#E2E8F0] rounded-2xl border border-[#E2E8F0] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      {/* Header + Active Room Telemetry */}
      <div className="space-y-3 p-5">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <Lock className="h-4 w-4 text-[#FF4D1C]" strokeWidth={1.75} />
              <h2 className="font-display text-[15px] font-semibold tracking-[-0.015em] text-[#0F172A]">
                Sealed Bilateral Dark RFQ Desk
              </h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-xs font-medium ${
                  relayMode === 'live'
                    ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                    : 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]'
                }`}
              >
                <Radio className="h-3.5 w-3.5" strokeWidth={1.75} />
                {relayMode === 'live' ? 'Live Relay' : 'Local PQC Sandbox'}
              </span>
            </div>
            <p className="mt-1 max-w-[68ch] text-xs leading-relaxed text-[#475569]">
              RFQs seal to selected Makers via ML-KEM-1024 + X25519 while competing quotes remain
              cryptographically blind.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span className="rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-1 font-mono text-xs font-medium text-[#0F172A]">
              {roomId === 0n ? 'Open Room 0' : `RWA Room 1 · ep ${roomEpoch.toString()}`}
            </span>
          </div>
        </div>

        {/* Institutional Room 1 Telemetry Strip */}
        {roomId === 1n && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#99F6E4] bg-[#F0FDFA] px-4 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-4">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[#0B3D2E]">
                <ShieldCheck className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                RWA Gating Active
              </span>
              <span className="font-mono text-xs text-[#0F766E]">
                roomEpoch: <strong className="text-[#0B3D2E]">{roomEpoch.toString()}</strong>
              </span>
              <span className="font-mono text-xs text-[#0F766E]">
                Auditor KEM:{' '}
                <strong className="text-[#0B3D2E]">{shortHex(auditorKemKeyHash, 6, 4)}</strong>
              </span>
              <span className="font-mono text-xs text-[#0F766E]">
                0x0A02:{' '}
                <strong className={pqcStatus?.registered ? 'text-[#0F766E]' : 'text-[#B45309]'}>
                  {pqcStatus?.registered ? 'Ready' : 'Sandbox / Unregistered'}
                </strong>
              </span>
              {roomInfo && (
                <span className="font-mono text-xs text-[#0F766E]">
                  Member:{' '}
                  <strong className="text-[#0B3D2E]">
                    {roomInfo.takerIsMember ? 'Allowlisted' : 'Not on Allowlist'}
                  </strong>
                </span>
              )}
            </div>

            <button
              type="button"
              onClick={() => onChangeRoom(0n)}
              className="min-h-[30px] rounded-full border border-[#99F6E4] bg-white px-3 py-1 text-xs font-medium text-[#0F766E] transition-colors hover:bg-[#ECFDF5]"
            >
              Switch to Room 0
            </button>
          </div>
        )}
      </div>

      {/* RFQ Composition Form */}
      <form onSubmit={handleBroadcastClick} className="space-y-5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-[#0F172A]">Configure Sealed RFQ</h3>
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
                className="min-h-[32px] rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-1 font-mono text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
              >
                {preset.size} {preset.pay} → {preset.receive}
              </button>
            ))}
          </div>
        </div>

        {/* Unified Pay / Swap / Receive Bar */}
        <div className="-mx-5 grid grid-cols-1 divide-y divide-[#E2E8F0] border-y border-[#E2E8F0] bg-[#F1F5F9] md:grid-cols-[1fr_auto_1fr] md:divide-x md:divide-y-0">
          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between text-xs text-[#475569]">
              <span className="font-medium">You Pay (Taker Size)</span>
              <span className="font-mono text-[#0F172A]">
                {getTokenBySymbol(takerTokenSymbol).name}
              </span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <select
                aria-label="Pay Token"
                value={takerTokenSymbol}
                onChange={(e) => setTakerTokenSymbol(e.target.value as TokenSymbol)}
                className="min-h-[40px] w-28 rounded-xl border border-[#CBD5E1] bg-white px-2.5 py-2 font-mono text-xs font-semibold text-[#0C0D0D] focus:border-[#0F172A] focus:outline-none"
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
                className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm font-semibold text-[#0C0D0D] tabular-nums placeholder:text-[#64748B] focus:border-[#0F172A] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex items-center justify-center p-2.5">
            <button
              type="button"
              onClick={handleSwapDirection}
              title="Swap trade direction"
              aria-label="Swap trade direction"
              className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-full border border-[#CBD5E1] bg-white text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
            >
              <ArrowRightLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>

          <div className="px-5 py-3.5">
            <div className="flex items-center justify-between text-xs text-[#475569]">
              <span className="font-medium">You Receive (Quote Asset)</span>
              <span className="font-mono text-[#0F172A]">
                {getTokenBySymbol(makerTokenSymbol).name}
              </span>
            </div>
            <div className="mt-2 flex items-center gap-2">
              <select
                aria-label="Receive Token"
                value={makerTokenSymbol}
                onChange={(e) => setMakerTokenSymbol(e.target.value as TokenSymbol)}
                className="min-h-[40px] w-28 rounded-xl border border-[#CBD5E1] bg-white px-2.5 py-2 font-mono text-xs font-semibold text-[#0C0D0D] focus:border-[#0F172A] focus:outline-none"
              >
                {TOKEN_LIST.map((t) => (
                  <option key={t.symbol} value={t.symbol}>
                    {t.symbol}
                  </option>
                ))}
              </select>
              <div className="flex min-h-[40px] flex-1 items-center rounded-xl border border-[#CBD5E1] bg-white/75 px-3 py-2 font-mono text-xs text-[#475569]">
                Competitive sealed bids
              </div>
            </div>
          </div>
        </div>

        {sameTokenError && (
          <p className="text-xs font-medium text-[#A10E0E]">
            Pay token and receive token must differ.
          </p>
        )}

        {/* Invited Maker Recipients */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-[#0F172A]">Invited Maker Desks</h3>
            <span className="font-mono text-xs tabular-nums text-[#475569]">
              ML-KEM-1024 · {selectedMakerAddresses.length}/{makers.length} selected
            </span>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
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
                  className={`flex min-h-[68px] cursor-pointer flex-col justify-between rounded-xl border p-3 transition-colors ${
                    isChecked
                      ? 'border-[#99F6E4] bg-[#F0FDFA]'
                      : 'border-[#CBD5E1] bg-[#F1F5F9] hover:border-[#94A3B8]'
                  } ${!supportsRoom ? 'opacity-50' : ''}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={isChecked}
                        onChange={() => onToggleMaker(lower)}
                        className="h-4 w-4 rounded border-[#CBD5E1] bg-white accent-[#0F766E]"
                      />
                      <span className="text-xs font-semibold text-[#0C0D0D]">
                        {maker.deskName}
                      </span>
                    </div>
                    {isVanguardPulled && (
                      <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2 py-0.5 font-mono text-xs font-semibold text-[#A10E0E]">
                        Pulled
                      </span>
                    )}
                  </div>
                  <div
                    className={`mt-2.5 flex flex-wrap items-center justify-between gap-1 font-mono text-xs ${
                      isChecked ? 'text-[#0F766E]' : 'text-[#475569]'
                    }`}
                  >
                    <span className="font-medium">KEM {shortHex(maker.kemKeyHash, 5, 4)}</span>
                    <span className="tabular-nums text-[#0F172A]">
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

        {/* Broadcast CTA & Rogue Maker Guardrail Test */}
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
          <button
            type="submit"
            disabled={
              isSealingRfq ||
              !activeAddress ||
              sameTokenError ||
              !parsedAmount ||
              selectedMakerAddresses.length === 0
            }
            className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-full bg-[#FF4D1C] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#E03E11] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
          >
            <Lock className="h-4 w-4" strokeWidth={1.75} />
            {isSealingRfq
              ? 'Sealing ML-KEM-1024 Envelope & Awaiting Blind Quotes...'
              : 'Seal & Broadcast Dark RFQ (ML-KEM-1024)'}
          </button>

          <button
            type="button"
            disabled={isSlashing || !activeAddress || sameTokenError || vanguardPulled}
            onClick={handleRogueTestClick}
            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full border border-[#FECACA] bg-[#FEF2F2] px-5 py-2.5 text-xs font-semibold text-[#A10E0E] transition-colors hover:bg-[#FEE2E2] disabled:cursor-not-allowed disabled:border-[#CBD5E1] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
          >
            <Flame className="h-4 w-4" strokeWidth={1.75} />
            {isSlashing
              ? 'Slashing Bond...'
              : vanguardPulled
                ? 'Vanguard Pulled & Slashed'
                : 'Test Rogue Maker Pull → Slash Bond'}
          </button>
        </div>

        {!activeAddress && (
          <p className="text-xs font-medium text-[#B45309]">
            Activate the 1-Click Demo Taker Session or connect QoreX Wallet to seal and broadcast RFQs.
          </p>
        )}

        {deskError && (
          <div className="flex items-start gap-2 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#A10E0E]">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
            <span>{deskError}</span>
          </div>
        )}
      </form>

      {/* Live Decrypted Quotes Ladder */}
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2.5">
            <h3 className="text-[13px] font-semibold text-[#0F172A]">
              Decrypted Blind Quotes ({rankedQuotes.length})
            </h3>
            <span className="text-xs font-medium text-[#0F766E]">
              Ranked by best effective price
            </span>
          </div>
          {sessionMode === 'demo' && (
            <span className="font-mono text-xs font-medium text-[#0F766E]">Demo signer active</span>
          )}
        </div>

        {rankedQuotes.length === 0 ? (
          <div className="rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-5 text-center text-xs leading-relaxed text-[#475569]">
            Broadcast a sealed RFQ above to receive ML-DSA-87 signed, ML-KEM-1024 sealed blind
            quotes from competing desks.
          </div>
        ) : (
          <div className="-mx-5 divide-y divide-[#E2E8F0] border-y border-[#E2E8F0] bg-white">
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
                <div
                  key={entry.id}
                  className={`flex flex-col gap-3 px-5 py-3.5 transition-colors sm:flex-row sm:items-center sm:justify-between ${
                    isConsumed || isExpired
                      ? 'bg-[#F8FAFC] opacity-65'
                      : isSelected
                        ? 'bg-[#F0FDFA]'
                        : 'hover:bg-[#F8FAFC]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectQuote(entry.id)}
                    className="min-w-0 flex-1 text-left focus-visible:outline-none"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        {isBest && (
                          <span className="rounded-full bg-[#0C0D0D] px-2.5 py-0.5 font-mono text-xs font-semibold text-white">
                            #1 Best
                          </span>
                        )}
                        {isConsumed && (
                          <span className="rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-2.5 py-0.5 font-mono text-xs text-[#475569]">
                            Consumed
                          </span>
                        )}
                        {!isConsumed && isExpired && (
                          <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2.5 py-0.5 font-mono text-xs font-medium text-[#A10E0E]">
                            Expired
                          </span>
                        )}
                        <span className="text-sm font-semibold text-[#0C0D0D]">
                          {entry.deskName}
                        </span>
                        <span className="font-mono text-xs text-[#64748B]">
                          {shortHex(q.maker, 5, 4)}
                        </span>
                        <span className="inline-flex items-center gap-1 rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                          <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                          ML-DSA-87
                        </span>
                        <span className="rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-2.5 py-0.5 font-mono text-xs text-[#475569]">
                          invGrp #{q.inventoryGroupId.toString()}
                        </span>
                      </div>

                      <div className="flex items-center gap-3 font-mono text-xs tabular-nums">
                        <span className="inline-flex items-center gap-1 text-[#475569]">
                          <Clock className="h-3.5 w-3.5 text-[#B45309]" strokeWidth={1.75} />
                          <span
                            className={
                              ttlRemaining <= 20
                                ? 'font-semibold text-[#A10E0E]'
                                : 'font-medium text-[#0F172A]'
                            }
                          >
                            {ttlRemaining}s
                          </span>
                        </span>
                        <span className="text-sm font-semibold text-[#0F766E]">
                          {effPrice}{' '}
                          <span className="text-xs font-normal text-[#475569]">
                            {makerCfg?.symbol ?? 'TOK'}/{takerCfg?.symbol ?? 'TOK'}
                          </span>
                        </span>
                      </div>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-xs tabular-nums text-[#475569]">
                      <span>
                        Receive{' '}
                        <strong className="font-semibold text-[#0C0D0D]">
                          {formatTokenAmount(q.makerAmount, makerDec, 4)} {makerCfg?.symbol ?? ''}
                        </strong>{' '}
                        for{' '}
                        <strong className="font-semibold text-[#0C0D0D]">
                          {formatTokenAmount(q.takerAmount, takerDec, 4)} {takerCfg?.symbol ?? ''}
                        </strong>
                      </span>
                      <span className="text-[#64748B]">
                        qHash {shortHex(entry.verified.quoteHash, 6, 4)}
                      </span>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center justify-end">
                    <button
                      type="button"
                      disabled={isConsumed || isExpired || alreadyQueued || !compatible}
                      onClick={() => onQueueQuoteForNetting(entry)}
                      title={
                        isExpired
                          ? 'Quote expired — broadcast a fresh RFQ'
                          : alreadyQueued
                            ? 'Already queued in Netted Batch'
                            : !compatible
                              ? 'Same Maker and Room required for bilateral netting'
                              : 'Add quote to bilateral Netted Batch'
                      }
                      className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                        alreadyQueued
                          ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                          : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#0F172A] hover:bg-[#E2E8F0] disabled:cursor-not-allowed disabled:opacity-50'
                      }`}
                    >
                      {alreadyQueued ? (
                        <>
                          <Check className="h-3.5 w-3.5" strokeWidth={1.75} />
                          Queued
                        </>
                      ) : (
                        <>
                          <Plus className="h-3.5 w-3.5" strokeWidth={1.75} />
                          Queue
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Settlement Mode & Execution */}
      {(selectedQuote || activeAddress) && (
        <div className="space-y-4 p-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h3 className="text-[13px] font-semibold text-[#0F172A]">Settlement Mode</h3>
              <p className="mt-0.5 text-xs text-[#475569]">
                Choose atomic DvP, time-spaced stealth tranches, or dual-signed netted epoch
                clearing.
              </p>
            </div>

            <div className="inline-flex flex-wrap gap-1 rounded-full border border-[#E2E8F0] bg-[#F1F5F9] p-1">
              <button
                type="button"
                onClick={() => setSettlementMode('instant')}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                  settlementMode === 'instant'
                    ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                    : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
                }`}
              >
                <Zap
                  className={`h-3.5 w-3.5 ${settlementMode === 'instant' ? 'text-[#FF4D1C]' : 'text-current'}`}
                  strokeWidth={1.75}
                />
                Instant DvP
              </button>
              <button
                type="button"
                onClick={() => setSettlementMode('tranche')}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                  settlementMode === 'tranche'
                    ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                    : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
                }`}
              >
                <Layers
                  className={`h-3.5 w-3.5 ${settlementMode === 'tranche' ? 'text-[#0F766E]' : 'text-current'}`}
                  strokeWidth={1.75}
                />
                Split Tranche
              </button>
              <button
                type="button"
                onClick={() => setSettlementMode('netted')}
                className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3.5 py-1 text-xs font-medium transition-colors ${
                  settlementMode === 'netted'
                    ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                    : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
                }`}
              >
                <GitMerge
                  className={`h-3.5 w-3.5 ${settlementMode === 'netted' ? 'text-[#0F766E]' : 'text-current'}`}
                  strokeWidth={1.75}
                />
                Netted Batch
                {nettingQueue.length > 0 && (
                  <span className="rounded-full bg-[#0C0D0D] px-1.5 py-0.5 font-mono text-xs font-semibold text-white">
                    {nettingQueue.length}
                  </span>
                )}
              </button>
            </div>
          </div>

          {settlementMode === 'instant' ? (
            selectedQuote ? (
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={
                    isSettling ||
                    selectedQuoteExpired ||
                    consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                  }
                  onClick={() => onExecuteAtomicDvp(selectedQuote)}
                  className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#FF4D1C] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#E03E11] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
                >
                  <Zap className="h-4 w-4" strokeWidth={1.75} />
                  {isSettling
                    ? 'Anchoring Audit Bundle & Executing Atomic DvP...'
                    : consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                      ? `Quote Consumed (${selectedQuote.deskName})`
                      : selectedQuoteExpired
                        ? `Quote Expired (${selectedQuote.deskName})`
                        : `Execute Atomic DvP with ${selectedQuote.deskName}`}
                </button>
                {selectedQuoteExpired && (
                  <p className="text-xs font-medium text-[#B45309]">
                    Selected quote TTL expired. Broadcast a fresh RFQ above before settling.
                  </p>
                )}
              </div>
            ) : (
              <p className="text-xs leading-relaxed text-[#475569]">
                Broadcast a sealed RFQ above and select a quote to execute Instant DvP, or switch to{' '}
                <button
                  type="button"
                  onClick={() => setSettlementMode('netted')}
                  className="font-semibold text-[#0F766E] underline underline-offset-2 hover:text-[#0C0D0D]"
                >
                  Netted Batch
                </button>{' '}
                to stage multi-fill epoch netting.
              </p>
            )
          ) : settlementMode === 'netted' ? (
            <div className="space-y-3">
              <div className="flex flex-col gap-3 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-4 lg:flex-row lg:items-center lg:justify-between">
                <div className="space-y-1">
                  <div className="text-xs font-semibold text-[#0F172A]">
                    Bilateral Multi-Fill Netted Epoch Queue ({nettingQueue.length} / 64)
                  </div>
                  <p className="font-mono text-xs text-[#475569]">
                    {nettingCalculation
                      ? `${nettingCalculation.fillCount} fills (${nettingCalculation.grossLegCount} gross legs) → ${nettingCalculation.netDeltaCount} net delta${nettingCalculation.netDeltaCount === 1 ? '' : 's'} · 0 fill prices in calldata`
                      : 'Queue 2+ quotes from the same Maker or stage 3 offsetting fills.'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  {selectedQuote && (
                    <button
                      type="button"
                      disabled={
                        selectedQuoteExpired ||
                        consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase()) ||
                        nettingQueue.some(
                          (item) =>
                            item.quoteEntry.verified.quoteHash.toLowerCase() ===
                            selectedQuote.verified.quoteHash.toLowerCase(),
                        )
                      }
                      onClick={() => onQueueQuoteForNetting(selectedQuote)}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <Plus className="h-4 w-4" strokeWidth={1.75} />
                      {selectedQuoteExpired ? 'Selected Quote Expired' : 'Queue Selected Quote'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={!activeAddress || isStagingNettingSample}
                    onClick={() => void onStageOffsettingSample()}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-3.5 py-1.5 text-xs font-semibold text-[#0F766E] transition-colors hover:bg-[#D1FAE5] disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Zap className="h-4 w-4" strokeWidth={1.75} />
                    {isStagingNettingSample
                      ? 'Staging 3 Fills...'
                      : 'Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)'}
                  </button>
                </div>
              </div>

              <button
                type="button"
                onClick={onOpenNettingDrawer}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#0C0D0D] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B]"
              >
                <GitMerge className="h-4 w-4 text-[#FF4D1C]" strokeWidth={1.75} />
                Open Netted Epoch Clearing Drawer ({nettingQueue.length} Queued)
              </button>
            </div>
          ) : selectedQuote ? (
            <div className="space-y-4">
              {/* Tranche Count + Randomize */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-medium text-[#475569]">Tranches (2–5)</span>
                  <div className="flex gap-1">
                    {[2, 3, 4, 5].map((cnt) => (
                      <button
                        key={cnt}
                        type="button"
                        onClick={() => handleSetTrancheCount(cnt)}
                        className={`min-h-[34px] rounded-full border px-3 py-1 font-mono text-xs transition-colors ${
                          chunkBps.length === cnt
                            ? 'border-[#99F6E4] bg-[#ECFDF5] font-semibold text-[#0F766E]'
                            : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#475569] hover:bg-[#E2E8F0] hover:text-[#0C0D0D]'
                        }`}
                      >
                        {cnt}x
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <span
                    className={`font-mono text-xs font-medium tabular-nums ${
                      chunkValidation.valid ? 'text-[#0F766E]' : 'text-[#A10E0E]'
                    }`}
                  >
                    Sum: {chunkSum.toLocaleString()} / 10,000 bps ({(chunkSum / 100).toFixed(2)}%)
                  </span>
                  <button
                    type="button"
                    onClick={handleRandomizeSplit}
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-3.5 py-1 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
                  >
                    <Shuffle className="h-3.5 w-3.5 text-[#0F766E]" strokeWidth={1.75} />
                    Randomize Split
                  </button>
                </div>
              </div>

              {/* Per-Chunk Basis Point Inputs & Amount Preview */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 lg:grid-cols-5">
                {chunkBps.map((bps, idx) => {
                  const selQ = selectedQuote.verified.quote;
                  const makerCfg = getTokenByAddress(selQ.makerToken);
                  const takerCfg = getTokenByAddress(selQ.takerToken);
                  return (
                    <div
                      key={idx}
                      className="rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-3"
                    >
                      <div className="flex items-center justify-between font-mono text-xs text-[#475569]">
                        <span>Chunk #{idx + 1}</span>
                        <span className="font-semibold text-[#0F766E] tabular-nums">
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
                        className="mt-2 min-h-[38px] w-full rounded-lg border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0C0D0D] tabular-nums focus:border-[#0F172A] focus:outline-none"
                      />
                      {previewSchedule && (
                        <div className="mt-2 space-y-0.5 font-mono text-xs tabular-nums">
                          <div className="truncate font-medium text-[#0F766E]">
                            +
                            {formatTokenAmount(
                              previewSchedule.makerChunks[idx],
                              makerCfg?.decimals ?? 18,
                              3,
                            )}{' '}
                            {makerCfg?.symbol ?? ''}
                          </div>
                          <div className="truncate text-[#475569]">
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
                <p className="font-mono text-xs font-medium text-[#A10E0E]">
                  {chunkValidation.reason}
                </p>
              )}

              {/* Block Interval & Stealth Recipients */}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
                <div className="rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-3.5 md:col-span-4">
                  <div className="flex items-center justify-between text-xs text-[#475569]">
                    <span className="font-medium">Min Block Interval</span>
                    <span className="font-mono text-[#64748B]">1–1000 blks</span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      type="number"
                      min={1}
                      max={1000}
                      aria-label="Min Block Interval"
                      value={minBlockIntervalInput}
                      onChange={(e) => setMinBlockIntervalInput(e.target.value)}
                      className="min-h-[38px] w-20 rounded-lg border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0C0D0D] tabular-nums focus:border-[#0F172A] focus:outline-none"
                    />
                    <div className="flex flex-wrap gap-1">
                      {['1', '2', '5', '10'].map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          onClick={() => setMinBlockIntervalInput(preset)}
                          className={`min-h-[34px] rounded-full border px-2.5 py-1 font-mono text-xs transition-colors ${
                            minBlockIntervalInput === preset
                              ? 'border-[#99F6E4] bg-[#ECFDF5] font-semibold text-[#0F766E]'
                              : 'border-[#CBD5E1] bg-white text-[#475569] hover:bg-[#E2E8F0]'
                          }`}
                        >
                          {preset}b
                        </button>
                      ))}
                    </div>
                  </div>
                  {!intervalValidation.valid && (
                    <p className="mt-1.5 font-mono text-xs font-medium text-[#A10E0E]">
                      {intervalValidation.reason}
                    </p>
                  )}
                </div>

                <div className="rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-3.5 md:col-span-8">
                  <div className="flex flex-wrap items-center justify-between gap-1 text-xs text-[#475569]">
                    <span className="font-medium">
                      Taker Stealth Recipient (Receives Maker Chunks)
                    </span>
                    <span className="font-mono text-[#475569]">
                      Maker → {shortHex(selectedQuote.verified.quote.maker, 5, 4)}
                    </span>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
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
                      className="min-h-[38px] min-w-[200px] flex-1 rounded-xl border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-xs text-[#0C0D0D] placeholder:text-[#64748B] focus:border-[#0F172A] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleGenerateStealth}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-white px-3.5 py-1.5 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
                    >
                      <KeyRound className="h-3.5 w-3.5 text-[#B45309]" strokeWidth={1.75} />
                      Fresh Stealth Address
                    </button>
                    {takerStealthRecipient && (
                      <button
                        type="button"
                        onClick={handleCopyStealth}
                        title="Copy stealth recipient address"
                        aria-label="Copy stealth recipient address"
                        className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-full border border-[#CBD5E1] bg-white text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
                      >
                        {copiedStealth ? (
                          <Check className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                        ) : (
                          <Copy className="h-4 w-4" strokeWidth={1.75} />
                        )}
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {generatedStealthKey && (
                <div className="space-y-2 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-3.5 text-xs text-[#92400E]">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-[#B45309]">
                      Ephemeral Stealth Tranche Key (RAM only)
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRevealStealthKey((v) => !v)}
                        className="inline-flex min-h-[30px] items-center gap-1 rounded-full border border-[#FDE68A] bg-white px-2.5 py-1 text-xs font-medium text-[#B45309] transition-colors hover:bg-[#FEF3C7]"
                      >
                        {revealStealthKey ? (
                          <>
                            <EyeOff className="h-3.5 w-3.5" strokeWidth={1.75} />
                            Hide
                          </>
                        ) : (
                          <>
                            <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                            Reveal Key
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={handleCopyStealthKey}
                        className="inline-flex min-h-[30px] items-center gap-1 rounded-full border border-[#FDE68A] bg-white px-2.5 py-1 text-xs font-medium text-[#B45309] transition-colors hover:bg-[#FEF3C7]"
                      >
                        {copiedStealthKey ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-[#0F766E]" strokeWidth={1.75} />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" strokeWidth={1.75} />
                            Copy Key
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                  <div className="break-all border-y border-[#FDE68A]/70 bg-white/70 px-3 py-2 font-mono text-xs text-[#0C0D0D]">
                    {revealStealthKey
                      ? generatedStealthKey
                      : `${generatedStealthKey.slice(0, 10)}${'•'.repeat(48)}${generatedStealthKey.slice(-6)}`}
                  </div>
                  <p className="leading-relaxed text-[#B45309]">
                    Save this private key before opening the Tranche Escrow. It exists only in
                    browser RAM and controls the released stealth funds.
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
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#FF4D1C] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#E03E11] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
              >
                <Layers className="h-4 w-4" strokeWidth={1.75} />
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
                <p className="text-xs font-medium text-[#B45309]">
                  Selected quote TTL expired. Broadcast a fresh RFQ above before opening an escrow.
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs leading-relaxed text-[#475569]">
              Broadcast a sealed RFQ above and select a quote to configure Instant DvP or
              Split-Tranche Escrow, or switch to{' '}
              <button
                type="button"
                onClick={() => setSettlementMode('netted')}
                className="font-semibold text-[#0F766E] underline underline-offset-2 hover:text-[#0C0D0D]"
              >
                Netted Batch
              </button>{' '}
              to stage multi-fill epoch netting.
            </p>
          )}
        </div>
      )}

      {/* Active Split-Tranche Stealth Escrow Schedule */}
      {trancheEscrows.length > 0 && (
        <div className="space-y-4 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
              <h3 className="text-[13px] font-semibold text-[#0F172A]">
                Split-Tranche Stealth Escrow Schedule ({trancheEscrows.length})
              </h3>
            </div>
            <div className="flex items-center gap-2.5 font-mono text-xs text-[#475569]">
              <span className="tabular-nums font-medium text-[#0F172A]">
                Block #{currentBlockNumber.toString()}
              </span>
              <button
                type="button"
                onClick={() => void onRefreshBlock()}
                title="Refresh block height and escrow status"
                className="inline-flex min-h-[32px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-1 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                Sync
              </button>
            </div>
          </div>

          <div className="divide-y divide-[#E2E8F0]">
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
                <div key={escrow.escrowId} className="space-y-3 py-4 first:pt-0 last:pb-0">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-semibold ${
                          completed
                            ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                            : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#0F172A]'
                        }`}
                      >
                        {escrow.releasedCount}/{total} {completed ? 'Completed' : 'Released'}
                      </span>
                      <span className="text-xs font-semibold text-[#0C0D0D]">
                        {escrow.deskName ?? 'Maker Desk'}
                      </span>
                      <span className="font-mono text-xs text-[#64748B]">
                        escrow {shortHex(escrow.escrowId, 6, 4)}
                      </span>
                    </div>

                    <div className="flex items-center gap-2 font-mono text-xs">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 ${
                          escrow.mode === 'onchain'
                            ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                            : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#475569]'
                        }`}
                      >
                        {escrow.mode === 'onchain' ? 'Chain 9800' : 'Sandbox Escrow'}
                      </span>
                      {escrow.openTxHash && (
                        <a
                          href={explorerTxUrl(escrow.openTxHash)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-[#0F766E] underline underline-offset-2"
                        >
                          open tx
                          <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </a>
                      )}
                    </div>
                  </div>

                  {/* Stealth Address & Totals Telemetry */}
                  <div className="-mx-5 grid grid-cols-1 divide-y divide-[#E2E8F0] border-y border-[#E2E8F0] bg-[#F1F5F9] font-mono text-xs sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                    <div className="px-5 py-3">
                      <div className="font-sans text-xs text-[#475569]">Taker Stealth Recipient</div>
                      <div className="mt-1 truncate font-semibold text-[#0F766E]">
                        {shortHex(escrow.takerStealthRecipient, 8, 6)}
                      </div>
                    </div>
                    <div className="px-5 py-3">
                      <div className="font-sans text-xs text-[#475569]">Delivered to Stealth</div>
                      <div className="mt-1 font-semibold text-[#0C0D0D] tabular-nums">
                        {formatTokenAmount(releasedMakerTotal, makerDec, 4)} /{' '}
                        {formatTokenAmount(escrow.netMakerAmount, makerDec, 4)} {makerSym}
                      </div>
                    </div>
                    <div className="px-5 py-3">
                      <div className="font-sans text-xs text-[#475569]">Block Interval Guard</div>
                      <div className="mt-1 font-semibold text-[#0F172A] tabular-nums">
                        {completed
                          ? 'All tranches delivered (0 dust)'
                          : remainingBlocks === 0n
                            ? `Ready (#${currentBlockNumber.toString()} ≥ #${nextUnlockBlock.toString()})`
                            : `Wait ${remainingBlocks.toString()} blk(s) (#${nextUnlockBlock.toString()})`}
                      </div>
                    </div>
                  </div>

                  {/* Per-Chunk Breakdown */}
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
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
                          className={`rounded-xl border p-2.5 font-mono text-xs tabular-nums ${
                            isReleased
                              ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                              : isNextReady
                                ? 'border-[#99F6E4] bg-[#F0FDFA] text-[#0F172A]'
                                : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#475569]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span className="font-semibold text-[#0C0D0D]">
                              #{idx + 1} ({weightPct})
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 font-sans text-xs font-medium ${
                                isReleased
                                  ? 'bg-white text-[#0F766E]'
                                  : isNextReady
                                    ? 'bg-white text-[#0F766E]'
                                    : 'bg-white text-[#475569]'
                              }`}
                            >
                              {isReleased ? 'Released' : isNextReady ? 'Ready' : 'Locked'}
                            </span>
                          </div>
                          <div
                            className={`mt-1.5 truncate font-semibold ${
                              isReleased ? 'text-[#0F766E]' : 'text-[#0C0D0D]'
                            }`}
                          >
                            +{formatTokenAmount(mChunk, makerDec, 4)} {makerSym}
                          </div>
                          <div className="truncate text-[#475569]">
                            -{formatTokenAmount(tChunk, takerDec, 4)} {takerSym}
                          </div>
                          {relTxHash && (
                            <a
                              href={explorerTxUrl(relTxHash)}
                              target="_blank"
                              rel="noreferrer"
                              className="mt-1.5 inline-flex items-center gap-1 text-xs font-medium text-[#0F766E] underline underline-offset-2"
                            >
                              tx {shortHex(relTxHash, 4, 3)}
                              <ExternalLink className="h-3 w-3" strokeWidth={1.75} />
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Permissionless Crank & Sandbox Block Controls */}
                  {!completed && (
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        disabled={releasingEscrowId === escrow.escrowId || remainingBlocks > 0n}
                        onClick={() => onReleaseTranche(escrow.escrowId)}
                        className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-2 rounded-full bg-[#0C0D0D] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
                      >
                        <Play className="h-4 w-4 text-[#FF4D1C]" strokeWidth={1.75} />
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
                          className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2 font-mono text-xs font-semibold text-[#B45309] transition-colors hover:bg-[#FEF3C7]"
                        >
                          <Clock className="h-4 w-4" strokeWidth={1.75} />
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
        </div>
      )}

      {/* Rogue Maker Slash Receipt & Quick Settlement Banner */}
      {(lastSlashReceipt || vanguardPulled || lastSettledReceipt) && (
        <div className="space-y-3 p-5">
          {(lastSlashReceipt || vanguardPulled) && (
            <div className="space-y-3 rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-4 text-[#A10E0E]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Flame className="h-4 w-4 text-[#A10E0E]" strokeWidth={1.75} />
                  <span className="text-xs font-semibold text-[#A10E0E]">
                    Rogue Maker Default &amp; 50/50 Bond Slash Guardrail
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onRestockVanguard(makerTokenSymbol)}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-[#FECACA] bg-white px-3.5 py-1 font-mono text-xs font-medium text-[#A10E0E] transition-colors hover:bg-[#FEE2E2]"
                >
                  <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Restock Vanguard Desk
                </button>
              </div>

              {lastSlashReceipt && (
                <div className="grid grid-cols-1 divide-y divide-[#FECACA] border-t border-[#FECACA] pt-3 font-mono text-xs tabular-nums sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                  {(() => {
                    const tokenCfg = getTokenByAddress(lastSlashReceipt.bondToken);
                    const dec = tokenCfg?.decimals ?? 6;
                    const sym = tokenCfg?.symbol ?? 'TOK';
                    return (
                      <>
                        <div className="py-1 sm:pr-3">
                          <div className="font-sans text-xs text-[#A10E0E]">
                            Total Slashed (5% / Bond)
                          </div>
                          <div className="mt-1 font-semibold text-[#B45309]">
                            {formatTokenAmount(lastSlashReceipt.slashedAmount, dec, 4)} {sym}
                          </div>
                        </div>
                        <div className="py-1 sm:px-3">
                          <div className="font-sans text-xs text-[#A10E0E]">
                            50% Taker Compensation
                          </div>
                          <div className="mt-1 font-semibold text-[#0F766E]">
                            +{formatTokenAmount(lastSlashReceipt.takerCompensation, dec, 4)} {sym}
                          </div>
                        </div>
                        <div className="py-1 sm:pl-3">
                          <div className="font-sans text-xs text-[#A10E0E]">
                            50% Treasury Penalty
                          </div>
                          <div className="mt-1 font-semibold text-[#0C0D0D]">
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

          {lastSettledReceipt && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#99F6E4] bg-[#ECFDF5] px-4 py-3 text-xs text-[#0B3D2E]">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 shrink-0 text-[#0F766E]" strokeWidth={1.75} />
                <span>
                  {lastSettledReceipt.settlementMode === 'tranche'
                    ? 'Opened Split-Tranche Escrow with '
                    : lastSettledReceipt.settlementMode === 'netted'
                      ? 'Settled Netted Epoch Batch with '
                      : 'Settled atomic DvP with '}
                  <strong className="font-semibold text-[#0C0D0D]">
                    {lastSettledReceipt.winningQuote.deskName}
                  </strong>{' '}
                  ·{' '}
                  {lastSettledReceipt.settlementMode === 'tranche'
                    ? 'Escrow ID '
                    : lastSettledReceipt.settlementMode === 'netted'
                      ? 'Batch ID '
                      : 'Trade ID '}
                  <span className="font-mono font-medium text-[#0C0D0D]">
                    {shortHex(lastSettledReceipt.tradeId, 6, 4)}
                  </span>
                </span>
              </div>
              <span className="font-mono text-xs font-semibold text-[#0F766E]">
                {lastSettledReceipt.mode === 'onchain' ? 'Chain 9800 TX' : 'Demo PQC Receipt'}
              </span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
