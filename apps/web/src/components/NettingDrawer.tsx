'use client';

import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitMerge,
  KeyRound,
  Lock,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  NettedEpochBatch,
  NettingCalculation,
  SealedEnvelope,
} from '@qoredark/shared';
import type { Address, Hex } from 'viem';
import {
  explorerTxUrl,
  getTokenByAddress,
  shortHex,
} from '../lib/qorechain';
import {
  formatTokenAmount,
  type NettedBatchQueueEntry,
  type NettedBatchReceipt,
} from '../lib/deskClient';

export interface StagedNettedBatchState {
  batch: NettedEpochBatch;
  batchHash: Hex;
  calculation: NettingCalculation;
  auditBundleHash: Hex;
  sealedAudit: SealedEnvelope;
}

export interface MakerNettingCosignState {
  signatureHex: Hex;
  publicKeyHex: Hex;
  pqcKeyHash: Hex;
  batchHash: Hex;
  verified: boolean;
}

export interface NettingDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  sessionMode: 'qorex' | 'demo' | 'disconnected';
  relayMode: 'live' | 'sandbox';
  activeAddress: Address | null;
  hasLiveDesk: boolean;
  roomId: bigint;
  roomEpoch: bigint;
  protocolFeeBps: number;
  queue: NettedBatchQueueEntry[];
  liveCalculation: NettingCalculation | null;
  targetDeskName: string | null;
  consumedQuoteHashes: ReadonlySet<string>;
  takerPqcPublicKeyHex: Hex | null;
  takerDeskPqcKeyBound: boolean;
  isBindingTakerPqcKey: boolean;
  isStagingSample: boolean;
  isRequestingCosign: boolean;
  isSettlingNetted: boolean;
  stagedBatch: StagedNettedBatchState | null;
  makerCosign: MakerNettingCosignState | null;
  nettedError: string | null;
  lastNettedReceipt: NettedBatchReceipt | null;
  onRemoveQueuedQuote: (id: string) => void;
  onClearQueue: () => void;
  onStageOffsettingSample: () => Promise<void>;
  onBindTakerDeskPqcKey: () => Promise<void>;
  onRequestMakerCosign: () => Promise<void>;
  onExecuteNettedSettlement: () => Promise<void>;
}

