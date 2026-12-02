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
  Trash2,
  X,
  Zap,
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
      className="fixed inset-0 z-50 flex justify-end bg-[#0F172A]/40 backdrop-blur-sm"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Netted Epoch Clearing Drawer"
    >
      <div
        className="flex h-full w-full max-w-2xl flex-col border-l border-[#E2E8F0] bg-white text-[#0C0D0D] shadow-[-8px_0_32px_rgba(15,23,42,0.10)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] bg-[#F7F8FA] px-5 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <GitMerge className="h-4 w-4 text-[#FF4D1C]" strokeWidth={1.75} />
              <h2 className="font-display text-base font-semibold tracking-[-0.02em] text-[#0C0D0D]">
                Netted Epoch Batch Clearing
              </h2>
              <span className="rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                Dual ML-DSA-87
              </span>
            </div>
            <p className="mt-1 max-w-[60ch] text-xs leading-relaxed text-[#475569]">
              Compress 2 to 64 bilateral fills off-chain via QoreSeal and settle only net token
              deltas with zero individual fill prices in EVM calldata.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Netting Drawer"
            className="inline-flex min-h-[38px] min-w-[38px] items-center justify-center rounded-full border border-[#CBD5E1] bg-white text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#0C0D0D]"
          >
            <X className="h-4 w-4" strokeWidth={1.75} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 divide-y divide-[#E2E8F0] overflow-y-auto">
          {/* Context Strip & Quick 3-Fill Offsetting Builder */}
          <div className="space-y-3 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-3 font-mono text-xs text-[#475569]">
                <span>
                  Room <strong className="text-[#0C0D0D]">#{roomId.toString()}</strong> (ep{' '}
                  {roomEpoch.toString()})
                </span>
                <span>
                  Maker:{' '}
                  <strong className="font-sans font-semibold text-[#0F766E]">
                    {targetDeskName ?? 'Any Selected Desk'}
                  </strong>
                </span>
                <span>
                  Mode:{' '}
                  <strong className="text-[#0F172A]">
                    {relayMode === 'live' ? 'Live Relay' : 'PQC Sandbox'}
                  </strong>
                </span>
              </div>

              <button
                type="button"
                disabled={!activeAddress || isStagingSample || isSettlingNetted}
                onClick={() => void onStageOffsettingSample()}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-4 py-1.5 text-xs font-semibold text-[#0F172A] transition-colors hover:bg-[#E2E8F0] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Zap className="h-4 w-4 text-[#B45309]" strokeWidth={1.75} />
                {isStagingSample
                  ? 'Sealing 3 Offsetting RFQs...'
                  : 'Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)'}
              </button>
            </div>

            {nettedError && (
              <div className="flex items-start gap-2 rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-xs text-[#A10E0E]">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span>{nettedError}</span>
              </div>
            )}
          </div>

          {/* Queued Fills List */}
          <div className="space-y-3 p-5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[13px] font-semibold text-[#0F172A]">
                Queued Off-Chain Fills ({queue.length} / 64)
              </h3>
              {queue.length > 0 && (
                <button
                  type="button"
                  onClick={onClearQueue}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-[#FECACA] bg-[#FEF2F2] px-3 py-1 text-xs font-medium text-[#A10E0E] transition-colors hover:bg-[#FEE2E2]"
                >
                  <Trash2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Clear Batch
                </button>
              )}
            </div>

            {queue.length === 0 ? (
              <div className="rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-5 text-center text-xs leading-relaxed text-[#475569]">
                Queue 2 or more quotes from the same Maker via{' '}
                <strong className="text-[#0C0D0D]">+ Queue</strong> in the quote ladder, or click{' '}
                <strong className="text-[#0F766E]">
                  Stage 3 Offsetting Fills (+10 / -6 / +2 fETH)
                </strong>{' '}
                above to generate 3 real ML-DSA-87 signed offsetting fills.
              </div>
            ) : (
              <div className="-mx-5 divide-y divide-[#E2E8F0] border-y border-[#E2E8F0] bg-[#F8FAFC]">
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
                      className="flex flex-wrap items-center justify-between gap-2 px-5 py-2.5 font-mono text-xs tabular-nums"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="rounded-full border border-[#CBD5E1] bg-white px-2 py-0.5 text-xs font-semibold text-[#0F172A]">
                          #{idx + 1}
                        </span>
                        <span className="font-semibold text-[#0F766E]">
                          +{formatTokenAmount(q.makerAmount, makerCfg?.decimals ?? 18, 4)}{' '}
                          {makerCfg?.symbol ?? 'TOK'}
                        </span>
                        <span className="font-sans text-[#475569]">for</span>
                        <span className="font-semibold text-[#0C0D0D]">
                          -{formatTokenAmount(q.takerAmount, takerCfg?.decimals ?? 18, 4)}{' '}
                          {takerCfg?.symbol ?? 'TOK'}
                        </span>
                        {isConsumed && (
                          <span className="rounded-full border border-[#FECACA] bg-[#FEF2F2] px-2 py-0.5 font-sans text-xs font-medium text-[#A10E0E]">
                            Consumed
                          </span>
                        )}
                        {!isConsumed && ttlLeft === 0 && (
                          <span className="rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2 py-0.5 font-sans text-xs font-medium text-[#B45309]">
                            Expired
                          </span>
                        )}
                      </div>

                      <div className="flex items-center gap-2.5">
                        <span className="inline-flex items-center gap-1 text-xs text-[#475569]">
                          <Clock className="h-3.5 w-3.5 text-[#B45309]" strokeWidth={1.75} />
                          {ttlLeft}s
                        </span>
                        <span className="text-xs text-[#64748B]">
                          {shortHex(entry.quoteEntry.verified.quoteHash, 5, 4)}
                        </span>
                        <button
                          type="button"
                          onClick={() => onRemoveQueuedQuote(entry.id)}
                          aria-label={`Remove fill ${idx + 1}`}
                          className="inline-flex min-h-[30px] min-w-[30px] items-center justify-center rounded-full border border-[#CBD5E1] bg-white text-[#475569] transition-colors hover:border-[#FECACA] hover:bg-[#FEF2F2] hover:text-[#A10E0E]"
                        >
                          <X className="h-3.5 w-3.5" strokeWidth={1.75} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Gross Legs vs Compressed NetDelta[] */}
          {calc && (
            <div className="space-y-3 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[13px] font-semibold text-[#0F172A]">
                  Gross Legs vs Compressed NetDelta[]
                </h3>
                <span className="rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                  {calc.fillCount} trades ({calc.grossLegCount} gross) → {calc.netDeltaCount} net
                  delta{calc.netDeltaCount === 1 ? '' : 's'} · 0 fill prices in calldata
                </span>
              </div>

              {/* Gross vs Net per-token table */}
              <div className="-mx-5 overflow-x-auto border-y border-[#E2E8F0] bg-white">
                <table className="w-full text-left font-mono text-xs tabular-nums">
                  <thead className="border-b border-[#E2E8F0] bg-[#F1F5F9] font-sans text-xs font-medium text-[#475569]">
                    <tr>
                      <th className="px-5 py-2.5 font-medium">Token</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Gross A → B</th>
                      <th className="px-3.5 py-2.5 text-right font-medium">Gross B → A</th>
                      <th className="px-5 py-2.5 text-right font-medium">On-Chain Net Delta</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E2E8F0]">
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
                          <td className="px-5 py-2.5 font-semibold text-[#0C0D0D]">{sym}</td>
                          <td className="px-3.5 py-2.5 text-right text-[#475569]">
                            {formatTokenAmount(flow.grossAtoB, dec, 4)}
                          </td>
                          <td className="px-3.5 py-2.5 text-right text-[#475569]">
                            {formatTokenAmount(flow.grossBtoA, dec, 4)}
                          </td>
                          <td className="px-5 py-2.5 text-right">
                            {flow.netDelta ? (
                              <span className="font-semibold text-[#0F766E]">
                                {netDir} {formatTokenAmount(flow.netDelta.amount, dec, 4)} {sym}
                              </span>
                            ) : (
                              <span className="font-medium text-[#0F766E]">0 (100% netted)</span>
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
                <div className="rounded-xl border border-[#FDE68A] bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#B45309]">
                  All queued flows cancelled to 0 net delta. Add another fill so at least 1
                  non-zero <code className="font-mono font-semibold">NetDelta</code> remains for
                  on-chain settlement.
                </div>
              ) : (
                <div className="space-y-2 pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#475569]">
                    <span>EVM Calldata Payload (settleNettedEpoch NetDelta[])</span>
                    <span className="font-mono font-medium text-[#0F766E]">
                      Individual fill prices hidden (QoreSeal Audit Only)
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    {calc.deltas.map((d) => {
                      const tok = getTokenByAddress(d.token);
                      const dec = tok?.decimals ?? 18;
                      const sym = tok?.symbol ?? shortHex(d.token, 4, 4);
                      const fee =
                        protocolFeeBps > 0
                          ? (d.amount * BigInt(protocolFeeBps)) / 10_000n
                          : 0n;
                      const fromLabel =
                        d.from.toLowerCase() === partyA?.toLowerCase()
                          ? 'Party A (You)'
                          : 'Party B (Maker)';
                      const toLabel =
                        d.to.toLowerCase() === partyB?.toLowerCase()
                          ? 'Party B (Maker)'
                          : 'Party A (You)';

                      return (
                        <div
                          key={`${d.token}-${d.from}`}
                          className="rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-3 font-mono text-xs tabular-nums"
                        >
                          <div className="flex items-center justify-between font-sans text-xs text-[#475569]">
                            <span>{fromLabel}</span>
                            <ArrowRight className="h-3.5 w-3.5 text-[#0F766E]" strokeWidth={1.75} />
                            <span>{toLabel}</span>
                          </div>
                          <div className="mt-1.5 text-sm font-semibold text-[#0F766E]">
                            {formatTokenAmount(d.amount, dec, 4)} {sym}
                          </div>
                          {fee > 0n && (
                            <div className="mt-1 text-xs text-[#475569]">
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

          {/* Dual ML-DSA-87 Co-Sign & Settle Controls */}
          <div className="space-y-4 p-5">
            <h3 className="text-[13px] font-semibold text-[#0F172A]">
              Dual ML-DSA-87 Co-Signature &amp; Audit Sealing
            </h3>

            {/* Step 3a: Maker Co-Signature */}
            <div className="space-y-3 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#0F172A]">
                  <Lock className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                  <span>Party B (Maker) ML-DSA-87 Co-Signature</span>
                </div>
                {makerCosign?.verified ? (
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                    <CheckCircle2 className="h-3.5 w-3.5" strokeWidth={1.75} />
                    Verified (4,627 B)
                  </span>
                ) : (
                  <span className="rounded-full border border-[#CBD5E1] bg-white px-2.5 py-0.5 font-mono text-xs text-[#475569]">
                    Pending
                  </span>
                )}
              </div>

              {stagedBatch && makerCosign?.verified && (
                <div className="space-y-1 font-mono text-xs text-[#475569]">
                  <div className="truncate">
                    batchHash:{' '}
                    <span className="font-medium text-[#0F172A]">{stagedBatch.batchHash}</span>
                  </div>
                  <div className="truncate">
                    makerPqcKeyHash:{' '}
                    <span className="font-medium text-[#0F766E]">{makerCosign.pqcKeyHash}</span>
                  </div>
                  <div className="truncate">
                    auditBundleHash:{' '}
                    <span className="font-medium text-[#0C0D0D]">
                      {stagedBatch.auditBundleHash}
                    </span>
                  </div>
                </div>
              )}

              <button
                type="button"
                disabled={!canRequestCosign}
                onClick={() => void onRequestMakerCosign()}
                className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-full border border-[#CBD5E1] bg-white px-4 py-2 text-xs font-semibold text-[#0F172A] transition-colors hover:bg-[#E2E8F0] disabled:cursor-not-allowed disabled:opacity-50"
              >
                <ShieldCheck className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                {isRequestingCosign
                  ? 'Sealing Proposal & Awaiting Maker ML-DSA-87 Co-Sign...'
                  : makerCosign?.verified
                    ? 'Re-Seal & Refresh Maker ML-DSA-87 Co-Signature'
                    : 'Seal Audit Bundle & Request Maker ML-DSA-87 Co-Sign'}
              </button>
            </div>

            {/* Step 3b: Taker Signature & On-Chain / Sandbox Settle */}
            <div className="space-y-3 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#0F172A]">
                  <KeyRound className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                  <span>Party A (Taker) ML-DSA-87 Key &amp; Final Clear</span>
                </div>
                <span
                  className={`rounded-full border px-2.5 py-0.5 font-mono text-xs font-medium ${
                    needsOnchainTakerBind
                      ? 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]'
                      : 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                  }`}
                >
                  {needsOnchainTakerBind ? 'Bind Required on Desk' : 'Taker ML-DSA-87 Ready'}
                </span>
              </div>

              {takerPqcPublicKeyHex && (
                <div className="truncate font-mono text-xs text-[#475569]">
                  Taker PubKey: {shortHex(takerPqcPublicKeyHex, 10, 6)} (2,592 B)
                </div>
              )}

              {needsOnchainTakerBind && (
                <button
                  type="button"
                  disabled={isBindingTakerPqcKey}
                  onClick={() => void onBindTakerDeskPqcKey()}
                  className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2 text-xs font-semibold text-[#B45309] transition-colors hover:bg-[#FEF3C7] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <KeyRound className="h-4 w-4" strokeWidth={1.75} />
                  {isBindingTakerPqcKey
                    ? 'Binding Taker ML-DSA-87 Key on QoreDarkDesk...'
                    : 'Bind Session ML-DSA-87 Key on QoreDarkDesk (registerDeskPqcKey)'}
                </button>
              )}

              {(hasExpiredQueuedQuote || isStagedBatchExpired) && (
                <p className="font-mono text-xs font-medium text-[#B45309]">
                  Queued quote or staged batch TTL expired. Remove expired fills and stage fresh
                  quotes to settle.
                </p>
              )}

              <button
                type="button"
                disabled={!canSettle}
                onClick={() => void onExecuteNettedSettlement()}
                className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-full bg-[#FF4D1C] px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#E03E11] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-white disabled:text-[#64748B]"
              >
                <GitMerge className="h-4 w-4" strokeWidth={1.75} />
                {isSettlingNetted
                  ? 'Verifying Dual ML-DSA-87 & Clearing Netted Epoch...'
                  : hasExpiredQueuedQuote || isStagedBatchExpired
                    ? 'Batch or Quote Expired · Re-Stage Fills'
                    : 'Sign Taker ML-DSA-87 & Settle Netted Epoch'}
              </button>
            </div>
          </div>

          {/* Last Netted Receipt */}
          {lastNettedReceipt && (
            <div className="p-5">
              <div className="space-y-2.5 rounded-xl border border-[#99F6E4] bg-[#F0FDFA] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#0B3D2E]">
                    <CheckCircle2 className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                    Netted Epoch Settled ({lastNettedReceipt.fillCount} fills →{' '}
                    {lastNettedReceipt.deltaCount} net delta
                    {lastNettedReceipt.deltaCount === 1 ? '' : 's'})
                  </span>
                  {lastNettedReceipt.txHash ? (
                    <a
                      href={explorerTxUrl(lastNettedReceipt.txHash)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-mono text-xs font-medium text-[#0F766E] underline underline-offset-2"
                    >
                      tx {shortHex(lastNettedReceipt.txHash, 5, 4)}
                      <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </a>
                  ) : (
                    <span className="font-mono text-xs font-medium text-[#0F766E]">
                      Sandbox Dual ML-DSA-87 Verified
                    </span>
                  )}
                </div>
                <div className="space-y-1 border-t border-[#99F6E4]/80 pt-2.5 font-mono text-xs text-[#0B3D2E]">
                  <div className="truncate">
                    <span className="text-[#0F766E]">batchId: </span>
                    <span>{lastNettedReceipt.batchId}</span>
                  </div>
                  <div className="truncate">
                    <span className="text-[#0F766E]">auditBundleHash: </span>
                    <span>{lastNettedReceipt.auditBundleHash}</span>
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
