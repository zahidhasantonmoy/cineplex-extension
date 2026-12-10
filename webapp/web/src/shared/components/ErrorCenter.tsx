import { AlertTriangle, ArrowRight, Lightbulb, Settings, X } from 'lucide-react';
import type { AppErrorEvent } from '@/shared/types';

interface ErrorCenterProps {
  errors: AppErrorEvent[];
  onDismiss: (id: string) => void;
  onClearAll: () => void;
  onOpenSettings?: () => void;
}

interface ErrorGuidance {
  steps: string;
  showSettingsCta?: boolean;
}

function getErrorGuidance(err: AppErrorEvent): ErrorGuidance {
  const code = (err.code ?? '').toUpperCase();
  const combined = `${err.error} ${err.detail}`.toLowerCase();

  if (code === 'AUTH_REQUIRED' || combined.includes('session') || combined.includes('401')) {
    return {
      steps:
        'Open Settings → click "Capture via Browser Sign-In" (or paste a fresh __Host-kc_session cookie), then resume the task.',
      showSettingsCta: true,
    };
  }
  if (code === 'INVALID_SCHEDULE_TIME') {
    return {
      steps:
        'Pick a future "Start At" date & time (at least 1 minute ahead), or switch the launch mode to "Book Now (Instant)".',
    };
  }
  if (code === 'INVALID_PHONE') {
    return {
      steps:
        'Enter an 11-digit Bangladesh mobile number starting with 01 (e.g., 01712345678), or leave the phone field blank.',
    };
  }
  if (
    code === 'TELEGRAM_NOT_CONFIGURED' ||
    code === 'TELEGRAM_SEND_FAILED' ||
    code === 'TELEGRAM_CREATE_NOTIFY_FAIL'
  ) {
    return {
      steps:
        'Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in webapp/.env, restart the server, and press "Send Test Alert" in Settings.',
      showSettingsCta: true,
    };
  }
  if (code === 'BROWSER_LOGIN_UNAVAILABLE' || code === 'BROWSER_LOGIN_FAILED') {
    return {
      steps:
        'If running on a headless VPS without a display, copy __Host-kc_session from Chrome DevTools on starcineplex.com and paste it in Settings.',
      showSettingsCta: true,
    };
  }
  if (combined.includes('409') || combined.includes('already') || combined.includes('taken')) {
    return {
      steps:
        'Those seats were just taken by someone else. Refresh the Live Seat Map below and pick open seats, or let auto-selection choose the best open seats.',
    };
  }
  if (combined.includes('api 500') || combined.includes('api 502') || combined.includes('api 503') || combined.includes('500')) {
    return {
      steps:
        'Star Cineplex upstream server (api.kichole.com) had a temporary 5xx blip. Wait 2–3 seconds and click Sync — cached data is used automatically when available.',
    };
  }
  if (combined.includes('network') || combined.includes('fetch') || combined.includes('timeout')) {
    return {
      steps:
        'Check your internet connection and verify the Star Cineplex / Ki Chole API is reachable, then click Sync to retry.',
    };
  }
  return {
    steps:
      'Review the exact reason above, adjust the highlighted setting, and retry. Check the Activity Log for full timeline details.',
  };
}

export function ErrorCenter({ errors, onDismiss, onClearAll, onOpenSettings }: ErrorCenterProps) {
  if (errors.length === 0) return null;

  return (
    <section
      role="alert"
      aria-live="assertive"
      aria-label="Error notifications"
      className="animate-toast-in mx-auto max-w-7xl px-4 pt-3"
    >
      <div className="space-y-2.5 rounded-2xl border border-rose-500/45 bg-rose-950/40 p-3.5 shadow-lg shadow-rose-950/30 backdrop-blur">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-rose-200">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-rose-500/20 text-rose-400">
              <AlertTriangle className="h-3.5 w-3.5" />
            </span>
            <span>Action Needed &amp; Diagnostics ({errors.length})</span>
          </div>
          <button
            type="button"
            onClick={onClearAll}
            className="rounded-lg px-2 py-1 text-[11px] font-semibold text-rose-300 transition hover:bg-rose-900/40 hover:text-white"
          >
            Clear All
          </button>
        </div>

        <div className="space-y-2">
          {errors.map((err) => {
            const guidance = getErrorGuidance(err);
            return (
              <div
                key={err.id}
                className="animate-card-in flex items-start justify-between gap-3 rounded-xl border border-rose-500/30 bg-zinc-950/90 p-3 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-rose-300">
                      {err.source.toUpperCase()} · {err.code}
                    </span>
                    <span className="font-semibold text-rose-100">{err.error}</span>
                    <span className="font-mono text-[10px] text-zinc-500">
                      {new Date(err.timestamp).toLocaleTimeString()}
                    </span>
                  </div>

                  <p className="text-[11px] text-rose-200/90">
                    <strong className="text-rose-200">Why:</strong> {err.detail}
                  </p>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
                    <div className="flex items-start gap-1.5">
                      <Lightbulb className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                      <span>
                        <strong className="text-amber-300">How to fix:</strong> {guidance.steps}
                      </span>
                    </div>
                    {guidance.showSettingsCta && onOpenSettings && (
                      <button
                        type="button"
                        onClick={onOpenSettings}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-400 px-2.5 py-1 text-[10px] font-bold text-zinc-950 transition hover:bg-amber-300"
                      >
                        <Settings className="h-3 w-3" />
                        Open Settings
                        <ArrowRight className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => onDismiss(err.id)}
                  aria-label="Dismiss error"
                  className="shrink-0 rounded-lg p-1 text-rose-300/70 transition hover:bg-rose-900/40 hover:text-white"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
