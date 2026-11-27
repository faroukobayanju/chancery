'use client';

import { useState } from 'react';
import { formatUnits, parseUnits, type Address, type Hex } from 'viem';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Copy,
  Check,
  Eye,
  EyeOff,
  ExternalLink,
  KeyRound,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Wallet,
} from 'lucide-react';
import type { TokenSymbol } from '@qoredark/shared';
import {
  TOKEN_LIST,
  explorerAddressUrl,
  explorerTxUrl,
  generateFreshStealthAddress,
  getTokenBySymbol,
  shortHex,
  type PqcKeyStatusInfo,
} from '../lib/qorechain';
import {
  formatTokenAmount,
  type OnchainTakerStats,
  type VaultTokenBalances,
} from '../lib/deskClient';

function formatRawNotional(value: bigint): string {
  if (value <= 0n) return '0';
  if (value < 1_000_000n) return value.toLocaleString('en-US');
  if (value < 1_000_000_000n) return `${(Number(value) / 1e6).toFixed(2)}M`;
  if (value < 1_000_000_000_000n) return `${(Number(value) / 1e9).toFixed(2)}B`;
  if (value < 1_000_000_000_000_000n) return `${(Number(value) / 1e12).toFixed(2)}T`;
  const digits = value.toString();
  const lead = Number(digits.slice(0, 4)) / 1000;
  return `${lead.toFixed(2)}e+${digits.length - 1}`;
}

export interface VaultPanelProps {
  sessionMode: 'qorex' | 'demo' | 'disconnected';
  activeAddress: Address | null;
  takerKemKeyHash: Hex | null;
  deskAddress: Address;
  hasLiveDesk: boolean;
  pqcStatus: PqcKeyStatusInfo | null;
  balances: VaultTokenBalances[];
  takerStats: OnchainTakerStats;
  isBusy: boolean;
  onRefresh: () => void;
  onDeposit: (symbol: TokenSymbol, amountRaw: bigint) => Promise<Hex | null>;
  onWithdrawTo: (
    symbol: TokenSymbol,
    amountRaw: bigint,
    recipient: Address,
  ) => Promise<Hex | null>;
  onStartDemoSession: () => void;
}

