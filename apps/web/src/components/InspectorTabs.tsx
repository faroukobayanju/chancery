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
    <section className="rounded-xl border border-[#243247] bg-[#0F172A]">
      {/* Header & Perspective Switcher */}
      <div className="flex flex-col gap-3 border-b border-[#243247] p-5 xl:flex-row xl:items-center xl:justify-between">
        <div className="min-w-0">
          <h2 className="font-sans text-[15px] font-semibold tracking-[-0.015em] text-[#F1F5F9]">
            3-Perspective Cryptographic Inspector
          </h2>
          <p className="mt-1 max-w-[54ch] text-xs leading-relaxed text-[#94A3B8]">
            Verify confidentiality across Taker Desk, Rival Wiretap, and Auditor views.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Cryptographic Inspector Perspectives"
          className="inline-flex shrink-0 flex-wrap gap-1 rounded-lg border border-[#243247] bg-[#0C0D0D] p-1 sm:flex-nowrap"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'taker'}
            onClick={() => setActiveTab('taker')}
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'taker'
                ? 'border-[#475569] bg-[#162033] text-[#F1F5F9]'
                : 'border-transparent text-[#94A3B8] hover:text-[#F1F5F9]'
            }`}
          >
            <FileCheck2
              className={`h-4 w-4 ${activeTab === 'taker' ? 'text-[#34D399]' : 'text-current'}`}
              strokeWidth={1.5}
            />
            Taker Desk
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'wiretap'}
            onClick={() => setActiveTab('wiretap')}
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'wiretap'
                ? 'border-[#475569] bg-[#162033] text-[#F1F5F9]'
                : 'border-transparent text-[#94A3B8] hover:text-[#F1F5F9]'
            }`}
          >
            <EyeOff
              className={`h-4 w-4 ${activeTab === 'wiretap' ? 'text-[#FFB347]' : 'text-current'}`}
              strokeWidth={1.5}
            />
            Rival Wiretap ({wiretapEvents.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'auditor'}
            onClick={() => setActiveTab('auditor')}
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
              activeTab === 'auditor'
                ? 'border-[#475569] bg-[#162033] text-[#F1F5F9]'
                : 'border-transparent text-[#94A3B8] hover:text-[#F1F5F9]'
            }`}
          >
            <FileSearch
              className={`h-4 w-4 ${activeTab === 'auditor' ? 'text-[#1C9BB8]' : 'text-current'}`}
              strokeWidth={1.5}
            />
            Compliance Auditor
          </button>
        </div>
      </div>

      {/* TAB 1: TAKER DESK */}
      {activeTab === 'taker' && (
        <div className="space-y-4 p-5">
          {settledReceipt && (
            <div className="space-y-3 rounded-lg border border-[#0F766E] bg-[#0B3D2E] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#F1F5F9]">
                  <ShieldCheck className="h-4 w-4 text-[#34D399]" strokeWidth={1.5} />
                  Winning Execution Receipt
                </span>
                {settledReceipt.txHash ? (
                  <a
                    href={explorerTxUrl(settledReceipt.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 font-mono text-xs text-[#34D399] underline underline-offset-2"
                  >
                    explore.qore.network/tx/{shortHex(settledReceipt.txHash, 5, 4)}
                    <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.5} />
                  </a>
                ) : (
                  <span className="rounded-md border border-[#0F766E] bg-[#07291E] px-2.5 py-0.5 font-mono text-xs text-[#A7F3D0]">
                    Demo PQC Receipt (ML-KEM + ML-DSA-87)
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 divide-y divide-[#0F766E]/60 overflow-hidden rounded-lg border border-[#0F766E]/60 bg-[#07291E] font-mono text-xs sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                <div className="p-3">
                  <div className="font-sans text-xs text-[#6EE7B7]">Anchored tradeId</div>
                  <div className="mt-1 truncate text-[#F1F5F9]">{settledReceipt.tradeId}</div>
                </div>
                <div className="p-3">
                  <div className="font-sans text-xs text-[#6EE7B7]">Winning quoteHash</div>
                  <div className="mt-1 truncate text-[#F1F5F9]">{settledReceipt.quoteHash}</div>
                </div>
                <div className="p-3">
                  <div className="font-sans text-xs text-[#6EE7B7]">auditBundleHash (keccak256)</div>
                  <div className="mt-1 truncate text-[#A7F3D0]">
                    {settledReceipt.auditBundleHash}
                  </div>
                </div>
              </div>
            </div>
          )}

          {rankedQuotes.length === 0 ? (
            <div className="rounded-lg bg-[#162033] p-6 text-center text-xs text-[#94A3B8]">
              No decrypted quotes in session yet. Broadcast a sealed RFQ to inspect ranked Maker
              desks and cryptographic signatures.
            </div>
          ) : (
            <div className="-mx-5 overflow-x-auto border-y border-[#243247] bg-[#162033]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#243247] bg-[#0C0D0D]/60 text-xs font-medium text-[#94A3B8]">
                  <tr>
                    <th className="px-5 py-2.5 font-medium">Rank</th>
                    <th className="px-3.5 py-2.5 font-medium">Desk</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Effective Price</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">Delta vs #1</th>
                    <th className="px-3.5 py-2.5 text-right font-medium">ML-DSA-87 Sig</th>
                    <th className="px-5 py-2.5 text-right font-medium">Inv Group</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#243247] font-mono text-xs tabular-nums">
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
                      <tr key={entry.id} className="transition-colors hover:bg-[#1E2B42]/50">
                        <td className="px-3.5 py-2.5">
                          <span
                            className={`inline-flex rounded-md border px-2 py-0.5 text-xs font-semibold ${
                              idx === 0
                                ? 'border-[#0F766E] bg-[#0B3D2E] text-[#34D399]'
                                : 'border-[#243247] bg-[#0F172A] text-[#CBD5E1]'
                            }`}
                          >
                            #{idx + 1}
                          </span>
                        </td>
                        <td className="px-3.5 py-2.5 font-sans font-medium text-[#F1F5F9]">
                          {entry.deskName}
                        </td>
                        <td className="px-3.5 py-2.5 text-right font-semibold text-[#34D399]">
                          {priceStr} {makerCfg?.symbol}/{takerCfg?.symbol}
                        </td>
                        <td className="px-3.5 py-2.5 text-right text-[#CBD5E1]">{deltaBps}</td>
                        <td className="px-3.5 py-2.5 text-right text-[#34D399]">
                          {entry.verified.makerSignature.length}B OK
                        </td>
                        <td className="px-3.5 py-2.5 text-right text-[#1C9BB8]">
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
          <div className="flex flex-col gap-3 rounded-lg bg-[#162033] p-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h3 className="text-xs font-semibold text-[#F1F5F9]">
                Zero-Trust Relay Wiretap &amp; Rival Decryption Proof
              </h3>
              <p className="mt-1 max-w-[65ch] text-xs leading-relaxed text-[#94A3B8]">
                The blind relay observes only QoreSeal ciphertexts. Attempt to open a Maker quote
                using a rival Maker&apos;s ML-KEM-1024 secret key.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Select Rival Maker Key"
                value={rivalSeed}
                onChange={(e) => setRivalSeed(e.target.value)}
                className="min-h-[40px] rounded-lg border border-[#243247] bg-[#0C0D0D] px-3 py-2 font-mono text-xs text-[#F1F5F9] focus:border-[#475569] focus:outline-none"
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
                  className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#FFB347]/40 bg-[#261A08] px-3.5 py-2 text-xs font-semibold text-[#FFB347] transition-colors hover:border-[#FFB347]"
                >
                  <Lock className="h-4 w-4" strokeWidth={1.5} />
                  Attempt Decrypt as Rival Maker
                </button>
              )}
            </div>
          </div>

          {rivalProof && (
            <div
              className={`rounded-lg border p-4 ${
                !rivalProof.result.decrypted
                  ? 'border-[#0F766E] bg-[#0B3D2E] text-[#A7F3D0]'
                  : 'border-[#A10E0E] bg-[#3A0A0A] text-[#FF6B4A]'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold">
                {!rivalProof.result.decrypted ? (
                  <>
                    <ShieldCheck className="h-4 w-4 text-[#34D399]" strokeWidth={1.5} />
                    <span className="text-[#F1F5F9]">
                      Cryptographic Blindness Proven: {rivalProof.rivalLabel} cannot decrypt
                    </span>
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-4 w-4 text-[#FF6B4A]" strokeWidth={1.5} />
                    <span>Decrypted (selected key was an authorized recipient)</span>
                  </>
                )}
              </div>
              {!rivalProof.result.decrypted && (
                <div className="mt-2.5 rounded-md border border-[#0F766E]/60 bg-[#07291E] p-3 font-mono text-xs">
                  <div>
                    <span className="text-[#6EE7B7]">Thrown Error: </span>
                    <span className="font-semibold text-[#FF6B4A]">
                      {rivalProof.result.errorName}
                    </span>
                  </div>
                  <div className="mt-1 break-all text-[#A7F3D0]">{rivalProof.result.error}</div>
                </div>
              )}
            </div>
          )}

          {wiretapEvents.length === 0 ? (
            <div className="rounded-lg bg-[#162033] p-6 text-center text-xs text-[#94A3B8]">
              Wiretap buffer is empty. Broadcast an RFQ to observe live opaque ML-KEM-1024 envelopes.
            </div>
          ) : (
            <div className="-mx-5 max-h-80 divide-y divide-[#243247] overflow-y-auto border-y border-[#243247] bg-[#162033]/50">
              {[...wiretapEvents].reverse().map((evt, index) => (
                <div
                  key={`${evt.envelope.envelopeId}-${evt.channel}-${index}`}
                  className="p-3.5 transition-colors hover:bg-[#162033]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                      <span
                        className={`rounded-md border px-2 py-0.5 text-xs font-semibold uppercase ${
                          evt.channel === 'quote'
                            ? 'border-[#FFB347]/40 bg-[#261A08] text-[#FFB347]'
                            : evt.channel === 'audit'
                              ? 'border-[#1C9BB8]/40 bg-[#0D2B36] text-[#7DD3FC]'
                              : evt.channel === 'netting-propose' ||
                                  evt.channel === 'netting-cosign'
                                ? 'border-[#475569] bg-[#0F172A] text-[#CBD5E1]'
                                : 'border-[#0F766E] bg-[#0B3D2E] text-[#34D399]'
                        }`}
                      >
                        {evt.channel}
                      </span>
                      <span className="text-[#F1F5F9]">
                        envId {shortHex(evt.envelope.envelopeId, 6, 4)}
                      </span>
                      <span className="text-[#94A3B8] tabular-nums">
                        room {evt.envelope.roomId} · ep {evt.envelope.roomEpoch}
                      </span>
                      <span className="text-[#1C9BB8] tabular-nums">
                        {Math.floor((evt.envelope.ciphertextHex.length - 2) / 2)} bytes
                      </span>
                    </div>

                    {evt.channel === 'quote' && (
                      <button
                        type="button"
                        onClick={() => handleRivalDecrypt(evt)}
                        className="inline-flex min-h-[36px] items-center rounded-md border border-[#FFB347]/40 bg-[#261A08] px-2.5 py-1 font-mono text-xs font-medium text-[#FFB347] transition-colors hover:border-[#FFB347]"
                      >
                        Attempt Decrypt as Rival
                      </button>
                    )}
                  </div>

                  <div className="mt-2.5 truncate rounded-md bg-[#0C0D0D] px-3 py-2 font-mono text-xs text-[#94A3B8]">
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
          <div className="flex flex-col gap-3 rounded-lg bg-[#162033] p-4 lg:flex-row lg:items-center lg:justify-between">
            <div>
              <h3 className="text-xs font-semibold text-[#F1F5F9]">
                Auditor Best-Execution Bundle &amp; Integrity Anchor Proof
              </h3>
              <p className="mt-1 font-mono text-xs text-[#94A3B8]">
                Auditor KEM Key Hash:{' '}
                <span className="text-[#1C9BB8]">
                  {shortHex(getDefaultAuditorIdentity().kemKeyHash, 8, 6)}
                </span>
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isCheckingAudit || (!auditEnvelope && !settledReceipt)}
                onClick={() => handleInspectAudit(false)}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#FF4D1C] px-3.5 py-2 text-xs font-semibold text-[#0C0D0D] transition-colors hover:bg-[#E03E11] disabled:cursor-not-allowed disabled:border disabled:border-[#243247] disabled:bg-[#0F172A] disabled:text-[#94A3B8]"
              >
                <ShieldCheck className="h-4 w-4" strokeWidth={1.5} />
                {isCheckingAudit ? 'Verifying...' : 'Verify & Unseal Audit Bundle'}
              </button>

              <button
                type="button"
                disabled={isCheckingAudit || (!auditEnvelope && !settledReceipt)}
                onClick={() => handleInspectAudit(true)}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#A10E0E] bg-[#3A0A0A] px-3.5 py-2 text-xs font-semibold text-[#FF6B4A] transition-colors hover:bg-[#4D1010] disabled:cursor-not-allowed disabled:border-[#243247] disabled:bg-[#0F172A] disabled:text-[#94A3B8]"
              >
                <Bug className="h-4 w-4" strokeWidth={1.5} />
                Flip 1 Ciphertext Byte (Tamper Test)
              </button>

              {tamperedEnvelope && (
                <button
                  type="button"
                  onClick={() => handleInspectAudit(false)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-[#475569] bg-[#0F172A] px-3 py-2 text-xs font-medium text-[#F1F5F9] transition-colors hover:border-[#64748B]"
                >
                  <RotateCcw className="h-4 w-4" strokeWidth={1.5} />
                  Restore Authentic
                </button>
              )}
            </div>
          </div>

          {!auditEnvelope && !settledReceipt ? (
            <div className="rounded-lg bg-[#162033] p-6 text-center text-xs text-[#94A3B8]">
              Settle an Atomic DvP, Split-Tranche Escrow, or Netted Epoch first to seal the
              Best-Execution bundle to the Compliance Auditor&apos;s ML-KEM-1024 key and anchor its
              keccak256 hash.
            </div>
          ) : auditInspection ? (
            auditInspection.hashMatched ? (
              <div className="space-y-3 rounded-lg border border-[#0F766E] bg-[#0B3D2E] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2 text-xs font-semibold text-[#F1F5F9]">
                    <CheckCircle2 className="h-4 w-4 text-[#34D399]" strokeWidth={1.5} />
                    Cryptographic Proof: keccak256(ciphertext) === anchoredAudits[tradeId]
                  </span>
                  <span className="rounded-md border border-[#0F766E] bg-[#07291E] px-2.5 py-0.5 font-mono text-xs text-[#A7F3D0]">
                    Unsealed with Auditor ML-KEM-1024 Key
                  </span>
                </div>

                <div className="grid grid-cols-1 divide-y divide-[#0F766E]/60 overflow-hidden rounded-lg border border-[#0F766E]/60 bg-[#07291E] font-mono text-xs sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="p-3">
                    <div className="font-sans text-xs text-[#6EE7B7]">Anchored Hash</div>
                    <div className="mt-1 truncate text-[#F1F5F9]">
                      {auditInspection.onchainHash}
                    </div>
                  </div>
                  <div className="p-3">
                    <div className="font-sans text-xs text-[#6EE7B7]">Computed keccak256</div>
                    <div className="mt-1 truncate text-[#34D399]">
                      {auditInspection.computedHash}
                    </div>
                  </div>
                </div>

                {auditInspection.bundle.settlementMode === 'netted' && (
                  <div className="rounded-lg border border-[#1C9BB8]/40 bg-[#07291E] p-3 font-mono text-xs text-[#A7F3D0]">
                    <span className="font-semibold text-[#F1F5F9]">Netted Epoch Audit: </span>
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

                <div className="overflow-x-auto rounded-lg border border-[#0F766E]/60 bg-[#07291E]">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#0F766E]/60 bg-[#051F17] text-xs font-medium text-[#6EE7B7]">
                      <tr>
                        <th className="px-3.5 py-2.5 font-medium">Status</th>
                        <th className="px-3.5 py-2.5 font-medium">Maker</th>
                        <th className="px-3.5 py-2.5 text-right font-medium">Maker Offer</th>
                        <th className="px-3.5 py-2.5 text-right font-medium">Quote Hash</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#0F766E]/40 font-mono text-xs tabular-nums">
                      {auditInspection.bundle.allQuotes.map((rec) => {
                        const tok = getTokenByAddress(rec.quote.makerToken);
                        return (
                          <tr key={rec.quoteHash}>
                            <td className="px-3.5 py-2.5">
                              {rec.selected ? (
                                <span className="inline-flex rounded-md border border-[#34D399]/50 bg-[#0B3D2E] px-2 py-0.5 text-xs font-semibold text-[#34D399]">
                                  Winner
                                </span>
                              ) : (
                                <span className="inline-flex rounded-md border border-[#0F766E]/60 bg-[#0B3D2E]/50 px-2 py-0.5 text-xs text-[#A7F3D0]">
                                  Losing (Sealed)
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 text-[#F1F5F9]">
                              {shortHex(rec.quote.maker, 6, 4)}
                            </td>
                            <td className="px-3.5 py-2.5 text-right text-[#F1F5F9]">
                              {formatTokenAmount(rec.quote.makerAmount, tok?.decimals ?? 18, 4)}{' '}
                              {tok?.symbol ?? ''}
                            </td>
                            <td className="px-3.5 py-2.5 text-right text-[#A7F3D0]">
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
              <div className="space-y-3 rounded-lg border border-[#A10E0E] bg-[#3A0A0A] p-4 text-[#FFD5CC]">
                <div className="flex items-center gap-2 text-xs font-semibold text-[#FF6B4A]">
                  <AlertOctagon className="h-4 w-4" strokeWidth={1.5} />
                  Tamper Detected: {auditInspection.errorName} fired before decryption
                </div>
                <p className="text-xs leading-relaxed text-[#FFD5CC]">{auditInspection.error}</p>
                <div className="grid grid-cols-1 divide-y divide-[#A10E0E]/60 overflow-hidden rounded-lg border border-[#A10E0E]/60 bg-[#240606] font-mono text-xs sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                  <div className="p-3">
                    <div className="font-sans text-xs text-[#FCA5A5]">Expected On-Chain Anchor</div>
                    <div className="mt-1 truncate text-[#34D399]">
                      {auditInspection.onchainHash}
                    </div>
                  </div>
                  <div className="p-3">
                    <div className="font-sans text-xs text-[#FCA5A5]">
                      Tampered Ciphertext keccak256
                    </div>
                    <div className="mt-1 truncate text-[#FF6B4A]">
                      {auditInspection.computedHash}
                    </div>
                  </div>
                </div>
              </div>
            )
          ) : (
            <div className="rounded-lg border border-[#243247] bg-[#162033]/50 p-4 text-xs leading-relaxed text-[#CBD5E1]">
              Audit bundle sealed ({shortHex(auditBundleHash ?? '0x', 8, 6)}). Click{' '}
              <strong className="font-semibold text-[#F1F5F9]">Verify &amp; Unseal Audit Bundle</strong>{' '}
              to verify against the anchor and decrypt locally, or click{' '}
              <strong className="font-semibold text-[#FF6B4A]">Flip 1 Ciphertext Byte</strong> to
              prove tamper rejection.
            </div>
          )}
        </div>
      )}
    </section>
  );
}
