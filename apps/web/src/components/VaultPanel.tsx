'use client';

import { useState } from 'react';
import { formatUnits, parseUnits, type Address, type Hex } from 'viem';
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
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
        message: `Deposited ${depositAmount} ${depositSymbol} into Chancery Vault.`,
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
    <aside className="divide-y divide-[#E2E8F0] rounded-2xl border border-[#E2E8F0] bg-white shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
      {/* Identity & PQC Precompile Status */}
      <section className="p-5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Wallet className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
            <h2 className="font-display text-[15px] font-semibold tracking-[-0.015em] text-[#0F172A]">
              Vault &amp; PQC Identity
            </h2>
          </div>
          <button
            type="button"
            onClick={onRefresh}
            disabled={isBusy}
            title="Refresh balances and live 0x0A02 precompile status"
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-1 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${isBusy ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            Sync
          </button>
        </div>

        {sessionMode === 'disconnected' || !activeAddress ? (
          <div className="mt-4 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] p-4">
            <p className="text-xs leading-relaxed text-[#475569]">
              Connect QoreX on Chain 9800 or launch a deterministic ML-KEM-1024 + ML-DSA-87 demo
              session with zero testnet tokens required.
            </p>
            <button
              type="button"
              onClick={onStartDemoSession}
              className="mt-3 inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-full bg-[#0C0D0D] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B]"
            >
              <KeyRound className="h-4 w-4 text-[#FF4D1C]" strokeWidth={1.75} />
              1-Click Demo Taker Session
            </button>
          </div>
        ) : (
          <div className="mt-4 divide-y divide-[#E2E8F0] border-t border-[#E2E8F0] text-xs">
            <div className="flex items-center justify-between gap-2 py-2.5">
              <span className="text-[#475569]">Session Mode</span>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${
                  sessionMode === 'qorex'
                    ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                    : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#0F172A]'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    sessionMode === 'qorex' ? 'bg-[#0F766E]' : 'bg-[#1C9BB8]'
                  }`}
                />
                {sessionMode === 'qorex' ? 'QoreX Wallet (Live)' : 'Demo Taker Session'}
              </span>
            </div>

            <div className="flex items-center justify-between gap-2 py-2.5">
              <span className="text-[#475569]">Taker Address</span>
              <a
                href={explorerAddressUrl(activeAddress)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1.5 font-mono text-xs tabular-nums text-[#0F172A] transition-colors hover:text-[#0F766E]"
              >
                {shortHex(activeAddress, 6, 4)}
                <ExternalLink className="h-3.5 w-3.5 text-[#64748B]" strokeWidth={1.5} />
              </a>
            </div>

            {takerKemKeyHash && (
              <div className="flex items-center justify-between gap-2 py-2.5">
                <span className="text-[#475569]">Taker ML-KEM Hash</span>
                <span className="font-mono text-xs tabular-nums text-[#0F766E]">
                  {shortHex(takerKemKeyHash, 6, 4)}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 py-2.5">
              <span className="text-[#475569]">Precompile 0x0A02</span>
              {pqcStatus?.registered ? (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-[#99F6E4] bg-[#ECFDF5] px-2.5 py-0.5 font-mono text-xs font-medium text-[#0F766E]">
                  <ShieldCheck className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Registered · alg {pqcStatus.algorithmId}
                </span>
              ) : (
                <span
                  title="Open Room 0 works without on-chain 0x0A02 registration; Institutional Room 1 requires 0x0A02."
                  className="inline-flex items-center gap-1.5 rounded-full border border-[#FDE68A] bg-[#FFFBEB] px-2.5 py-0.5 font-mono text-xs font-medium text-[#B45309]"
                >
                  <ShieldAlert className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Unregistered on 0x0A02
                </span>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 pt-2.5">
              <span className="text-[#475569]">QoreDarkDesk Contract</span>
              <span className="inline-flex items-center gap-2 font-mono text-xs tabular-nums text-[#0F172A]">
                {shortHex(deskAddress, 6, 4)}
                <span
                  className={`rounded-full border px-2 py-0.5 font-sans text-xs font-medium ${
                    hasLiveDesk
                      ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                      : 'border-[#CBD5E1] bg-[#F1F5F9] text-[#475569]'
                  }`}
                >
                  {hasLiveDesk ? 'On-Chain' : 'Sandbox'}
                </span>
              </span>
            </div>
          </div>
        )}
      </section>

      {/* On-Chain TakerStats */}
      <section className="p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-[#0F172A]">On-Chain Track Record</h3>
          <span className="text-xs text-[#64748B]">Direct EVM state</span>
        </div>

        <div className="-mx-5 mt-3 grid grid-cols-3 divide-x divide-[#E2E8F0] border-t border-[#E2E8F0] bg-[#F1F5F9]">
          <div className="px-4 py-3">
            <div className="text-xs text-[#475569]">Settled Fills</div>
            <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[#0F766E]">
              {takerStats.settledFills.toString()}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-xs text-[#475569]">Aborts</div>
            <div className="mt-1 font-mono text-base font-semibold tabular-nums text-[#0C0D0D]">
              {takerStats.trancheAborts.toString()}
            </div>
          </div>
          <div className="px-4 py-3">
            <div className="text-xs text-[#475569]">Notional Raw</div>
            <div
              title={takerStats.settledNotional.toLocaleString('en-US')}
              className="mt-1 truncate font-mono text-sm font-semibold tabular-nums text-[#0F172A]"
            >
              {formatRawNotional(takerStats.settledNotional)}
            </div>
          </div>
        </div>
      </section>

      {/* Internal Vault Balances & Deposit/Withdraw */}
      <section className="p-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-[#0F172A]">Internal Vault Balances</h3>
          <span className="text-xs text-[#64748B]">Zero per-fill ERC20 logs</span>
        </div>

        <div className="-mx-5 mt-3 overflow-x-auto border-y border-[#E2E8F0] bg-white">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#E2E8F0] bg-[#F1F5F9] text-xs font-medium text-[#475569]">
              <tr>
                <th className="px-5 py-2.5 font-medium">Asset</th>
                <th className="px-3 py-2.5 text-right font-medium">Vault</th>
                <th className="px-5 py-2.5 text-right font-medium">Wallet</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0] font-mono text-xs tabular-nums">
              {balances.map((row) => (
                <tr key={row.symbol} className="transition-colors hover:bg-[#F8FAFC]">
                  <td className="px-5 py-2.5 font-semibold text-[#0C0D0D]">
                    {row.symbol}
                    <span className="ml-1.5 font-sans text-xs font-normal text-[#64748B]">
                      {row.isNative ? 'native' : `${row.decimals}d`}
                    </span>
                  </td>
                  <td className="px-3 py-2.5 text-right font-semibold text-[#0F766E]">
                    {formatTokenAmount(row.vaultBalance, row.decimals, 4)}
                  </td>
                  <td className="px-5 py-2.5 text-right text-[#475569]">
                    {formatTokenAmount(row.walletBalance, row.decimals, 4)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Deposit Form */}
        <form onSubmit={handleDepositSubmit} className="mt-5 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0F172A]">
              <ArrowDownToLine className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
              Deposit to Vault
            </span>
            <button
              type="button"
              onClick={handleQuickMaxDeposit}
              className="min-h-[30px] px-1.5 font-mono text-xs font-medium text-[#0F766E] transition-colors hover:text-[#0C0D0D]"
            >
              Max Wallet
            </button>
          </div>
          <div className="flex gap-2">
            <select
              aria-label="Deposit Asset"
              value={depositSymbol}
              onChange={(e) => setDepositSymbol(e.target.value as TokenSymbol)}
              className="min-h-[40px] w-24 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] px-2.5 py-2 font-mono text-xs font-medium text-[#0F172A] focus:border-[#0F172A] focus:bg-white focus:outline-none"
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
              className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-2 font-mono text-xs text-[#0F172A] tabular-nums placeholder:text-[#64748B] focus:border-[#0F172A] focus:bg-white focus:outline-none"
            />
            <button
              type="submit"
              disabled={isBusy || !activeAddress}
              className="inline-flex min-h-[40px] items-center justify-center rounded-full bg-[#0C0D0D] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E293B] disabled:cursor-not-allowed disabled:border disabled:border-[#CBD5E1] disabled:bg-[#F1F5F9] disabled:text-[#64748B]"
            >
              Deposit
            </button>
          </div>
        </form>

        {/* Withdraw to Custom Stealth Recipient Form */}
        <form
          onSubmit={handleWithdrawSubmit}
          className="mt-5 space-y-2.5 border-t border-[#E2E8F0] pt-4"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#0F172A]">
              <ArrowUpFromLine className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
              Withdraw to Stealth Recipient
            </span>
            <button
              type="button"
              onClick={handleQuickMaxWithdraw}
              className="min-h-[30px] px-1.5 font-mono text-xs font-medium text-[#0F766E] transition-colors hover:text-[#0C0D0D]"
            >
              Max Vault
            </button>
          </div>

          <div className="flex gap-2">
            <select
              aria-label="Withdraw Asset"
              value={withdrawSymbol}
              onChange={(e) => setWithdrawSymbol(e.target.value as TokenSymbol)}
              className="min-h-[40px] w-24 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] px-2.5 py-2 font-mono text-xs font-medium text-[#0F172A] focus:border-[#0F172A] focus:bg-white focus:outline-none"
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
              className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-2 font-mono text-xs text-[#0F172A] tabular-nums placeholder:text-[#64748B] focus:border-[#0F172A] focus:bg-white focus:outline-none"
            />
          </div>

          <div className="flex items-center gap-2">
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
              className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-[#CBD5E1] bg-[#F1F5F9] px-3 py-2 font-mono text-xs text-[#0F172A] placeholder:text-[#64748B] focus:border-[#0F172A] focus:bg-white focus:outline-none"
            />
            <button
              type="button"
              onClick={handleGenerateStealth}
              title="Generate fresh single-use stealth exit address"
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-3.5 py-2 text-xs font-medium text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
            >
              <KeyRound className="h-3.5 w-3.5 text-[#B45309]" strokeWidth={1.75} />
              Fresh
            </button>
            {stealthRecipient && (
              <button
                type="button"
                onClick={handleCopyStealth}
                title="Copy stealth address"
                aria-label="Copy stealth address"
                className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-full border border-[#CBD5E1] bg-[#F1F5F9] text-[#0F172A] transition-colors hover:bg-[#E2E8F0]"
              >
                {copiedStealth ? (
                  <Check className="h-4 w-4 text-[#0F766E]" strokeWidth={1.75} />
                ) : (
                  <Copy className="h-4 w-4" strokeWidth={1.75} />
                )}
              </button>
            )}
          </div>

          {generatedStealthKey && (
            <div className="space-y-2 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-3 text-xs text-[#92400E]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#B45309]">
                  Ephemeral Stealth Exit Key (RAM only)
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
              <div className="break-all border-y border-[#FDE68A]/70 bg-white/70 px-2.5 py-2 font-mono text-xs text-[#0C0D0D]">
                {revealStealthKey
                  ? generatedStealthKey
                  : `${generatedStealthKey.slice(0, 10)}${'•'.repeat(48)}${generatedStealthKey.slice(-6)}`}
              </div>
              <p className="leading-relaxed text-[#B45309]">
                Save this private key before calling withdrawTo on Chain 9800. It exists only in
                browser RAM and controls the withdrawn funds.
              </p>
            </div>
          )}

          <button
            type="submit"
            disabled={isBusy || !activeAddress}
            className="inline-flex min-h-[40px] w-full items-center justify-center rounded-full border border-[#CBD5E1] bg-[#F1F5F9] px-4 py-2 text-xs font-semibold text-[#0F172A] transition-colors hover:bg-[#E2E8F0] disabled:cursor-not-allowed disabled:opacity-50"
          >
            Execute withdrawTo (Stealth Exit)
          </button>
        </form>

        {actionFeedback && (
          <div
            className={`mt-4 rounded-xl border px-3.5 py-2.5 text-xs leading-relaxed ${
              actionFeedback.kind === 'success'
                ? 'border-[#99F6E4] bg-[#ECFDF5] text-[#0F766E]'
                : 'border-[#FECACA] bg-[#FEF2F2] text-[#A10E0E]'
            }`}
          >
            <p className="font-medium">{actionFeedback.message}</p>
            {actionFeedback.txHash && (
              <a
                href={explorerTxUrl(actionFeedback.txHash)}
                target="_blank"
                rel="noreferrer"
                className="mt-1.5 inline-flex items-center gap-1 font-mono text-xs font-medium text-[#0F766E] underline underline-offset-2"
              >
                View on explore.qore.network ({shortHex(actionFeedback.txHash)})
                <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
              </a>
            )}
          </div>
        )}
      </section>
    </aside>
  );
}
