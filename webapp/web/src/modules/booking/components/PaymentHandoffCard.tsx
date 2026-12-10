import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  Check,
  Clock,
  Copy,
  CreditCard,
  ExternalLink,
  QrCode,
  RefreshCw,
  Trash2,
  UserCheck,
  X,
} from 'lucide-react';
import type { PaymentHandoff } from '@/shared/types';
import { formatBdt, formatShowTime12h } from '@/shared/utils/formatters';

interface PaymentHandoffCardProps {
  handoff: PaymentHandoff;
  variant?: 'primary' | 'secondary';
  isDualMode?: boolean;
  releasing?: boolean;
  switchingToCard?: boolean;
  relocking?: boolean;
  onSwitchToCard?: (taskId: string, account?: 'primary' | 'backup') => Promise<unknown>;
  onRelockNext?: (taskId: string) => Promise<unknown>;
  onReleaseHold?: (taskId: string, account?: 'primary' | 'backup') => Promise<unknown>;
  onDismiss?: () => void;
}

function formatCountdown(expiresAt?: string, nowMs?: number): { text: string; urgent: boolean } | null {
  if (!expiresAt) return null;
  const target = Date.parse(expiresAt);
  if (Number.isNaN(target)) return null;
  const diffSec = Math.max(0, Math.floor((target - (nowMs ?? Date.now())) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return {
    text: `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')} left`,
    urgent: diffSec <= 60,
  };
}

export function PaymentHandoffCard({
  handoff,
  variant,
  isDualMode = false,
  releasing = false,
  switchingToCard = false,
  relocking = false,
  onSwitchToCard,
  onRelockNext,
  onReleaseHold,
  onDismiss,
}: PaymentHandoffCardProps) {
  const [qrUrl, setQrUrl] = useState<string | null>(handoff.qrDataUrl ?? null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const effectiveVariant: 'primary' | 'secondary' =
    variant ?? (handoff.choiceSlot === 'secondary' || handoff.usedAccount === 'backup' ? 'secondary' : 'primary');
  const isSecondary = effectiveVariant === 'secondary';
  const accountParam: 'primary' | 'backup' = isSecondary ? 'backup' : 'primary';

  useEffect(() => {
    if (!handoff.expiresAt) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [handoff.expiresAt]);

  useEffect(() => {
    if (handoff.qrDataUrl) {
      setQrUrl(handoff.qrDataUrl);
      return;
    }
    if (handoff.channel !== 'banglaqr' || !handoff.qrPayload) {
      setQrUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(handoff.qrPayload, {
      width: 240,
      margin: 2,
      color: { dark: '#09090b', light: '#ffffff' },
    }).then((url) => {
      if (!cancelled) setQrUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [handoff.channel, handoff.qrDataUrl, handoff.qrPayload]);

  const copyValue =
    handoff.channel === 'banglaqr' ? (handoff.qrPayload ?? handoff.url) : handoff.url;

  const handleCopy = async () => {
    await navigator.clipboard.writeText(copyValue).catch(() => null);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const countdown = formatCountdown(handoff.expiresAt, nowMs);

  const borderClass = isSecondary
    ? 'border-violet-400/55 shadow-violet-950/30'
    : 'border-amber-400/55 shadow-amber-950/25';
  const badgeClass = isSecondary
    ? 'border-violet-400/40 bg-violet-500/20 text-violet-200'
    : 'border-amber-400/40 bg-amber-400/15 text-amber-200';
  const totalBoxClass = isSecondary
    ? 'border-violet-400/35 bg-violet-500/10'
    : 'border-amber-400/35 bg-amber-400/10';
  const accentText = isSecondary ? 'text-violet-300' : 'text-amber-300';
  const ctaClass = isSecondary
    ? 'bg-violet-500 text-white hover:bg-violet-400'
    : 'bg-amber-400 text-zinc-950 hover:bg-amber-300';

  return (
    <section
      id={isSecondary ? 'dual-hold-secondary' : 'dual-hold-primary'}
      className={`space-y-3 rounded-2xl border bg-zinc-900/95 p-4 shadow-lg ${borderClass}`}
    >
      {/* Top Choice / Account Identity & Countdown Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold uppercase ${badgeClass}`}
          >
            <UserCheck className="h-3 w-3" />
            {isSecondary ? '2nd Choice · Backup Account' : '1st Choice · Primary Account'}
          </span>
          {handoff.accountEmail && (
            <span className="max-w-[170px] truncate font-mono text-[10px] text-zinc-400">
              {handoff.accountEmail}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {countdown && (
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10px] font-bold ${
                countdown.urgent
                  ? 'border-rose-500/50 bg-rose-500/20 text-rose-200'
                  : 'border-zinc-700 bg-zinc-950 text-zinc-200'
              }`}
            >
              <Clock className="h-3 w-3" />
              {countdown.text}
            </span>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={onDismiss}
              aria-label="Dismiss payment card"
              className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Movie & Show Header */}
      <div className="flex items-start gap-2">
        {handoff.channel === 'banglaqr' ? (
          <QrCode className={`mt-0.5 h-4 w-4 shrink-0 ${accentText}`} />
        ) : (
          <CreditCard className={`mt-0.5 h-4 w-4 shrink-0 ${accentText}`} />
        )}
        <div className="min-w-0">
          <h3 className="text-xs font-bold text-white">
            {handoff.channel === 'banglaqr' && qrUrl
              ? 'Seats Locked — Scan Bangla QR'
              : 'Seats Locked — Payment Link Ready'}
          </h3>
          <p className="font-mono text-[10px] text-zinc-400">
            {handoff.movieTitle ? `${handoff.movieTitle} · ` : ''}
            {handoff.showDate ? `${handoff.showDate} ` : ''}
            {handoff.showTime ? `${formatShowTime12h(handoff.showTime)}` : ''}
          </p>
        </div>
      </div>

      {/* Seat Chips & Total Payable */}
      <div className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 ${totalBoxClass}`}>
        <div className="space-y-1">
          <p className={`font-mono text-[10px] font-bold tracking-wide uppercase ${accentText}`}>
            Locked Seats ({handoff.seatIds?.length ?? 0})
          </p>
          <div className="flex flex-wrap gap-1">
            {(handoff.seatIds ?? []).map((seat) => (
              <span
                key={seat}
                className="rounded-md border border-white/15 bg-zinc-950/80 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white"
              >
                {seat}
              </span>
            ))}
          </div>
        </div>
        {handoff.amountPaisa !== undefined && handoff.amountPaisa > 0 && (
          <div className="text-right">
            <p className="font-mono text-[9px] text-zinc-400 uppercase">Total Payable</p>
            <p className={`font-mono text-lg font-extrabold ${accentText}`}>
              {formatBdt(handoff.amountPaisa)}
            </p>
          </div>
        )}
      </div>

      {qrUrl && (
        <div className="flex flex-col items-center rounded-xl bg-white p-3">
          <img src={qrUrl} alt="Bangla QR Code" className="h-44 w-44 object-contain" />
          <span className="mt-1 text-[10px] font-semibold text-zinc-700">
            Scan with bKash, Nagad, or Bank App
          </span>
        </div>
      )}

      <div className={`rounded-xl border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] break-all ${accentText}`}>
        {handoff.url}
      </div>

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs font-semibold text-zinc-200 hover:border-amber-400 hover:text-amber-300"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? 'Copied!' : 'Copy'}
        </button>
        <a
          href={handoff.url}
          target="_blank"
          rel="noreferrer"
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-center text-xs font-bold transition ${ctaClass}`}
        >
          <ExternalLink className="h-3.5 w-3.5 shrink-0" />
          {isDualMode ? 'Pay This Hold' : 'Open Payment'}
        </a>
      </div>

      {onSwitchToCard &&
        handoff.channel === 'banglaqr' &&
        handoff.taskId &&
        handoff.txnId && (
          <button
            type="button"
            disabled={switchingToCard || releasing}
            onClick={() => void onSwitchToCard(handoff.taskId!, accountParam)}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-amber-400/45 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:opacity-50"
          >
            <CreditCard className="h-3.5 w-3.5" />
            {switchingToCard
              ? 'Switching to SSLCommerz (keeping hold)...'
              : 'Switch QR → SSLCommerz Card Link (Keep Hold)'}
          </button>
        )}

      {onRelockNext && !isDualMode && handoff.taskId && handoff.ticketId && (
        <button
          type="button"
          disabled={relocking || releasing || switchingToCard}
          onClick={() => void onRelockNext(handoff.taskId!)}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-950/30 px-3 py-2 text-xs font-semibold text-sky-200 transition hover:bg-sky-900/40 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${relocking ? 'animate-spin' : ''}`} />
          {relocking ? 'Releasing & Re-Locking Next Best...' : 'Release & Re-Lock Next Best Seats'}
        </button>
      )}

      {onReleaseHold && handoff.taskId && handoff.ticketId && (
        <button
          type="button"
          disabled={releasing}
          onClick={() => void onReleaseHold(handoff.taskId!, isDualMode ? accountParam : undefined)}
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-950/30 px-3 py-2 text-xs font-semibold text-rose-200 transition hover:bg-rose-900/45 disabled:opacity-50"
        >
          <Trash2 className="h-3.5 w-3.5" />
          {releasing
            ? 'Releasing Seats...'
            : isDualMode
              ? isSecondary
                ? 'Release Only 2nd Choice Hold'
                : 'Release Only 1st Choice Hold'
              : 'Release Seat Hold'}
        </button>
      )}
    </section>
  );
}