export function NettingDrawer({
  isOpen,
  onClose,
  sessionMode,
  relayMode,
  activeAddress,
  hasLiveDesk,
  roomId,
  roomEpoch,
  protocolFeeBps,
  queue,
  liveCalculation,
  targetDeskName,
  consumedQuoteHashes,
  takerPqcPublicKeyHex,
  takerDeskPqcKeyBound,
  isBindingTakerPqcKey,
  isStagingSample,
  isRequestingCosign,
  isSettlingNetted,
  stagedBatch,
  makerCosign,
  nettedError,
  lastNettedReceipt,
  onRemoveQueuedQuote,
  onClearQueue,
  onStageOffsettingSample,
  onBindTakerDeskPqcKey,
  onRequestMakerCosign,
  onExecuteNettedSettlement,
}: NettingDrawerProps) {
  const [nowSec, setNowSec] = useState<number>(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    if (!isOpen) return;
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => clearInterval(timer);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const calc = stagedBatch?.calculation ?? liveCalculation;
  const partyA = calc?.partyA ?? activeAddress;
  const partyB = calc?.partyB ?? queue[0]?.quoteEntry.verified.quote.maker ?? null;
  const hasConsumedQueuedQuote = queue.some((item) =>
    consumedQuoteHashes.has(item.quoteEntry.verified.quoteHash.toLowerCase()),
  );
  const hasExpiredQueuedQuote = queue.some(
    (item) => Number(item.quoteEntry.verified.quote.deadline) <= nowSec,
  );
  const isStagedBatchExpired = Boolean(
    stagedBatch && Number(stagedBatch.batch.deadline) <= nowSec,
  );
  const needsOnchainTakerBind =
    sessionMode === 'qorex' && hasLiveDesk && !takerDeskPqcKeyBound;
  const canRequestCosign =
    Boolean(activeAddress) &&
    queue.length >= 2 &&
    Boolean(calc && calc.deltas.length >= 1) &&
    !hasConsumedQueuedQuote &&
    !hasExpiredQueuedQuote &&
    !isRequestingCosign &&
    !isSettlingNetted;
  const canSettle =
    Boolean(stagedBatch) &&
    Boolean(makerCosign?.verified) &&
    makerCosign?.batchHash.toLowerCase() === stagedBatch?.batchHash.toLowerCase() &&
    !needsOnchainTakerBind &&
    !hasConsumedQueuedQuote &&
    !hasExpiredQueuedQuote &&
    !isStagedBatchExpired &&
    !isSettlingNetted;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/70 backdrop-blur-xs"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Netted Epoch Clearing Drawer"
    >
      <div
        className="flex h-full w-full max-w-2xl flex-col border-l border-[#1E2A40] bg-[#0B0F17] text-[#E6EDF7] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[#1E2A40] bg-[#0F1623] px-5 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <GitMerge className="h-4 w-4 text-cyan-400" />
              <h2 className="text-sm font-bold uppercase tracking-[0.14em] text-[#E6EDF7]">
                Netted Epoch Batch Clearing
              </h2>
              <span className="rounded border border-cyan-500/40 bg-cyan-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-cyan-200">
                DUAL ML-DSA-87
              </span>
            </div>
            <p className="mt-1 text-xs text-[#8899B4]">
              Compress 2–64 bilateral fills off-chain via QoreSeal and settle only net token deltas
              with 0 individual fill prices in EVM calldata.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Netting Drawer"
            className="rounded border border-[#1E2A40] bg-[#0B0F17] p-1.5 text-[#8899B4] hover:border-cyan-500/40 hover:text-[#E6EDF7]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-5">
          {/* Context Strip & Quick 3-Fill Offsetting Builder */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#1E2A40] bg-[#0F1623] px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[#8899B4]">
              <span>
                Room <strong className="text-[#E6EDF7]">#{roomId.toString()}</strong> (ep{' '}
                {roomEpoch.toString()})
              </span>
              <span>
                Maker:{' '}
                <strong className="text-emerald-300">
                  {targetDeskName ?? 'Any Selected Desk'}
                </strong>
              </span>
              <span>
                Mode:{' '}
                <strong className="text-cyan-300">
                  {relayMode === 'live' ? 'LIVE RELAY' : 'PQC SANDBOX'}
                </strong>
              </span>
            </div>

            <button
              type="button"
              disabled={!activeAddress || isStagingSample || isSettlingNetted}
              onClick={() => void onStageOffsettingSample()}
              className="inline-flex items-center gap-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1.5 font-mono text-[11px] font-semibold text-emerald-300 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {isStagingSample
                ? 'Sealing 3 Offsetting RFQs...'
                : 'Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)'}
            </button>
          </div>

          {nettedError && (
            <div className="flex items-start gap-2 rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
              <span>{nettedError}</span>
            </div>
          )}

          {/* 1. Queued Fills List */}
          <div className="rounded border border-[#1E2A40] bg-[#0F1623] p-3.5">
            <div className="mb-2.5 flex items-center justify-between">
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
                1. Queued Off-Chain Fills ({queue.length} / 64)
              </span>
              {queue.length > 0 && (
                <button
                  type="button"
                  onClick={onClearQueue}
                  className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-1 font-mono text-[10px] text-[#8899B4] hover:border-red-500/40 hover:text-red-300"
                >
                  <Trash2 className="h-3 w-3" />
                  Clear Batch
                </button>
              )}
            </div>

            {queue.length === 0 ? (
              <div className="rounded border border-dashed border-[#1E2A40] bg-[#0B0F17] p-5 text-center text-xs text-[#586984]">
                Queue 2 or more quotes from the same Maker via{' '}
                <strong className="text-[#8899B4]">+ Queue</strong> in the quote ladder, or click{' '}
                <strong className="text-emerald-300">
                  Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)
                </strong>{' '}
                above to generate 3 real ML-DSA-87 signed offsetting fills.
              </div>
            ) : (
              <div className="space-y-2">
                {queue.map((entry, idx) => {
                  const q = entry.quoteEntry.verified.quote;
                  const makerCfg = getTokenByAddress(q.makerToken);
                  const takerCfg = getTokenByAddress(q.takerToken);
                  const ttlLeft = Math.max(0, Number(q.deadline) - nowSec);
                  const isConsumed = consumedQuoteHashes.has(
                    entry.quoteEntry.verified.quoteHash.toLowerCase(),
                  );

                  return (
                    <div
                      key={entry.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#1E2A40] bg-[#0B0F17] px-3 py-2 font-mono text-[11px]"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded bg-cyan-500/20 px-1.5 py-0.5 text-[10px] font-bold text-cyan-200">
                          #{idx + 1}
                        </span>
                        <span className="text-emerald-300">
                          +{formatTokenAmount(q.makerAmount, makerCfg?.decimals ?? 18, 4)}{' '}
                          {makerCfg?.symbol ?? 'TOK'}
                        </span>
                        <span className="text-[#586984]">for</span>
                        <span className="text-[#E6EDF7]">
                          -{formatTokenAmount(q.takerAmount, takerCfg?.decimals ?? 18, 4)}{' '}
                          {takerCfg?.symbol ?? 'TOK'}
                        </span>
                        {isConsumed && (
                          <span className="rounded bg-red-500/20 px-1.5 py-0.5 text-[9px] text-red-300">
                            CONSUMED
                          </span>
                        )}
                        {!isConsumed && ttlLeft === 0 && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] text-amber-300">
                            EXPIRED
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1 text-[10px] text-[#8899B4]">
                          <Clock className="h-3 w-3 text-amber-400" />
                          {ttlLeft}s
                        </span>
                        <span className="text-[10px] text-[#586984]">
                          {shortHex(entry.quoteEntry.verified.quoteHash, 5, 4)}
                        </span>
                        <button
                          type="button"
                          onClick={() => onRemoveQueuedQuote(entry.id)}
                          aria-label={`Remove fill ${idx + 1}`}
                          className="rounded border border-[#1E2A40] p-1 text-[#8899B4] hover:border-red-500/40 hover:text-red-300"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* 2. Gross Legs vs Compressed NetDelta[] */}
          {calc && (
            <div className="space-y-3 rounded border border-cyan-500/35 bg-[#0F1623] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-cyan-200">
                  2. Gross Legs vs Compressed NetDelta[]
                </span>
                <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-emerald-300">
                  {calc.fillCount} trades ({calc.grossLegCount} gross) → {calc.netDeltaCount} net
                  delta{calc.netDeltaCount === 1 ? '' : 's'} — 0 fill prices in calldata
                </span>
              </div>

              {/* Gross vs Net per-token table */}
              <div className="overflow-x-auto rounded border border-[#1E2A40] bg-[#0B0F17]">
                <table className="w-full text-left font-mono text-[11px] tabular-nums">
                  <thead className="border-b border-[#1E2A40] bg-[#0F1623]/80 text-[10px] uppercase tracking-wider text-[#586984]">
                    <tr>
                      <th className="px-3 py-2">Token</th>
                      <th className="px-3 py-2 text-right">Gross A → B</th>
                      <th className="px-3 py-2 text-right">Gross B → A</th>
                      <th className="px-3 py-2 text-right">On-Chain Net Delta</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1E2A40]/70">
                    {calc.tokenFlows.map((flow) => {
                      const tok = getTokenByAddress(flow.token);
                      const dec = tok?.decimals ?? 18;
                      const sym = tok?.symbol ?? shortHex(flow.token, 4, 4);
                      const netDir = flow.netDelta
                        ? flow.netDelta.from.toLowerCase() === partyA?.toLowerCase()
                          ? 'A → B'
                          : 'B → A'
                        : 'CANCELLED';

                      return (
                        <tr key={flow.token}>
                          <td className="px-3 py-2 font-semibold text-[#E6EDF7]">{sym}</td>
                          <td className="px-3 py-2 text-right text-[#8899B4]">
                            {formatTokenAmount(flow.grossAtoB, dec, 4)}
                          </td>
                          <td className="px-3 py-2 text-right text-[#8899B4]">
                            {formatTokenAmount(flow.grossBtoA, dec, 4)}
                          </td>
                          <td className="px-3 py-2 text-right">
                            {flow.netDelta ? (
                              <span className="font-semibold text-emerald-300">
                                {netDir} {formatTokenAmount(flow.netDelta.amount, dec, 4)} {sym}
                              </span>
                            ) : (
                              <span className="text-cyan-300">0 (100% netted)</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* EVM Calldata Preview */}
              {calc.deltas.length === 0 ? (
                <div className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  All queued flows cancelled to 0 net delta. Add another fill so at least 1
                  non-zero <code className="font-mono">NetDelta</code> remains for on-chain
                  settlement.
                </div>
              ) : (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-[#8899B4]">
                    <span>EVM Calldata Payload (`settleNettedEpoch` NetDelta[])</span>
                    <span className="font-mono text-emerald-300">
                      Individual fill prices: HIDDEN (QoreSeal Audit Only)
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {calc.deltas.map((d) => {
                      const tok = getTokenByAddress(d.token);
                      const dec = tok?.decimals ?? 18;
                      const sym = tok?.symbol ?? shortHex(d.token, 4, 4);
                      const fee =
                        protocolFeeBps > 0
                          ? (d.amount * BigInt(protocolFeeBps)) / 10_000n
                          : 0n;
                      const fromLabel =
                        d.from.toLowerCase() === partyA?.toLowerCase() ? 'Party A (You)' : 'Party B (Maker)';
                      const toLabel =
                        d.to.toLowerCase() === partyB?.toLowerCase() ? 'Party B (Maker)' : 'Party A (You)';

                      return (
                        <div
                          key={`${d.token}-${d.from}`}
                          className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2.5 font-mono text-[11px]"
                        >
                          <div className="flex items-center justify-between text-[10px] text-[#8899B4]">
                            <span>{fromLabel}</span>
                            <ArrowRight className="h-3 w-3 text-cyan-400" />
                            <span>{toLabel}</span>
                          </div>
                          <div className="mt-1 text-sm font-bold text-emerald-300">
                            {formatTokenAmount(d.amount, dec, 4)} {sym}
                          </div>
                          {fee > 0n && (
                            <div className="mt-0.5 text-[10px] text-[#8899B4]">
                              Fee ({protocolFeeBps} bps): {formatTokenAmount(fee, dec, 4)} {sym}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 3. Dual ML-DSA-87 Co-Sign & Settle Controls */}
          <div className="space-y-3 rounded border border-[#1E2A40] bg-[#0F1623] p-3.5">
            <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
              3. Dual ML-DSA-87 Co-Signature &amp; Audit Sealing
            </div>

            {/* Step 3a: Maker Co-Signature */}
            <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EDF7]">
                  <Lock className="h-3.5 w-3.5 text-cyan-400" />
                  <span>Party B (Maker) ML-DSA-87 Co-Signature</span>
                </div>
                {makerCosign?.verified ? (
                  <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    <CheckCircle2 className="h-3 w-3" />
                    VERIFIED (4,627 B)
                  </span>
                ) : (
                  <span className="rounded border border-[#1E2A40] bg-[#0F1623] px-2 py-0.5 font-mono text-[10px] text-[#8899B4]">
                    PENDING
                  </span>
                )}
              </div>

              {stagedBatch && makerCosign?.verified && (
                <div className="grid grid-cols-1 gap-1.5 font-mono text-[10px] text-[#8899B4]">
                  <div className="truncate">
                    batchHash: <span className="text-cyan-300">{stagedBatch.batchHash}</span>
                  </div>
                  <div className="truncate">
                    makerPqcKeyHash:{' '}
                    <span className="text-emerald-300">{makerCosign.pqcKeyHash}</span>
                  </div>
                  <div className="truncate">
                    auditBundleHash:{' '}
                    <span className="text-[#E6EDF7]">{stagedBatch.auditBundleHash}</span>
                  </div>
                </div>
              )}

              <button
                type="button"
                disabled={!canRequestCosign}
                onClick={() => void onRequestMakerCosign()}
                className="inline-flex w-full items-center justify-center gap-2 rounded border border-cyan-500/40 bg-cyan-500/15 px-3 py-2 text-xs font-bold uppercase tracking-wider text-cyan-200 transition hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ShieldCheck className="h-4 w-4" />
                {isRequestingCosign
                  ? 'Sealing Proposal & Awaiting Maker ML-DSA-87 Co-Sign...'
                  : makerCosign?.verified
                    ? 'Re-Seal & Refresh Maker ML-DSA-87 Co-Signature'
                    : 'Seal Audit Bundle & Request Maker ML-DSA-87 Co-Sign'}
              </button>
            </div>

            {/* Step 3b: Taker Signature & On-Chain / Sandbox Settle */}
            <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EDF7]">
                  <KeyRound className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Party A (Taker) ML-DSA-87 Key &amp; Final Clear</span>
                </div>
                <span
                  className={`rounded px-2 py-0.5 font-mono text-[10px] font-semibold ${
                    needsOnchainTakerBind
                      ? 'border border-amber-500/40 bg-amber-500/15 text-amber-200'
                      : 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  }`}
                >
                  {needsOnchainTakerBind ? 'BIND REQUIRED ON DESK' : 'TAKER ML-DSA-87 READY'}
                </span>
              </div>

              {takerPqcPublicKeyHex && (
                <div className="truncate font-mono text-[10px] text-[#586984]">
                  Taker PubKey: {shortHex(takerPqcPublicKeyHex, 10, 6)} (2,592 B)
                </div>
              )}

              {needsOnchainTakerBind && (
                <button
                  type="button"
                  disabled={isBindingTakerPqcKey}
                  onClick={() => void onBindTakerDeskPqcKey()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded border border-amber-500/40 bg-amber-500/15 px-3 py-2 text-xs font-bold uppercase tracking-wider text-amber-200 transition hover:bg-amber-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <KeyRound className="h-4 w-4" />
                  {isBindingTakerPqcKey
                    ? 'Binding Taker ML-DSA-87 Key on QoreDarkDesk...'
                    : 'Bind Session ML-DSA-87 Key on QoreDarkDesk (registerDeskPqcKey)'}
                </button>
              )}

              {(hasExpiredQueuedQuote || isStagedBatchExpired) && (
                <p className="font-mono text-[10px] text-amber-300">
                  Queued quote or staged batch TTL expired — remove expired fills and stage fresh
                  quotes to settle.
                </p>
              )}

              <button
                type="button"
                disabled={!canSettle}
                onClick={() => void onExecuteNettedSettlement()}
                className="inline-flex w-full items-center justify-center gap-2 rounded bg-emerald-500 px-4 py-2.5 text-xs font-bold uppercase tracking-wider text-[#070B12] shadow transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <GitMerge className="h-4 w-4" />
                {isSettlingNetted
                  ? 'Verifying Dual ML-DSA-87 & Clearing Netted Epoch...'
                  : hasExpiredQueuedQuote || isStagedBatchExpired
                    ? 'Batch or Quote Expired — Re-Stage Fills'
                    : 'Sign Taker ML-DSA-87 & Settle Netted Epoch'}
              </button>
            </div>
          </div>

          {/* 4. Last Netted Receipt */}
          {lastNettedReceipt && (
            <div className="rounded border border-emerald-500/40 bg-emerald-500/10 p-3.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-emerald-300">
                  <CheckCircle2 className="h-4 w-4" />
                  Netted Epoch Settled ({lastNettedReceipt.fillCount} fills →{' '}
                  {lastNettedReceipt.deltaCount} net delta
                  {lastNettedReceipt.deltaCount === 1 ? '' : 's'})
                </span>
                {lastNettedReceipt.txHash ? (
                  <a
                    href={explorerTxUrl(lastNettedReceipt.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-300 underline"
                  >
                    tx {shortHex(lastNettedReceipt.txHash, 5, 4)}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                ) : (
                  <span className="font-mono text-[10px] text-sky-300">
                    SANDBOX DUAL ML-DSA-87 VERIFIED
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 gap-1.5 font-mono text-[10px] text-[#8899B4]">
                <div className="truncate">
                  batchId: <span className="text-[#E6EDF7]">{lastNettedReceipt.batchId}</span>
                </div>
                <div className="truncate">
                  auditBundleHash:{' '}
                  <span className="text-cyan-300">{lastNettedReceipt.auditBundleHash}</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
