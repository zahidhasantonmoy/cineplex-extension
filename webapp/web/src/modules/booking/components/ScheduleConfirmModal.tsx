import { useEffect } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  CreditCard,
  Film,
  Loader2,
  MapPin,
  QrCode,
  Sparkles,
  X,
} from 'lucide-react';
import type { PaymentMethod } from '@/shared/types';
import { formatBdt } from '@/shared/utils/formatters';

export interface ScheduleSummaryData {
  taskLabel: string;
  movieTitle: string;
  branchName: string;
  hallName: string;
  dateLabel: string;
  formatLabel: string;
  timeSlotLabel: string;
  seatCount: number;
  seatTypeLabel: string;
  zone: string;
  manualSeatIds: string[];
  priceDisplay: string;
  priceSubtext: string;
  maxTotalBdt: number;
  paymentMethod: PaymentMethod;
  phone: string;
  scheduledAtIso: string;
  duplicateWarning?: string;
}

interface ScheduleConfirmModalProps {
  summary: ScheduleSummaryData | null;
  submitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

export function ScheduleConfirmModal({
  summary,
  submitting,
  onCancel,
  onConfirm,
}: ScheduleConfirmModalProps) {
  useEffect(() => {
    if (!summary) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [summary, submitting, onCancel]);

  if (!summary) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="schedule-confirm-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
    >
      <div className="animate-card-in w-full max-w-lg overflow-hidden rounded-2xl border border-amber-400/40 bg-zinc-900 shadow-2xl shadow-black/70">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-800 bg-zinc-950/80 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-400/15 text-amber-400 ring-1 ring-amber-400/35">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h2 id="schedule-confirm-title" className="text-sm font-bold text-white">
                Confirm Scheduled Booking Task
              </h2>
              <p className="text-[11px] text-zinc-400">
                Review your task summary before arming the VPS scheduler.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            aria-label="Close summary modal"
            className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-white disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="max-h-[70vh] space-y-3.5 overflow-y-auto p-5 text-xs">
          {/* Scheduled Start Time Highlight */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-950/25 px-3.5 py-2.5">
            <div className="flex items-center gap-2">
              <Clock className="h-4 w-4 text-sky-400" />
              <div>
                <p className="font-mono text-[10px] font-bold text-sky-300 uppercase">
                  Scheduled Launch
                </p>
                <p className="text-xs font-bold text-white">
                  {new Date(summary.scheduledAtIso).toLocaleString()}
                </p>
              </div>
            </div>
            <span className="rounded-full border border-sky-500/30 bg-sky-500/15 px-2.5 py-0.5 font-mono text-[10px] font-semibold text-sky-300">
              T-5m Telegram Alert ON
            </span>
          </div>

          {summary.duplicateWarning && (
            <div className="flex items-start gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
              <span>{summary.duplicateWarning}</span>
            </div>
          )}

          {/* Details Grid */}
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
              <dt className="flex items-center gap-1 text-[10px] text-zinc-500 uppercase">
                <Film className="h-3 w-3 text-amber-400" /> Movie &amp; Task
              </dt>
              <dd className="mt-0.5 font-semibold text-white">{summary.movieTitle}</dd>
              <dd className="text-[10px] text-zinc-400">{summary.taskLabel}</dd>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
              <dt className="flex items-center gap-1 text-[10px] text-zinc-500 uppercase">
                <MapPin className="h-3 w-3 text-amber-400" /> Branch &amp; Hall
              </dt>
              <dd className="mt-0.5 font-semibold text-white">{summary.branchName}</dd>
              <dd className="text-[10px] text-zinc-400">
                {summary.hallName} · {summary.formatLabel}
              </dd>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
              <dt className="flex items-center gap-1 text-[10px] text-zinc-500 uppercase">
                <Calendar className="h-3 w-3 text-amber-400" /> Date &amp; Time Slot
              </dt>
              <dd className="mt-0.5 font-semibold text-white">{summary.dateLabel}</dd>
              <dd className="text-[10px] text-zinc-400">{summary.timeSlotLabel}</dd>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
              <dt className="text-[10px] text-zinc-500 uppercase">Seats &amp; Type</dt>
              <dd className="mt-0.5 font-semibold text-white">
                {summary.manualSeatIds.length > 0
                  ? `${summary.manualSeatIds.length} manual (${summary.manualSeatIds.join(', ')})`
                  : `${summary.seatCount} seat(s) · ${summary.zone}`}
              </dd>
              <dd className="text-[10px] text-zinc-400">{summary.seatTypeLabel}</dd>
            </div>
          </dl>

          {/* Payment & Total Price Summary */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-400/35 bg-amber-400/10 px-4 py-3">
            <div className="flex items-center gap-2">
              {summary.paymentMethod === 'sslcommerz-banglaqr' ? (
                <QrCode className="h-4 w-4 text-amber-400" />
              ) : (
                <CreditCard className="h-4 w-4 text-amber-400" />
              )}
              <div>
                <p className="text-xs font-bold text-white">
                  {summary.paymentMethod === 'sslcommerz-banglaqr'
                    ? 'Bangla QR (bKash / Nagad)'
                    : 'SSLCommerz Payment Link'}
                </p>
                <p className="text-[10px] text-zinc-300">
                  {summary.phone ? `SMS: ${summary.phone}` : 'SMS Phone: Default / Optional'}
                  {summary.maxTotalBdt > 0
                    ? ` · Cap: ${formatBdt(summary.maxTotalBdt * 100)}`
                    : ''}
                </p>
              </div>
            </div>
            <div className="text-right">
              <p className="font-mono text-[10px] text-amber-300 uppercase">Estimated Total</p>
              <p className="font-mono text-base font-extrabold text-amber-300">
                {summary.priceDisplay}
              </p>
              <p className="text-[10px] text-zinc-400">{summary.priceSubtext}</p>
            </div>
          </div>
        </div>

        {/* Footer Buttons */}
        <div className="flex items-center justify-end gap-2.5 border-t border-zinc-800 bg-zinc-950/70 px-5 py-3.5">
          <button
            type="button"
            disabled={submitting}
            onClick={onCancel}
            className="rounded-xl border border-zinc-700 bg-zinc-900 px-4 py-2 text-xs font-semibold text-zinc-300 transition hover:border-zinc-600 hover:text-white disabled:opacity-40"
          >
            Cancel / Edit
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={onConfirm}
            className="inline-flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 px-4 py-2 text-xs font-extrabold text-zinc-950 shadow-lg shadow-amber-500/20 transition hover:from-amber-300 hover:to-amber-400 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <CheckCircle2 className="h-3.5 w-3.5" />
            )}
            {submitting ? 'Scheduling...' : 'Confirm & Schedule Task'}
          </button>
        </div>
      </div>
    </div>
  );
}
