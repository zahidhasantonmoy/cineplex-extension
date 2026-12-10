import { AlertTriangle, X } from 'lucide-react';
import type { AppErrorEvent } from '@/shared/types';

interface ErrorCenterProps {
  errors: AppErrorEvent[];
  onDismiss: (id: string) => void;
  onClearAll: () => void;
}

export function ErrorCenter({ errors, onDismiss, onClearAll }: ErrorCenterProps) {
  if (errors.length === 0) return null;

  return (
    <section
      aria-label="Error notifications"
      className="mx-auto max-w-7xl px-4 pt-3"
    >
      <div className="space-y-2 rounded-2xl border border-rose-500/40 bg-rose-950/35 p-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-xs font-bold text-rose-200">
            <AlertTriangle className="h-4 w-4 text-rose-400" />
            <span>Errors &amp; Diagnostics ({errors.length})</span>
          </div>
          <button
            type="button"
            onClick={onClearAll}
            className="text-[11px] font-semibold text-rose-300 hover:text-white"
          >
            Clear All
          </button>
        </div>

        <div className="space-y-1.5">
          {errors.map((err) => (
            <div
              key={err.id}
              className="flex items-start justify-between gap-2 rounded-xl border border-rose-500/25 bg-zinc-950/80 px-3 py-2 text-xs"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-300">
                    {err.source.toUpperCase()} · {err.code}
                  </span>
                  <span className="font-semibold text-rose-100">{err.error}</span>
                </div>
                <p className="mt-0.5 text-[11px] text-rose-200/85">
                  <strong>Reason:</strong> {err.detail}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onDismiss(err.id)}
                aria-label="Dismiss error"
                className="shrink-0 rounded p-1 text-rose-300/70 hover:bg-rose-900/40 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