export function VaultPanel({
  sessionMode,
  activeAddress,
  takerKemKeyHash,
  deskAddress,
  hasLiveDesk,
  pqcStatus,
  balances,
  takerStats,
  isBusy,
  onRefresh,
  onDeposit,
  onWithdrawTo,
  onStartDemoSession,
}: VaultPanelProps) {
  const [depositSymbol, setDepositSymbol] = useState<TokenSymbol>('fUSD');
  const [depositAmount, setDepositAmount] = useState<string>('5000');

  const [withdrawSymbol, setWithdrawSymbol] = useState<TokenSymbol>('fUSD');
  const [withdrawAmount, setWithdrawAmount] = useState<string>('1000');
  const [stealthRecipient, setStealthRecipient] = useState<string>('');
  const [generatedStealthKey, setGeneratedStealthKey] = useState<Hex | null>(null);
  const [copiedStealth, setCopiedStealth] = useState(false);
  const [revealStealthKey, setRevealStealthKey] = useState(false);
  const [copiedStealthKey, setCopiedStealthKey] = useState(false);

  const [actionFeedback, setActionFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
    txHash?: Hex | null;
  } | null>(null);

  const handleGenerateStealth = () => {
    const fresh = generateFreshStealthAddress();
    setStealthRecipient(fresh.address);
    setGeneratedStealthKey(fresh.privateKey);
    setCopiedStealth(false);
    setRevealStealthKey(false);
    setCopiedStealthKey(false);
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

  const handleCopyStealth = async () => {
    if (!stealthRecipient) return;
    try {
      await navigator.clipboard.writeText(stealthRecipient);
      setCopiedStealth(true);
      setTimeout(() => setCopiedStealth(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

  const handleDepositSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionFeedback(null);
    try {
      const tokenCfg = getTokenBySymbol(depositSymbol);
      const parsed = parseUnits(depositAmount.trim() || '0', tokenCfg.decimals);
      if (parsed <= 0n) {
        setActionFeedback({ kind: 'error', message: 'Enter a positive deposit amount.' });
        return;
      }
      const txHash = await onDeposit(depositSymbol, parsed);
      setActionFeedback({
        kind: 'success',
        message: `Deposited ${depositAmount} ${depositSymbol} into DarkVault.`,
        txHash,
      });
    } catch (err) {
      setActionFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleWithdrawSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionFeedback(null);
    try {
      const tokenCfg = getTokenBySymbol(withdrawSymbol);
      const parsed = parseUnits(withdrawAmount.trim() || '0', tokenCfg.decimals);
      if (parsed <= 0n) {
        setActionFeedback({ kind: 'error', message: 'Enter a positive withdrawal amount.' });
        return;
      }
      const recipient = (stealthRecipient.trim() || activeAddress) as Address | null;
      if (!recipient || !/^0x[0-9a-fA-F]{40}$/.test(recipient)) {
        setActionFeedback({
          kind: 'error',
          message: 'Enter a valid 0x stealth recipient address or generate one.',
        });
        return;
      }
      const txHash = await onWithdrawTo(withdrawSymbol, parsed, recipient);
      setActionFeedback({
        kind: 'success',
        message: `Withdrew ${withdrawAmount} ${withdrawSymbol} to stealth exit ${shortHex(recipient)}.`,
        txHash,
      });
    } catch (err) {
      setActionFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleQuickMaxWithdraw = () => {
    const row = balances.find((b) => b.symbol === withdrawSymbol);
    if (!row || row.vaultBalance <= 0n) return;
    setWithdrawAmount(formatUnits(row.vaultBalance, row.decimals));
  };

  const handleQuickMaxDeposit = () => {
    const row = balances.find((b) => b.symbol === depositSymbol);
    if (!row || row.walletBalance <= 0n) return;
    setDepositAmount(formatUnits(row.walletBalance, row.decimals));
  };

  return (
    <aside className="flex flex-col gap-4">
      {/* Identity & PQC Precompile Status Card */}
      <section className="rounded-lg border border-[#1E2A40] bg-[#0F1623] p-4 shadow-lg">
        <div className="flex items-center justify-between border-b border-[#1E2A40] pb-3">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-emerald-400" />
            <h2 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
              DarkVault &amp; PQC Identity
            </h2>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isBusy}
            title="Refresh balances & live 0x0A02 precompile"
            className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-1 text-[11px] font-mono text-[#8899B4] hover:border-[#2C3D5B] hover:text-[#E6EDF7] disabled:opacity-50"
          >
            <RefreshCw className={`h-3 w-3 ${isBusy ? 'animate-spin' : ''}`} />
            Sync
          </button>
        </div>

        {sessionMode === 'disconnected' || !activeAddress ? (
          <div className="mt-4 rounded border border-dashed border-[#2C3D5B] bg-[#0B0F17] p-4 text-center">
            <p className="text-xs text-[#8899B4]">
              Connect QoreX on Chain 9800 or launch an instant deterministic ML-KEM-1024 +
              ML-DSA-87 demo session with zero testnet tokens required.
            </p>
            <button
              type="button"
              onClick={onStartDemoSession}
              className="mt-3 inline-flex w-full items-center justify-center gap-2 rounded bg-emerald-500 px-3 py-2 text-xs font-semibold text-[#070B12] transition hover:bg-emerald-400"
            >
              <Sparkles className="h-3.5 w-3.5" />
              1-Click Demo Taker Session
            </button>
          </div>
        ) : (
          <div className="mt-3 space-y-2.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-[#8899B4]">Session Mode</span>
              <span
                className={`inline-flex items-center gap-1.5 rounded px-2 py-0.5 font-mono text-[11px] font-medium ${
                  sessionMode === 'qorex'
                    ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border border-sky-500/30 bg-sky-500/10 text-sky-300'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    sessionMode === 'qorex' ? 'bg-emerald-400' : 'bg-sky-400'
                  }`}
                />
                {sessionMode === 'qorex' ? 'QOREX WALLET (LIVE)' : 'DEMO TAKER SESSION'}
              </span>
            </div>

            <div className="flex items-center justify-between text-xs">
              <span className="text-[#8899B4]">Taker Address</span>
              <a
                href={explorerAddressUrl(activeAddress)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-[11px] text-[#E6EDF7] hover:text-emerald-300"
              >
                {shortHex(activeAddress, 6, 4)}
                <ExternalLink className="h-3 w-3 text-[#586984]" />
              </a>
            </div>

            {takerKemKeyHash && (
              <div className="flex items-center justify-between text-xs">
                <span className="text-[#8899B4]">Taker ML-KEM Hash</span>
                <span className="font-mono text-[11px] text-cyan-300">
                  {shortHex(takerKemKeyHash, 6, 4)}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between text-xs">
              <span className="text-[#8899B4]">pqcKeyStatus (0x0A02)</span>
              {pqcStatus?.registered ? (
                <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono text-[11px] text-emerald-300">
                  <ShieldCheck className="h-3 w-3" />
                  Registered · alg {pqcStatus.algorithmId}
                </span>
              ) : (
                <span
                  title="Open Room 0 works without on-chain 0x0A02 registration; Institutional Room 1 requires 0x0A02."
                  className="inline-flex items-center gap-1 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-300"
                >
                  <ShieldAlert className="h-3 w-3" />
                  Unregistered on 0x0A02
                </span>
              )}
            </div>

            <div className="flex items-center justify-between text-xs">
              <span className="text-[#8899B4]">QoreDarkDesk Vault</span>
              <span className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#8899B4]">
                {shortHex(deskAddress, 6, 4)}
                <span
                  className={`rounded px-1.5 py-0.5 text-[10px] ${
                    hasLiveDesk
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-slate-800 text-slate-300'
                  }`}
                >
                  {hasLiveDesk ? 'ON-CHAIN' : 'SANDBOX'}
                </span>
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Trustless On-Chain TakerStats */}
      <section className="rounded-lg border border-[#1E2A40] bg-[#0F1623] p-4 shadow-lg">
        <div className="flex items-center justify-between pb-2.5">
          <h3 className="text-[11px] font-semibold uppercase tracking-[0.14em] text-[#8899B4]">
            Trustless Track Record (On-Chain TakerStats)
          </h3>
          <span className="font-mono text-[10px] text-[#586984]">NO RELAY ORACLE</span>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[#586984]">Settled Fills</div>
            <div className="mt-1 font-mono text-base font-semibold text-emerald-300 tabular-nums">
              {takerStats.settledFills.toString()}
            </div>
          </div>
          <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[#586984]">Aborts</div>
            <div className="mt-1 font-mono text-base font-semibold text-[#E6EDF7] tabular-nums">
              {takerStats.trancheAborts.toString()}
            </div>
          </div>
          <div className="rounded border border-[#1E2A40] bg-[#0B0F17] p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-[#586984]">Notional Raw</div>
            <div
              title={takerStats.settledNotional.toLocaleString('en-US')}
              className="mt-1 truncate font-mono text-xs font-semibold text-cyan-300 tabular-nums"
            >
              {formatRawNotional(takerStats.settledNotional)}
            </div>
          </div>
        </div>
      </section>

      {/* DarkVault Asset Balances */}
      <section className="rounded-lg border border-[#1E2A40] bg-[#0F1623] p-4 shadow-lg">
        <div className="mb-3 flex items-center justify-between border-b border-[#1E2A40] pb-2">
          <h3 className="text-xs font-semibold uppercase tracking-[0.14em] text-[#E6EDF7]">
            Internal DarkVault Balances
          </h3>
          <span className="font-mono text-[10px] text-[#586984]">ZERO PER-FILL ERC20 LOGS</span>
        </div>

        <div className="overflow-hidden rounded border border-[#1E2A40] bg-[#0B0F17]">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#1E2A40] bg-[#0F1623]/70 text-[10px] uppercase tracking-wider text-[#586984]">
              <tr>
                <th className="px-3 py-2">Asset</th>
                <th className="px-3 py-2 text-right">Vault</th>
                <th className="px-3 py-2 text-right">Wallet</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E2A40]/70 font-mono tabular-nums">
              {balances.map((row) => (
                <tr key={row.symbol} className="hover:bg-[#141D2E]/50">
                  <td className="px-3 py-2 font-semibold text-[#E6EDF7]">
                    {row.symbol}
                    <span className="ml-1.5 text-[10px] font-normal text-[#586984]">
                      {row.isNative ? 'native' : `${row.decimals}d`}
                    </span>
                  </td>
                  <td className="px-3 py-2 text-right text-emerald-300">
                    {formatTokenAmount(row.vaultBalance, row.decimals, 4)}
                  </td>
                  <td className="px-3 py-2 text-right text-[#8899B4]">
                    {formatTokenAmount(row.walletBalance, row.decimals, 4)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Deposit Form */}
        <form onSubmit={handleDepositSubmit} className="mt-4 space-y-2 border-t border-[#1E2A40] pt-3">
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#8899B4]">
              <ArrowDownToLine className="h-3.5 w-3.5 text-emerald-400" />
              Deposit to Vault
            </span>
            <button
              type="button"
              onClick={handleQuickMaxDeposit}
              className="font-mono text-[10px] text-cyan-400 hover:text-cyan-300"
            >
              MAX WALLET
            </button>
          </div>
          <div className="flex gap-2">
            <select
              aria-label="Deposit Asset"
              value={depositSymbol}
              onChange={(e) => setDepositSymbol(e.target.value as TokenSymbol)}
              className="w-24 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-1.5 font-mono text-xs text-[#E6EDF7] focus:border-emerald-500 focus:outline-none"
            >
              {TOKEN_LIST.map((t) => (
                <option key={t.symbol} value={t.symbol}>
                  {t.symbol}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={depositAmount}
              onChange={(e) => setDepositAmount(e.target.value)}
              placeholder="Amount"
              className="min-w-0 flex-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2.5 py-1.5 font-mono text-xs text-[#E6EDF7] tabular-nums focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={isBusy || !activeAddress}
              className="rounded bg-emerald-500/90 px-3 py-1.5 text-xs font-semibold text-[#070B12] transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Deposit
            </button>
          </div>
        </form>

        {/* Withdraw to Custom Stealth Recipient Form */}
        <form
          onSubmit={handleWithdrawSubmit}
          className="mt-4 space-y-2 border-t border-[#1E2A40] pt-3"
        >
          <div className="flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[#8899B4]">
              <ArrowUpFromLine className="h-3.5 w-3.5 text-cyan-400" />
              Withdraw to Stealth Recipient
            </span>
            <button
              type="button"
              onClick={handleQuickMaxWithdraw}
              className="font-mono text-[10px] text-cyan-400 hover:text-cyan-300"
            >
              MAX VAULT
            </button>
          </div>

          <div className="flex gap-2">
            <select
              aria-label="Withdraw Asset"
              value={withdrawSymbol}
              onChange={(e) => setWithdrawSymbol(e.target.value as TokenSymbol)}
              className="w-24 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-1.5 font-mono text-xs text-[#E6EDF7] focus:border-cyan-500 focus:outline-none"
            >
              {TOKEN_LIST.map((t) => (
                <option key={t.symbol} value={t.symbol}>
                  {t.symbol}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={withdrawAmount}
              onChange={(e) => setWithdrawAmount(e.target.value)}
              placeholder="Amount"
              className="min-w-0 flex-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2.5 py-1.5 font-mono text-xs text-[#E6EDF7] tabular-nums focus:border-cyan-500 focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={stealthRecipient}
              onChange={(e) => {
                setStealthRecipient(e.target.value);
                setGeneratedStealthKey(null);
                setRevealStealthKey(false);
                setCopiedStealthKey(false);
              }}
              placeholder="0x... Custom Stealth Exit Address"
              className="min-w-0 flex-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2.5 py-1.5 font-mono text-[11px] text-[#E6EDF7] placeholder:text-[#586984] focus:border-cyan-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={handleGenerateStealth}
              title="Generate fresh single-use stealth exit address"
              className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/10 px-2 py-1.5 font-mono text-[11px] text-cyan-300 hover:bg-cyan-500/20"
            >
              <KeyRound className="h-3 w-3" />
              Fresh
            </button>
            {stealthRecipient && (
              <button
                type="button"
                onClick={handleCopyStealth}
                title="Copy stealth address"
                className="rounded border border-[#1E2A40] bg-[#0B0F17] p-1.5 text-[#8899B4] hover:text-[#E6EDF7]"
              >
                {copiedStealth ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            )}
          </div>

          {generatedStealthKey && (
            <div className="space-y-1.5 rounded border border-amber-500/35 bg-amber-500/5 p-2.5 font-mono text-[10px] text-amber-200">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-cyan-200">Ephemeral Stealth Exit Key (RAM only)</span>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => setRevealStealthKey((v) => !v)}
                    className="inline-flex items-center gap-1 rounded border border-[#1E2A40] bg-[#0B0F17] px-2 py-0.5 text-[10px] text-[#E6EDF7] hover:border-cyan-500/40"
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
                    className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-[#0B0F17] px-2 py-0.5 text-[10px] text-cyan-200 hover:bg-cyan-500/15"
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
                Save this private key before calling withdrawTo on Chain 9800 — it exists only in
                browser RAM and controls the withdrawn funds.
              </p>
            </div>
          )}

          <button
            type="submit"
            disabled={isBusy || !activeAddress}
            className="w-full rounded border border-cyan-500/40 bg-cyan-500/15 px-3 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/25 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Execute withdrawTo(Stealth Exit)
          </button>
        </form>

        {actionFeedback && (
          <div
            className={`mt-3 rounded border px-3 py-2 text-xs ${
              actionFeedback.kind === 'success'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-red-500/40 bg-red-500/10 text-red-200'
            }`}
          >
            <p>{actionFeedback.message}</p>
            {actionFeedback.txHash && (
              <a
                href={explorerTxUrl(actionFeedback.txHash)}
                target="_blank"
                rel="noreferrer"
                className="mt-1 inline-flex items-center gap-1 font-mono text-[11px] text-emerald-300 underline"
              >
                View on explore.qore.network ({shortHex(actionFeedback.txHash)})
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </div>
        )}
      </section>
    </aside>
  );
}
