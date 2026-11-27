'use client';

import { useEffect, useState } from 'react';
import { parseUnits, type Address, type Hex } from 'viem';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Clock,
  Flame,
  Lock,
  Radio,
  RotateCcw,
  Shield,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import type { MakerDirectoryEntry, TokenSymbol } from '@qoredark/shared';
import {
  TOKEN_LIST,
  getTokenByAddress,
  getTokenBySymbol,
  shortHex,
  type PqcKeyStatusInfo,
} from '../lib/qorechain';
import {
  formatEffectivePrice,
  formatTokenAmount,
  type DecryptedDeskQuote,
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
  lastSettledReceipt,
  lastSlashReceipt,
  vanguardPulled,
  deskError,
  onBroadcastRfq,
  onExecuteAtomicDvp,
  onSimulateRogueAndSlash,
  onRestockVanguard,
}: RfqDeskProps) {
  const [takerTokenSymbol, setTakerTokenSymbol] = useState<TokenSymbol>('fETH');
  const [makerTokenSymbol, setMakerTokenSymbol] = useState<TokenSymbol>('fUSD');
  const [amountInput, setAmountInput] = useState<string>('10');
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, []);

  const selectedQuote =
    rankedQuotes.find((q) => q.id === selectedQuoteId) ?? rankedQuotes[0] ?? null;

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
                    isConsumed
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
                    <span className="text-[10px] text-[#586984]">
                      qHash {shortHex(entry.verified.quoteHash, 6, 4)}
                    </span>
                  </div>
                </div>
              );
            })}

            {selectedQuote && (
              <button
                type="button"
                disabled={
                  isSettling ||
                  consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                }
                onClick={() => onExecuteAtomicDvp(selectedQuote)}
                className="mt-2 inline-flex w-full items-center justify-center gap-2 rounded bg-cyan-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-[#070B12] shadow transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Zap className="h-4 w-4" />
                {isSettling
                  ? 'Anchoring Audit Bundle & Executing Atomic DvP...'
                  : consumedQuoteHashes.has(selectedQuote.verified.quoteHash.toLowerCase())
                    ? `Quote Consumed (${selectedQuote.deskName})`
                    : `Execute Atomic DvP with ${selectedQuote.deskName}`}
              </button>
            )}
          </div>
        )}
      </div>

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
              Settled atomic DvP with{' '}
              <strong>{lastSettledReceipt.winningQuote.deskName}</strong> — Trade ID{' '}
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
