'use client';

import { useEffect, useState } from 'react';
import type { Hex } from 'viem';
import {
  AlertOctagon,
  Bug,
  CheckCircle2,
  ExternalLink,
  EyeOff,
  FileCheck2,
  FileSearch,
  Lock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import {
  CHAIN_CONFIG,
  deserializeQuoteEnvelope,
  type SealedEnvelope,
} from '@qoredark/shared';
import {
  SANDBOX_MAKER_SEEDS,
  deriveDeterministicIdentity,
  explorerTxUrl,
  getDefaultAuditorIdentity,
  getTokenByAddress,
  shortHex,
} from '../lib/qorechain';
import {
  attemptRivalDecryption,
  flipCiphertextByte,
  formatEffectivePrice,
  formatTokenAmount,
  inspectAuditBundle,
  type AuditInspectionResult,
  type DecryptedDeskQuote,
  type RivalDecryptResult,
  type SettledTradeReceipt,
  type WiretapFeedEvent,
} from '../lib/deskClient';

type InspectorTabKey = 'taker' | 'wiretap' | 'auditor';

const RIVAL_KEY_OPTIONS = [
  { label: 'Bastion Block Desk', seed: SANDBOX_MAKER_SEEDS.bastion },
  { label: 'Atlas Tight Desk', seed: SANDBOX_MAKER_SEEDS.atlas },
  { label: 'Vanguard RWA Desk', seed: SANDBOX_MAKER_SEEDS.vanguard },
] as const;

export interface InspectorTabsProps {
  deskAddress: `0x${string}`;
  roomEpoch: bigint;
  rankedQuotes: DecryptedDeskQuote[];
  settledReceipt: SettledTradeReceipt | null;
  wiretapEvents: WiretapFeedEvent[];
  auditEnvelope: SealedEnvelope | null;
  auditBundleHash: Hex | null;
  onchainAnchoredHash: Hex | null;
  onFetchRemoteAudit: (tradeId: Hex) => Promise<{
    envelope: SealedEnvelope;
    anchoredHash: Hex;
  } | null>;
}

export function InspectorTabs({
  deskAddress,
  roomEpoch,
  rankedQuotes,
  settledReceipt,
  wiretapEvents,
  auditEnvelope,
  auditBundleHash,
  onchainAnchoredHash,
  onFetchRemoteAudit,
}: InspectorTabsProps) {
  const [activeTab, setActiveTab] = useState<InspectorTabKey>('taker');
  const [rivalSeed, setRivalSeed] = useState<string>(RIVAL_KEY_OPTIONS[0].seed);
  const [rivalProof, setRivalProof] = useState<{
    envelopeId: Hex;
    rivalLabel: string;
    result: RivalDecryptResult;
  } | null>(null);

  const [auditInspection, setAuditInspection] = useState<AuditInspectionResult | null>(null);
  const [tamperedEnvelope, setTamperedEnvelope] = useState<SealedEnvelope | null>(null);
  const [isCheckingAudit, setIsCheckingAudit] = useState(false);

  useEffect(() => {
    setAuditInspection(null);
    setTamperedEnvelope(null);
  }, [auditBundleHash, settledReceipt?.tradeId]);

  const quoteWiretapEvents = wiretapEvents.filter((e) => e.channel === 'quote');
  const latestQuoteWiretap = quoteWiretapEvents[quoteWiretapEvents.length - 1] ?? null;

  const handleRivalDecrypt = async (event: WiretapFeedEvent) => {
    const rivalId = deriveDeterministicIdentity(rivalSeed);
    const rivalOption = RIVAL_KEY_OPTIONS.find((r) => r.seed === rivalSeed);
    const quoteEnv = deserializeQuoteEnvelope(event.envelope);
    const epochArg = quoteEnv.roomId === 0n ? undefined : roomEpoch;
    const result = await attemptRivalDecryption(
      quoteEnv,
      rivalId.kemKeys,
      CHAIN_CONFIG.evmChainId,
      deskAddress,
      epochArg,
    );
    setRivalProof({
      envelopeId: quoteEnv.envelopeId,
      rivalLabel: rivalOption?.label ?? 'Rival Maker',
      result,
    });
  };

  const handleInspectAudit = async (tamper = false) => {
    setIsCheckingAudit(true);
    try {
      const auditor = getDefaultAuditorIdentity();
      let targetEnvelope = auditEnvelope;
      let targetHash = onchainAnchoredHash ?? auditBundleHash;

      if ((!targetEnvelope || !targetHash) && settledReceipt) {
        const fetched = await onFetchRemoteAudit(settledReceipt.tradeId);
        if (fetched) {
          targetEnvelope = fetched.envelope;
          targetHash = fetched.anchoredHash;
        }
      }

      if (!targetEnvelope || !targetHash) return;

      const envToCheck = tamper
        ? {
            ...targetEnvelope,
            ciphertextHex: flipCiphertextByte(targetEnvelope.ciphertextHex, 3),
          }
        : targetEnvelope;

      setTamperedEnvelope(tamper ? envToCheck : null);
      const inspection = await inspectAuditBundle(envToCheck, targetHash, auditor.kemKeys);
      setAuditInspection(inspection);
    } finally {
      setIsCheckingAudit(false);
    }
  };

  const bestQuote = rankedQuotes[0] ?? null;

  return (
    <section className="rounded-2xl border border-[#E2E8F0] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      {/* Header & Perspective Switcher */}
      <div className="flex flex-col gap-3 border-b border-[#E2E8F0] p-5 xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0">
          <h2 className="font-display text-[15px] font-semibold tracking-[-0.015em] text-[#0F172A]">
            3-Perspective Cryptographic Inspector
          </h2>
          <p className="mt-1 max-w-[54ch] text-xs leading-relaxed text-[#475569]">
            Verify confidentiality across Taker Desk, Rival Wiretap, and Auditor views.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Cryptographic Inspector Perspectives"
          className="inline-flex shrink-0 flex-wrap gap-1 rounded-full border border-[#E2E8F0] bg-[#F1F5F9] p-1 sm:flex-nowrap"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'taker'}
            onClick={() => setActiveTab('taker')}
            className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === 'taker'
                ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
            }`}
          >
            <FileCheck2
              className={`h-3.5 w-3.5 ${activeTab === 'taker' ? 'text-[#0F766E]' : 'text-current'}`}
              strokeWidth={1.75}
            />
            Taker Desk
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'wiretap'}
            onClick={() => setActiveTab('wiretap')}
            className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === 'wiretap'
                ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
            }`}
          >
            <EyeOff
              className={`h-3.5 w-3.5 ${activeTab === 'wiretap' ? 'text-[#B45309]' : 'text-current'}`}
              strokeWidth={1.75}
            />
            Rival Wiretap ({wiretapEvents.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'auditor'}
            onClick={() => setActiveTab('auditor')}
            className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors ${
              activeTab === 'auditor'
                ? 'border-[#CBD5E1] bg-white text-[#0C0D0D] shadow-[0_1px_2px_rgba(15,23,42,0.05)]'
                : 'border-transparent text-[#475569] hover:text-[#0C0D0D]'
            }`}
          >
            <FileSearch
              className={`h-3.5 w-3.5 ${activeTab === 'auditor' ? 'text-[#0F766E]' : 'text-current'}`}
              strokeWidth={1.75}
            />
            Compliance Auditor
          </button>
        </div>
      </div>

      {/* TAB 1: TAKER DESK */}
      {activeTab === 'taker' && (
        <div className="space-y-4 p-5">
          {settledReceipt && (
            <div className="space-y-3 rounded-xl border border-[#99F6E4] bg-[#F0FDFA] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#0B3D2E]">
                  <ShieldCheck className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                  Winning Execution Receipt
                </span>
                {settledReceipt.txHash ? (
                  <a
                    href={explorerTxUrl(settledReceipt.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-[#0F766E] underline underline-offset-2"
                  >
                    explore.qore.network/tx/{shortHex(settledReceipt.txHash, 5, 4)}
                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                  </a>
                ) : (
                  <span className="rounded-full border border-[#99F6E4] bg-white px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                    Demo PQC Receipt (ML-KEM + ML-DSA-87)
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 divide-y divide-[#99F6E4]/80 border-t border-[#99F6E4]/80 pt-3 font-mono text-xs sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                <div className="py-1 sm:pr-3">
                  <div className="font-sans text-xs font-medium text-[#0F766E]">Anchored tradeId</div>
                  <div className="mt-1 truncate text-[#0C0D0D]">{settledReceipt.tradeId}</div>
                </div>
                <div className="py-1 sm:px-3">
                  <div className="font-sans text-xs font-medium text-[#0F766E]">
                    Winning quoteHash
                  </div>
                  <div className="mt-1 truncate text-[#0C0D0D]">{settledReceipt.quoteHash}</div>
                </div>
                <div className="py-1 sm:pl-3">
                  <div className="font-sans text-xs font-medium text-[#0F766E]">
                    auditBundleHash (keccak256)
                  </div>
                  <div className="mt-1 truncate text-[#0B3D2E]">
                    {settledReceipt.auditBundleHash}
                  </div>
                </div>
              </div>
            </div>
          )}

          {rankedQuotes.length === 0 ? (
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-6 text-center text-xs text-[#475569]">
              No decrypted quotes in session yet. Broadcast a sealed RFQ to inspect ranked Maker
              desks and cryptographic signatures.
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto border-y border-[#E2E8F0] bg-white">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#E2E8F0] bg-[#F1F5F9] text-xs font-medium text-[#475569]">
                  <tr>
                    <th className="px-5 py-2.5 font-medium">Rank</th>
                    <th className="px-3.5 py-2.5 font-medium">Desk</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Effective Price</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Delta vs #1</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">ML-DSA-87 Sig</th>
                    <th className="px-5 py-2.5 text-right font-medium">Inv Group</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E2E8F0] font-mono text-xs tabular-nums">
                  {rankedQuotes.map((entry, idx) => {
                    const q = entry.verified.quote;
                    const makerCfg = getTokenByAddress(q.makerToken);
                    const takerCfg = getTokenByAddress(q.takerToken);
                    const priceStr = formatEffectivePrice(
                      q.makerAmount,
                      makerCfg?.decimals ?? 18,
                      q.takerAmount,
                      takerCfg?.decimals ?? 18,
                      4,
                    );
                    let deltaBps = '0.0 bps';
                    if (bestQuote && idx > 0) {
                      const bestQ = bestQuote.verified.quote;
                      const bestCross = bestQ.makerAmount * q.takerAmount;
                      const currCross = q.makerAmount * bestQ.takerAmount;
                      if (bestCross > 0n) {
                        const diffBps = Number(((bestCross - currCross) * 100_000n) / bestCross) / 10;
                        deltaBps = `-${diffBps.toFixed(1)} bps`;
                      }
                    }

                    return (
                      <tr key={entry.id} className="transition-colors hover:bg-[#F8FAFC]">
                        <td className="px-5 py-2.5">
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-semibold ${
                              idx === 0
                                ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                                : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#475569]'
                            }`}
                          >
                            #{idx + 1}
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5 font-sans font-semibold text-[#0C0D0D]">
                          {entry.deskName}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-semibold text-[#0F766E]">
                          {priceStr} {makerCfg?.symbol}/{takerCfg?.symbol}
                        </td>
                        <td className="px-3.5 py-2.5 text-right text-[#475569]">{deltaBps}</td>
                        <td className="px-3.5 py-2.5 text-right font-medium text-[#0F766E]">
                          {entry.verified.makerSignature.length}B OK
                        </td>
                        <td className="px-5 py-2.5 text-right text-[#0F172A]">
                          #{q.inventoryGroupId.toString()}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: RIVAL MAKER / WIRETAP */}
      {activeTab === 'wiretap' && (
        <div className="space-y-4 p-5">
          <div className="flex flex-col gap-3 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h3 className="text-xs font-semibold text-[#0F172A]">
                Zero-Trust Relay Wiretap &amp; Rival Decryption Proof
              </h3>
              <p className="mt-1 max-w-[65ch] text-xs leading-relaxed text-[#475569]">
                The blind relay observes only QoreSeal ciphertexts. Attempt to open a Maker quote
                using a rival Maker&apos;s ML-KEM-1024 secret key.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Select Rival Maker Key"
                value={rivalSeed}
                onChange={(e) => setRivalSeed(e.target.value)}
                className="min-h-[40px] rounded-xl border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-xs text-[#0F172A] focus:border-[#0F172A] focus:outline-none"
              >
                {RIVAL_KEY_OPTIONS.map((opt) => (
                  <option key={opt.seed} value={opt.seed}>
                    Rival: {opt.label}
                  </option>
                ))}
              </select>
              {latestQuoteWiretap && (
                <button
                  type="button"
                  onClick={() => handleRivalDecrypt(latestQuoteWiretap)}
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2 text-xs font-semibold text-[#B45309] transition-colors hover:bg-[#FEF3C7]"
                >
                  <Lock className="h-4 w-4" strokeWidth={1.75} />
                  Attempt Decrypt as Rival Maker
                </button>
              )}
            </div>
          </div>

          {rivalProof && (
            <div
              className={`rounded-xl border p-4 ${
                !rivalProof.result.decrypted
                  ? 'border-[#99F6E4] bg-[#F0FDFA] text-[#0B3D2E]'
                  : 'border-[#FECACA] bg-[#FEF2F2] text-[#A10E0E]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold">
                {!rivalProof.result.decrypted ? (
                  <>
                    <ShieldCheck className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                    <span>
                      Cryptographic Blindness Proven: {rivalProof.rivalLabel} cannot decrypt
                    </span>
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-4 w-4 text-[#A10E0E]" strokeWidth={1.75} />
                    <span>Decrypted (selected key was an authorized recipient)</span>
                  </>
                )}
              </div>
              {!rivalProof.result.decrypted && (
                <div className="mt-2.5 border-t border-[#99F6E4]/80 pt-2.5 font-mono text-xs">
                  <div>
                    <span className="text-[#0F766E]">Thrown Error: </span>
                    <span className="font-semibold text-[#A10E0E]">
                      {rivalProof.result.errorName}
                    </span>
                  </div>
                  <div className="mt-1 break-all text-[#0B3D2E]">{rivalProof.result.error}</div>
                </div>
              )}
            </div>
          )}

          {wiretapEvents.length === 0 ? (
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-6 text-center text-xs text-[#475569]">
              Wiretap buffer is empty. Broadcast an RFQ to observe live opaque ML-KEM-1024 envelopes.
            </div>
          ) : (
            <div className="-mx-5 max-h-80 divide-y divide-[#E2E8F0] overflow-y-auto border-y border-[#E2E8F0] bg-white">
              {[...wiretapEvents].reverse().map((evt, index) => (
                <div
                  key={`${evt.envelope.envelopeId}-${evt.channel}-${index}`}
                  className="p-4 transition-colors hover:bg-[#F8FAFC]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                      <span
                        className={`rounded-full border px-2.5 py-0.5 text-xs font-semibold uppercase ${
                          evt.channel === 'quote'
                            ? 'border-[#FDE68A] bg-[#FFFBEB] text-[#B45309]'
                            : evt.channel === 'audit'
                              ? 'border-[#99F6E4] bg-[#F0FDFA] text-[#0F766E]'
                              : evt.channel === 'netting-propose' ||
                                  evt.channel === 'netting-cosign'
                                ? 'border-[#CBD5E1] bg-[#F1F5F9] text-[#0F172A]'
                                : 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                        }`}
                      >
                        {evt.channel}
                      </span>
                      <span className="font-medium text-[#0C0D0D]">
                        envId {shortHex(evt.envelope.envelopeId, 6, 4)}
                      </span>
                      <span className="text-[#475569] tabular-nums">
                        room {evt.envelope.roomId} · ep {evt.envelope.roomEpoch}
                      </span>
                      <span className="font-medium text-[#0F766E] tabular-nums">
                        {Math.floor((evt.envelope.ciphertextHex.length - 2) / 2)} bytes
                      </span>
                    </div>

                    {evt.channel === 'quote' && (
                      <button
                        type="button"
                        onClick={() => handleRivalDecrypt(evt)}
                        className="inline-flex min-h-[34px] items-center rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-3 py-1 font-mono text-xs font-medium text-[#B45309] transition-colors hover:bg-[#FEF3C7]"
                      >
                        Attempt Decrypt as Rival
                      </button>
                    )}
                  </div>

                  <div className="mt-2.5 truncate rounded-lg border border-[#E2E8F0] bg-[#F1F5F9] px-3 py-2 font-mono text-xs text-[#475569]">
                    {evt.envelope.ciphertextHex}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 3: COMPLIANCE AUDITOR */}
      {activeTab === 'auditor' && (
        <div className="space-y-4 p-5">
          <div className="flex flex-col gap-3 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h3 className="text-xs font-semibold text-[#0F172A]">
                Auditor Best-Execution Bundle &amp; Integrity Anchor Proof
              </h3>
              <p className="mt-1 font-mono text-xs text-[#475569]">
                Auditor KEM Key Hash:{' '}
                <span className="font-semibold text-[#0F766E]">
                  {shortHex(getDefaultAuditorIdentity().kemKeyHash, 8, 6)}
                </span>
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isCheckingAudit || (!auditEnvelope && !settledReceipt)}
                onClick={() => handleInspectAudit(false)}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-full bg-[#0C0D0D] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-white disabled:text-[#64748B]"
              >
                <ShieldCheck className="h-4 w-4 text-[#1C9BB8]" strokeWidth={1.75} />
                {isCheckingAudit ? 'Verifying...' : 'Verify & Unseal Audit Bundle'}
              </button>

              <button
                type="button"
                disabled={isCheckingAudit || (!auditEnvelope && !settledReceipt)}
                onClick={() => handleInspectAudit(true)}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-full border border-[#FECACA] bg-[#FEF2F2] px-4 py-2 text-xs font-semibold text-[#A10E0E] transition-colors hover:bg-[#FEE2E2] disabled:cursor-not-allowed disabled:border-[#CBD5E1] disabled:bg-white disabled:text-[#64748B]"
              >
                <Bug className="h-4 w-4" strokeWidth={1.75} />
                Flip 1 Ciphertext Byte (Tamper Test)
              </button>

              {tamperedEnvelope && (
                <button
                  type="button"
                  onClick={() => handleInspectAudit(false)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
                >
                  <RotateCcw className="h-4 w-4" strokeWidth={1.75} />
                  Restore Authentic
                </button>
              )}
            </div>
          </div>

          {!auditEnvelope && !settledReceipt ? (
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-6 text-center text-xs text-[#475569]">
              Settle an Atomic DvP, Split-Tranche Escrow, or Netted Epoch first to seal the
              Best-Execution bundle to the Compliance Auditor&apos;s ML-KEM-1024 key and anchor its
              keccak256 hash.
            </div>
          ) : auditInspection ? (
            auditInspection.hashMatched ? (
              <div className="space-y-3 rounded-xl border border-[#99F6E4] bg-[#F0FDFA] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#0B3D2E]">
                    <CheckCircle2 className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                    Cryptographic Proof: keccak256(ciphertext) === anchoredAudits[tradeId]
                  </span>
                  <span className="rounded-full border border-[#99F6E4] bg-white px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                    Unsealed with Auditor ML-KEM-1024 Key
                  </span>
                </div>

                <div className="grid grid-cols-1 divide-y divide-[#99F6E4]/80 border-t border-[#99F6E4]/80 pt-3 font-mono text-xs sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="py-1 sm:pr-3">
                    <div className="font-sans text-xs font-medium text-[#0F766E]">Anchored Hash</div>
                    <div className="mt-1 truncate text-[#0C0D0D]">
                      {auditInspection.onchainHash}
                    </div>
                  </div>
                  <div className="py-1 sm:pl-3">
                    <div className="font-sans text-xs font-medium text-[#0F766E]">
                      Computed keccak256
                    </div>
                    <div className="mt-1 truncate font-semibold text-[#0F766E]">
                      {auditInspection.computedHash}
                    </div>
                  </div>
                </div>

                {auditInspection.bundle.settlementMode === 'netted' && (
                  <div className="border-t border-[#99F6E4]/80 pt-3 font-mono text-xs text-[#0B3D2E]">
                    <span className="font-semibold">Netted Epoch Audit: </span>
                    {auditInspection.bundle.allQuotes.filter((q) => q.selected).length} itemized
                    off-chain fills anchored under batch{' '}
                    {shortHex(
                      auditInspection.bundle.tradeId ?? auditInspection.bundle.rfq.rfqId,
                      6,
                      4,
                    )}{' '}
                    (hidden from public EVM calldata)
                  </div>
                )}

                <div className="-mx-4 overflow-x-auto border-t border-[#99F6E4]/80 bg-white/80">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#99F6E4]/70 bg-[#ECFDF5] text-xs font-medium text-[#0F766E]">
                      <tr>
                        <th className="px-4 py-2.5 font-medium">Status</th>
                        <th className="px-3.5 py-2.5 font-medium">Maker</th>
                        <th className="px-3.5 py-2.5 text-right font-medium">Maker Offer</th>
                        <th className="px-4 py-2.5 text-right font-medium">Quote Hash</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#E2E8F0] font-mono text-xs tabular-nums">
                      {auditInspection.bundle.allQuotes.map((rec) => {
                        const tok = getTokenByAddress(rec.quote.makerToken);
                        return (
                          <tr key={rec.quoteHash}>
                            <td className="px-4 py-2.5">
                              {rec.selected ? (
                                <span className="inline-flex rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-2.5 py-0.5 text-xs font-semibold text-[#0F766E]">
                                  Winner
                                </span>
                              ) : (
                                <span className="inline-flex rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-2.5 py-0.5 text-xs text-[#475569]">
                                  Losing (Sealed)
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 text-[#0C0D0D]">
                              {shortHex(rec.quote.maker, 6, 4)}
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-semibold text-[#0C0D0D]">
                              {formatTokenAmount(rec.quote.makerAmount, tok?.decimals ?? 18, 4)}{' '}
                              {tok?.symbol ?? ''}
                            </td>
                            <td className="px-4 py-2.5 text-right text-[#475569]">
                              {shortHex(rec.quoteHash, 6, 4)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-4 text-[#A10E0E]">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#A10E0E]">
                  <AlertOctagon className="h-4 w-4" strokeWidth={1.75} />
                  Tamper Detected: {auditInspection.errorName} fired before decryption
                </div>
                <p className="text-xs leading-relaxed text-[#A10E0E]">{auditInspection.error}</p>
                <div className="grid grid-cols-1 divide-y divide-[#FECACA] border-t border-[#FECACA] pt-3 font-mono text-xs sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="py-1 sm:pr-3">
                    <div className="font-sans text-xs font-medium text-[#A10E0E]">
                      Expected On-Chain Anchor
                    </div>
                    <div className="mt-1 truncate font-semibold text-[#0F766E]">
                      {auditInspection.onchainHash}
                    </div>
                  </div>
                  <div className="py-1 sm:pl-3">
                    <div className="font-sans text-xs font-medium text-[#A10E0E]">
                      Tampered Ciphertext keccak256
                    </div>
                    <div className="mt-1 truncate font-semibold text-[#A10E0E]">
                      {auditInspection.computedHash}
                    </div>
                  </div>
                </div>
              </div>
            )
          ) : (
            <div className="rounded-xl border border-[#E2E8F0] bg-[#F1F5F9] p-4 text-xs leading-relaxed text-[#475569]">
              Audit bundle sealed ({shortHex(auditBundleHash ?? '0x', 8, 6)}). Click{' '}
              <strong className="font-semibold text-[#0C0D0D]">Verify &amp; Unseal Audit Bundle</strong>{' '}
              to verify against the anchor and decrypt locally, or click{' '}
              <strong className="font-semibold text-[#A10E0E]">Flip 1 Ciphertext Byte</strong> to
              prove tamper rejection.
            </div>
          )}
        </div>
      )}
    </section>
  );
}
