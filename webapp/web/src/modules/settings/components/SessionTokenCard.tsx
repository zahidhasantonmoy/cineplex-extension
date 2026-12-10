import { useState } from 'react';
import { CheckCircle2, Globe, KeyRound, LogOut, ShieldAlert } from 'lucide-react';
import type { AppSettings } from '@/shared/types';

interface SessionTokenCardProps {
  settings: AppSettings | null;
  saving: boolean;
  startingBrowserLogin?: boolean;
  onSave: (payload: {
    kcSessionCookie?: string;
    manualAccessToken?: string;
    clearAuth?: boolean;
  }) => Promise<unknown>;
  onBrowserLogin?: () => Promise<unknown>;
}

export function SessionTokenCard({
  settings,
  saving,
  startingBrowserLogin = false,
  onSave,
  onBrowserLogin,
}: SessionTokenCardProps) {
  const [kcCookie, setKcCookie] = useState('');
  const [bearerToken, setBearerToken] = useState('');
  const auth = settings?.auth;

  return (
    <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <KeyRound className="h-4 w-4 text-amber-400" />
          <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
            Session Token Login
          </h2>
        </div>
        {auth?.authenticated ? (
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-300">
            <CheckCircle2 className="h-3 w-3" />
            {auth.user?.email ?? `Active (${auth.mode})`}
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2.5 py-0.5 text-[10px] font-semibold text-amber-300">
            <ShieldAlert className="h-3 w-3" />
            Not Signed In
          </span>
        )}
      </div>

      <p className="text-[11px] leading-relaxed text-zinc-400">
        Sign in via a visible Star Cineplex browser window to auto-capture your 30-day{' '}
        <code className="text-amber-300">__Host-kc_session</code> cookie, or paste your cookie /
        Bearer <code className="text-amber-300">accessToken</code> manually below.
      </p>

      {onBrowserLogin && (
        <button
          type="button"
          disabled={startingBrowserLogin}
          onClick={() => void onBrowserLogin()}
          className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-amber-400/50 bg-amber-500/15 px-3 py-2 text-xs font-bold text-amber-300 transition hover:bg-amber-500/25 disabled:opacity-50"
        >
          <Globe className="h-3.5 w-3.5" />
          {startingBrowserLogin
            ? 'Opening Star Cineplex Sign-In...'
            : 'Sign In via Browser (Auto-Capture 30d Session)'}
        </button>
      )}

      <div className="space-y-2">
        <div>
          <label htmlFor="kc-cookie-input" className="mb-1 block text-[11px] font-medium text-zinc-300">
            __Host-kc_session Cookie {settings?.hasKcSessionCookie ? '(Saved)' : ''}
          </label>
          <input
            id="kc-cookie-input"
            type="password"
            placeholder="Paste __Host-kc_session value..."
            value={kcCookie}
            onChange={(e) => setKcCookie(e.target.value)}
            className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-amber-400"
          />
        </div>

        <div>
          <label htmlFor="bearer-token-input" className="mb-1 block text-[11px] font-medium text-zinc-300">
            Or Bearer Access Token (Optional)
          </label>
          <input
            id="bearer-token-input"
            type="password"
            placeholder="eyJhbGciOiJIUzI1NiIs..."
            value={bearerToken}
            onChange={(e) => setBearerToken(e.target.value)}
            className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none focus:border-amber-400"
          />
        </div>
      </div>

      {auth?.error && !auth.authenticated && (
        <p className="rounded-lg border border-rose-500/30 bg-rose-950/30 px-2.5 py-1.5 text-[11px] text-rose-300">
          {auth.error}
        </p>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          disabled={saving || (!kcCookie.trim() && !bearerToken.trim())}
          onClick={() =>
            void onSave({
              kcSessionCookie: kcCookie.trim() || undefined,
              manualAccessToken: bearerToken.trim() || undefined,
            }).then(() => {
              setKcCookie('');
              setBearerToken('');
            })
          }
          className="flex-1 rounded-xl bg-amber-400 px-3 py-2 text-xs font-bold text-zinc-950 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {saving ? 'Verifying...' : 'Verify & Save Session'}
        </button>

        {(settings?.hasKcSessionCookie || settings?.hasManualAccessToken) && (
          <button
            type="button"
            disabled={saving}
            onClick={() => void onSave({ clearAuth: true })}
            className="inline-flex items-center gap-1 rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs font-semibold text-zinc-300 hover:border-rose-400 hover:text-rose-300"
          >
            <LogOut className="h-3.5 w-3.5" />
            Clear
          </button>
        )}
      </div>
    </section>
  );
}
