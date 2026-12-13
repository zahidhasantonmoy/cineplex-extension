import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Copy,
  CreditCard,
  ExternalLink,
  Loader2,
  QrCode,
  RefreshCw,
  X,
} from 'lucide-react';
import type { PaymentHandoffState } from '../../lib/types';
import { formatBdt } from '../../lib/validators';

interface PaymentHandoffCardProps {
  handoff: PaymentHandoffState;
  nowMs: number;
  switchingToCard?: boolean;
  relocking?: boolean;
  onFocusTab: () => void;
  onSwitchToCard?: () => void;
  onRelockNext?: () => void;
  onConfirmOwnerReceipt?: () => void;
  onDismiss: () => void;
}

function formatRemaining(expiresAt?: string, nowMs = Date.now()): string | null {
  if (!expiresAt) return null;
  const target = Date.parse(expiresAt);
  if (Number.isNaN(target)) return null;
  const diffSec = Math.max(0, Math.floor((target - nowMs) / 1000));
  const m = Math.floor(diffSec / 60);
  const s = diffSec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export function PaymentHandoffCard({
  handoff,
  nowMs,
  switchingToCard = false,
  relocking = false,
  onFocusTab,
  onSwitchToCard,
  onRelockNext,
  onConfirmOwnerReceipt,
  onDismiss,
}: PaymentHandoffCardProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (handoff.channel !== 'banglaqr' || !handoff.qrPayload) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(handoff.qrPayload, {
      width: 220,
      margin: 2,
      color: { dark: '#09090b', light: '#ffffff' },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [handoff.channel, handoff.qrPayload]);

  const remaining = formatRemaining(handoff.expiresAt, nowMs);
  const isSettled = handoff.status === 'Settled';
  const copyValue = handoff.channel === 'banglaqr' ? (handoff.qrPayload ?? handoff.url) : handoff.url;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyValue);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard fallback ignored
    }
  };

  return (
    <section
      className={`space-y-2.5 rounded-2xl border p-3.5 ${
        isSettled
          ? 'border-emerald-400/60 bg-emerald-950/40'
          : 'border-amber-400/50 bg-zinc-900/95 shadow-lg shadow-amber-950/20'
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {isSettled ? (
            <CheckCircle2 className="h-4 w-4 text-emerald-400" />
          ) : handoff.channel === 'banglaqr' ? (
            <QrCode className="h-4 w-4 text-amber-400" />
          ) : (
            <CreditCard className="h-4 w-4 text-amber-400" />
          )}
          <div>
            <p className="text-xs font-bold text-white">
              {isSettled
                ? 'Confirmed Paid!'
                : handoff.channel === 'banglaqr'
                  ? 'Held (Unpaid) — Bangla QR Ready'
                  : 'Held (Unpaid) — SSLCommerz Link'}
            </p>
            <p className="font-mono text-[10px] text-zinc-400">
              {handoff.amountPaisa ? `${formatBdt(handoff.amountPaisa)} · ` : ''}
              {isSettled
                ? 'Authoritative / Owner-Verified'
                : remaining
                  ? `Hold/Pay expires in ${remaining}`
                  : 'Complete payment now'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss payment card"
          className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Scannable Bangla QR Image */}
      {handoff.channel === 'banglaqr' && qrDataUrl && !isSettled && (
        <div className="flex flex-col items-center rounded-xl bg-white p-2.5">
          <img
            src={qrDataUrl}
            alt="Bangla QR Code"
            className="h-44 w-44 rounded-md object-contain"
          />
          <span className="mt-1 text-[10px] font-semibold text-zinc-700">
            Scan with bKash, Nagad, or Bank App
          </span>
        </div>
      )}

      {/* SSLCommerz Direct Link Box */}
      {handoff.channel === 'sslcommerz' && !isSettled && (
        <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-2 font-mono text-[10px] break-all text-amber-300">
          {handoff.url}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs font-semibold text-zinc-200 hover:border-amber-400 hover:text-amber-300"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          {copied ? 'Copied!' : handoff.channel === 'banglaqr' ? 'Copy QR' : 'Copy Link'}
        </button>

        <button
          type="button"
          onClick={onFocusTab}
          className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-zinc-950 hover:bg-amber-300"
        >
          Open Page <ExternalLink className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* 1-Click Bangla QR -> Card Switch without losing 10-min seat hold */}
      {handoff.channel === 'banglaqr' && !isSettled && handoff.txnId && onSwitchToCard && (
        <button
          type="button"
          disabled={switchingToCard}
          onClick={onSwitchToCard}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-50"
        >
          {switchingToCard ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ArrowLeftRight className="h-3.5 w-3.5" />
          )}
          Switch to Card (Keep 10m Seat Hold)
        </button>
      )}

      {/* Release current hold & lock next best available seats */}
      {!isSettled && onRelockNext && (
        <button
          type="button"
          data-testid="relock-next-btn"
          disabled={relocking || switchingToCard}
          onClick={onRelockNext}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-sky-500/40 bg-sky-950/30 px-3 py-2 text-xs font-semibold text-sky-200 transition hover:bg-sky-900/40 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${relocking ? 'animate-spin' : ''}`} />
          {relocking ? 'Releasing & Re-Locking Next Best...' : 'Release & Re-Lock Next Best Seats'}
        </button>
      )}

      {/* FR-08: Owner-Verified Receipt Confirmation */}
      {!isSettled && onConfirmOwnerReceipt && (
        <button
          type="button"
          onClick={onConfirmOwnerReceipt}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-[11px] font-medium text-zinc-300 hover:border-emerald-400 hover:text-emerald-300"
        >
          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          I Have Paid (Verify Receipt)
        </button>
      )}
    </section>
  );
}
