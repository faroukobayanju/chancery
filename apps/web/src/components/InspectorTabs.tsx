'use client';

import { useEffect, useState } from 'react';
import type { Hex } from 'viem';
import {
  AlertOctagon,
  CheckCircle2,
  EyeOff,
  FileCheck2,
  FileSearch,
  Lock,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  ExternalLink,
  Bug,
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
    <section className="rounded-lg border border-[#1E2A40] bg-[#0F1623] p-4 shadow-lg">
      {/* 3-Perspective Inspector Tabs Header */}
      <div className="flex flex-col gap-3 border-b border-[#1E2A40] pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
            3-Perspective Cryptographic Inspector
          </h2>
          <p className="mt-0.5 text-[11px] text-[#8899B4]">
            Live verification across Taker Desk, Rival Maker Wiretap, and Compliance Auditor views.
          </p>
        </div>

        <div className="flex flex-wrap gap-1 rounded-md border border-[#1E2A40] bg-[#0B0F17] p-1">
          <button
            type="button"
            onClick={() => setActiveTab('taker')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition ${
              activeTab === 'taker'
                ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                : 'border border-transparent text-[#8899B4] hover:text-[#E6EDF7]'
            }`}
          >
            <FileCheck2 className="h-3.5 w-3.5" />
            Taker Desk
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('wiretap')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition ${
              activeTab === 'wiretap'
                ? 'border border-amber-500/40 bg-amber-500/15 text-amber-300'
                : 'border border-transparent text-[#8899B4] hover:text-[#E6EDF7]'
            }`}
          >
            <EyeOff className="h-3.5 w-3.5" />
            Rival Maker / Wiretap ({wiretapEvents.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('auditor')}
            className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1.5 text-xs font-medium transition ${
              activeTab === 'auditor'
                ? 'border border-cyan-500/40 bg-cyan-500/15 text-cyan-300'
                : 'border border-transparent text-[#8899B4] hover:text-[#E6EDF7]'
            }`}
          >
            <FileSearch className="h-3.5 w-3.5" />
            Compliance Auditor
          </button>
        </div>
      </div>

      {/* TAB 1: TAKER DESK */}
      {activeTab === 'taker' && (
        <div className="mt-4 space-y-4">
          {settledReceipt && (
            <div className="rounded border border-emerald-500/35 bg-emerald-500/5 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/20 pb-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-emerald-300">
                  <ShieldCheck className="h-4 w-4" />
                  Winning Execution Receipt
                </span>
                {settledReceipt.txHash ? (
                  <a
                    href={explorerTxUrl(settledReceipt.txHash)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-300 underline"
                  >
                    explore.qore.network/tx/{shortHex(settledReceipt.txHash, 5, 4)}
                    <ExternalLink className="h-3 w-3" />
                  </a>
                ) : (
                  <span className="rounded bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                    DEMO PQC RECEIPT (REAL ML-KEM + ML-DSA-87)
                  </span>
                )}
              </div>

              <div className="mt-2.5 grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-3">
                <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2">
                  <div className="text-[10px] text-[#586984]">Anchored tradeId</div>
                  <div className="mt-0.5 truncate text-[#E6EDF7]">{settledReceipt.tradeId}</div>
                </div>
                <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2">
                  <div className="text-[10px] text-[#586984]">Winning quoteHash</div>
                  <div className="mt-0.5 truncate text-[#E6EDF7]">{settledReceipt.quoteHash}</div>
                </div>
                <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2">
                  <div className="text-[10px] text-[#586984]">auditBundleHash (keccak256)</div>
                  <div className="mt-0.5 truncate text-cyan-300">
                    {settledReceipt.auditBundleHash}
                  </div>
                </div>
              </div>
            </div>
          )}

          {rankedQuotes.length === 0 ? (
            <div className="rounded border border-dashed border-[#1E2A40] bg-[#0B0F17] p-6 text-center text-xs text-[#586984]">
              No decrypted quotes in session yet. Broadcast an RFQ to compare quotes from live Maker
              desks.
            </div>
          ) : (
            <div className="overflow-x-auto rounded border border-[#1E2A40] bg-[#0B0F17]">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#1E2A40] bg-[#0F1623]/70 text-[10px] uppercase tracking-wider text-[#586984]">
                  <tr>
                    <th className="px-3 py-2">Rank</th>
                    <th className="px-3 py-2">Desk</th>
                    <th className="px-3 py-2 text-right">Effective Price</th>
                    <th className="px-3 py-2 text-right">Delta vs #1</th>
                    <th className="px-3 py-2 text-right">ML-DSA-87 Sig</th>
                    <th className="px-3 py-2 text-right">Inv Group</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E2A40]/70 font-mono tabular-nums">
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
                      <tr key={entry.id} className="hover:bg-[#141D2E]/50">
                        <td className="px-3 py-2">
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                              idx === 0
                                ? 'bg-emerald-500 text-[#070B12]'
                                : 'bg-[#141D2E] text-[#8899B4]'
                            }`}
                          >
                            #{idx + 1}
                          </span>
                        </td>
                        <td className="px-3 py-2 font-sans font-medium text-[#E6EDF7]">
                          {entry.deskName}
                        </td>
                        <td className="px-3 py-2 text-right text-emerald-300">
                          {priceStr} {makerCfg?.symbol}/{takerCfg?.symbol}
                        </td>
                        <td className="px-3 py-2 text-right text-[#8899B4]">{deltaBps}</td>
                        <td className="px-3 py-2 text-right text-emerald-300">
                          {entry.verified.makerSignature.length}B OK
                        </td>
                        <td className="px-3 py-2 text-right text-cyan-300">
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
        <div className="mt-4 space-y-4">
          <div className="flex flex-col gap-3 rounded border border-[#1E2A40] bg-[#0B0F17] p-3 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <div className="text-xs font-semibold text-[#E6EDF7]">
                Zero-Trust Relay Wiretap &amp; Rival Decryption Proof
              </div>
              <p className="mt-0.5 text-[11px] text-[#8899B4]">
                Blind relay sees only QoreSeal ciphertexts. Attempt to open a Maker quote using a
                rival Maker&apos;s ML-KEM-1024 secret key.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <select
                aria-label="Select Rival Maker Key"
                value={rivalSeed}
                onChange={(e) => setRivalSeed(e.target.value)}
                className="rounded border border-[#1E2A40] bg-[#0F1623] px-2.5 py-1.5 font-mono text-xs text-[#E6EDF7] focus:border-amber-500 focus:outline-none"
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
                  className="inline-flex items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25"
                >
                  <Lock className="h-3.5 w-3.5" />
                  Attempt Decrypt as Rival Maker
                </button>
              )}
            </div>
          </div>

          {rivalProof && (
            <div
              className={`rounded border p-3.5 ${
                !rivalProof.result.decrypted
                  ? 'border-emerald-500/40 bg-emerald-500/10'
                  : 'border-red-500/40 bg-red-500/10'
              }`}
            >
              <div className="flex items-center gap-2 text-xs font-semibold">
                {!rivalProof.result.decrypted ? (
                  <>
                    <ShieldCheck className="h-4 w-4 text-emerald-400" />
                    <span className="text-emerald-300">
                      CRYPTOGRAPHIC BLINDNESS PROVEN — {rivalProof.rivalLabel} CANNOT DECRYPT
                    </span>
                  </>
                ) : (
                  <>
                    <ShieldAlert className="h-4 w-4 text-red-400" />
                    <span className="text-red-300">Decrypted (Selected key was recipient)</span>
                  </>
                )}
              </div>
              {!rivalProof.result.decrypted && (
                <div className="mt-2 rounded border border-[#1E2A40] bg-[#070B12] p-2.5 font-mono text-[11px] text-amber-200">
                  <div>
                    <span className="text-[#586984]">Thrown Error:</span>{' '}
                    <span className="text-red-300">{rivalProof.result.errorName}</span>
                  </div>
                  <div className="mt-1 break-all text-[#8899B4]">{rivalProof.result.error}</div>
                </div>
              )}
            </div>
          )}

          {wiretapEvents.length === 0 ? (
            <div className="rounded border border-dashed border-[#1E2A40] bg-[#0B0F17] p-6 text-center text-xs text-[#586984]">
              Wiretap buffer is empty. Broadcast an RFQ to observe live opaque ML-KEM-1024 envelopes.
            </div>
          ) : (
            <div className="max-h-80 space-y-2 overflow-y-auto pr-1">
              {[...wiretapEvents].reverse().map((evt, index) => (
                <div
                  key={`${evt.envelope.envelopeId}-${evt.channel}-${index}`}
                  className="rounded border border-[#1E2A40] bg-[#0B0F17] p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-mono text-[11px]">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                          evt.channel === 'quote'
                            ? 'bg-amber-500/20 text-amber-300'
                            : evt.channel === 'audit'
                              ? 'bg-cyan-500/20 text-cyan-300'
                              : evt.channel === 'netting-propose' ||
                                  evt.channel === 'netting-cosign'
                                ? 'bg-purple-500/20 text-purple-300'
                                : 'bg-emerald-500/20 text-emerald-300'
                        }`}
                      >
                        {evt.channel}
                      </span>
                      <span className="text-[#E6EDF7]">
                        envId {shortHex(evt.envelope.envelopeId, 6, 4)}
                      </span>
                      <span className="text-[#586984]">
                        room {evt.envelope.roomId} · ep {evt.envelope.roomEpoch}
                      </span>
                      <span className="text-cyan-300">
                        {Math.floor((evt.envelope.ciphertextHex.length - 2) / 2)} bytes
                      </span>
                    </div>

                    {evt.channel === 'quote' && (
                      <button
                        type="button"
                        onClick={() => handleRivalDecrypt(evt)}
                        className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 font-mono text-[10px] text-amber-200 hover:bg-amber-500/20"
                      >
                        Attempt Decrypt as Rival
                      </button>
                    )}
                  </div>

                  <div className="mt-2 truncate rounded bg-[#070B12] px-2.5 py-1.5 font-mono text-[10px] text-[#586984]">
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
        <div className="mt-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded border border-[#1E2A40] bg-[#0B0F17] p-3">
            <div>
              <div className="text-xs font-semibold text-[#E6EDF7]">
                Auditor Best-Execution Bundle &amp; Integrity Anchor Proof
              </div>
              <p className="mt-0.5 font-mono text-[10px] text-[#8899B4]">
                Auditor KEM Key Hash:{' '}
                <span className="text-cyan-300">
                  {shortHex(getDefaultAuditorIdentity().kemKeyHash, 8, 6)}
                </span>
              </p>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={isCheckingAudit || (!auditEnvelope && !settledReceipt)}
                onClick={() => handleInspectAudit(false)}
                className="inline-flex items-center gap-1.5 rounded bg-cyan-500 px-3 py-1.5 text-xs font-semibold text-[#070B12] transition hover:bg-cyan-400 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {isCheckingAudit ? 'Verifying...' : 'Verify & Unseal Audit Bundle'}
              </button>

              <button
                type="button"
                disabled={isCheckingAudit || (!auditEnvelope && !settledReceipt)}
                onClick={() => handleInspectAudit(true)}
                className="inline-flex items-center gap-1.5 rounded border border-red-500/50 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-200 transition hover:bg-red-500/25 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Bug className="h-3.5 w-3.5 text-red-400" />
                Flip 1 Ciphertext Byte (Tamper Test)
              </button>

              {tamperedEnvelope && (
                <button
                  type="button"
                  onClick={() => handleInspectAudit(false)}
                  className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0F1623] px-2.5 py-1.5 font-mono text-[10px] text-[#8899B4] hover:text-[#E6EDF7]"
                >
                  <RotateCcw className="h-3 w-3" />
                  Restore Authentic
                </button>
              )}
            </div>
          </div>

          {!auditEnvelope && !settledReceipt ? (
            <div className="rounded border border-dashed border-[#1E2A40] bg-[#0B0F17] p-6 text-center text-xs text-[#586984]">
              Execute an Atomic DvP fill first to seal the Best-Execution bundle to the Compliance
              Auditor&apos;s ML-KEM-1024 key and anchor its keccak256 hash.
            </div>
          ) : auditInspection ? (
            auditInspection.hashMatched ? (
              <div className="space-y-3 rounded border border-emerald-500/40 bg-emerald-500/5 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" />
                    CRYPTOGRAPHIC PROOF: keccak256(ciphertext) === anchoredAudits[tradeId]
                  </span>
                  <span className="rounded bg-emerald-500/20 px-2 py-0.5 font-mono text-[10px] text-emerald-200">
                    UNSEALED WITH AUDITOR ML-KEM-1024 KEY
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-2">
                  <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2">
                    <div className="text-[10px] text-[#586984]">Anchored Hash</div>
                    <div className="mt-0.5 truncate text-[#E6EDF7]">
                      {auditInspection.onchainHash}
                    </div>
                  </div>
                  <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2">
                    <div className="text-[10px] text-[#586984]">Computed keccak256</div>
                    <div className="mt-0.5 truncate text-emerald-300">
                      {auditInspection.computedHash}
                    </div>
                  </div>
                </div>

                {auditInspection.bundle.settlementMode === 'netted' && (
                  <div className="rounded border border-purple-500/35 bg-purple-500/10 p-2.5 font-mono text-[11px] text-purple-200">
                    <span className="font-bold">NETTED EPOCH AUDIT:</span>{' '}
                    {auditInspection.bundle.allQuotes.filter((q) => q.selected).length} itemized
                    off-chain fills anchored under batch{' '}
                    {shortHex(auditInspection.bundle.tradeId ?? auditInspection.bundle.rfq.rfqId, 6, 4)}{' '}
                    (hidden from public EVM calldata)
                  </div>
                )}

                <div className="overflow-x-auto rounded border border-[#1E2A40] bg-[#0B0F17]">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#1E2A40] bg-[#0F1623]/70 text-[10px] uppercase tracking-wider text-[#586984]">
                      <tr>
                        <th className="px-3 py-2">Status</th>
                        <th className="px-3 py-2">Maker</th>
                        <th className="px-3 py-2 text-right">Maker Offer</th>
                        <th className="px-3 py-2 text-right">Quote Hash</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E2A40]/70 font-mono tabular-nums">
                      {auditInspection.bundle.allQuotes.map((rec) => {
                        const tok = getTokenByAddress(rec.quote.makerToken);
                        return (
                          <tr key={rec.quoteHash}>
                            <td className="px-3 py-2">
                              {rec.selected ? (
                                <span className="rounded bg-emerald-500 px-1.5 py-0.5 text-[10px] font-bold text-[#070B12]">
                                  WINNER
                                </span>
                              ) : (
                                <span className="rounded bg-[#141D2E] px-1.5 py-0.5 text-[10px] text-[#8899B4]">
                                  LOSING (SEALED)
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2 text-[#E6EDF7]">
                              {shortHex(rec.quote.maker, 6, 4)}
                            </td>
                            <td className="px-3 py-2 text-right text-[#E6EDF7]">
                              {formatTokenAmount(rec.quote.makerAmount, tok?.decimals ?? 18, 4)}{' '}
                              {tok?.symbol ?? ''}
                            </td>
                            <td className="px-3 py-2 text-right text-cyan-300">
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
              <div className="space-y-2.5 rounded border border-red-500/50 bg-red-500/10 p-3.5">
                <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-red-300">
                  <AlertOctagon className="h-4 w-4 text-red-400" />
                  TAMPER DETECTED — {auditInspection.errorName} FIRED BEFORE DECRYPTION
                </div>
                <p className="text-xs text-red-200">{auditInspection.error}</p>
                <div className="grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-2">
                  <div className="rounded border border-red-500/30 bg-[#070B12] p-2">
                    <div className="text-[10px] text-[#8899B4]">Expected On-Chain Anchor</div>
                    <div className="mt-0.5 truncate text-emerald-300">
                      {auditInspection.onchainHash}
                    </div>
                  </div>
                  <div className="rounded border border-red-500/30 bg-[#070B12] p-2">
                    <div className="text-[10px] text-[#8899B4]">Tampered Ciphertext keccak256</div>
                    <div className="mt-0.5 truncate text-red-300">
                      {auditInspection.computedHash}
                    </div>
                  </div>
                </div>
              </div>
            )
          ) : (
            <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-4 text-xs text-[#8899B4]">
              Audit bundle sealed ({shortHex(auditBundleHash ?? '0x', 8, 6)}). Click{' '}
              <strong className="text-cyan-300">Verify &amp; Unseal Audit Bundle</strong> to verify
              against the anchor and decrypt locally, or click{' '}
              <strong className="text-red-300">Flip 1 Ciphertext Byte</strong> to test tamper
              rejection.
            </div>
          )}
        </div>
      )}
    </section>
  );
}
