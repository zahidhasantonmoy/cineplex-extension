import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Check, Copy, CreditCard, ExternalLink, QrCode, X } from 'lucide-react';
import type { PaymentHandoff } from '@/shared/types';
import { formatBdt, formatShowTime12h } from '@/shared/utils/formatters';

interface PaymentHandoffCardProps {
  handoff: PaymentHandoff;
  releasing?: boolean;
  switchingToCard?: boolean;
  onSwitchToCard?: (taskId: string) => Promise<unknown>;
  onReleaseHold?: (taskId: string) => Promise<unknown>;
  onDismiss: () => void;
}

export function PaymentHandoffCard({
  handoff,
  releasing = false,
  switchingToCard = false,
  onSwitchToCard,
  onReleaseHold,
  onDismiss,
}: PaymentHandoffCardProps) {
  const [qrUrl, setQrUrl] = useState<string | null>(handoff.qrDataUrl ?? null);
  const [copied, setCopied] = useState(false);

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

  return (
    <section className="space-y-3 rounded-2xl border border-amber-400/50 bg-zinc-900/95 p-4 shadow-lg shadow-amber-950/25">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          {handoff.channel === 'banglaqr' ? (
            <QrCode className="h-4 w-4 text-amber-400" />
          ) : (
            <CreditCard className="h-4 w-4 text-amber-400" />
          )}
          <div>
            <h3 className="text-xs font-bold text-white">
              {handoff.channel === 'banglaqr' && qrUrl
                ? 'Seats Locked — Scan Bangla QR'
                : 'Seats Locked — Payment Link Ready'}
            </h3>
            <p className="font-mono text-[10px] text-zinc-400">
              {handoff.movieTitle ? `${handoff.movieTitle} · ` : ''}
              {handoff.showDate ? `${handoff.showDate} ` : ''}
              {handoff.showTime ? `${formatShowTime12h(handoff.showTime)} · ` : ''}
              {handoff.seatIds?.length ? `Seats: ${handoff.seatIds.join(', ')} · ` : ''}
              {handoff.amountPaisa ? formatBdt(handoff.amountPaisa) : ''}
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

      {qrUrl && (
        <div className="flex flex-col items-center rounded-xl bg-white p-3">
          <img src={qrUrl} alt="Bangla QR Code" className="h-48 w-48 object-contain" />
          <span className="mt-1 text-[10px] font-semibold text-zinc-700">
            Scan with bKash, Nagad, or Bank App
          </span>
        </div>
      )}

      <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px] break-all text-amber-300">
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
          className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-zinc-950 hover:bg-amber-300"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          Open Payment
        </a>
      </div>

      {onSwitchToCard &&
        handoff.channel === 'banglaqr' &&
        handoff.taskId &&
        handoff.txnId && (
          <button
            type="button"
            disabled={switchingToCard || releasing}
            onClick={() => void onSwitchToCard(handoff.taskId!)}
            className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-amber-400/45 bg-amber-500/15 px-3 py-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:opacity-50"
          >
            <CreditCard className="h-3.5 w-3.5" />
            {switchingToCard
              ? 'Switching to SSLCommerz (keeping hold)...'
              : 'Switch QR → SSLCommerz Card Link (Keep Hold)'}
          </button>
        )}

      {onReleaseHold && handoff.taskId && handoff.ticketId && (
        <button
          type="button"
          disabled={releasing}
          onClick={() => void onReleaseHold(handoff.taskId!)}
          className="w-full rounded-xl border border-rose-500/40 bg-rose-950/30 px-3 py-2 text-xs font-semibold text-rose-300 transition hover:bg-rose-900/40 disabled:opacity-50"
        >
          {releasing ? 'Releasing Hold...' : 'Release Seat Hold'}
        </button>
      )}
    </section>
  );
}
