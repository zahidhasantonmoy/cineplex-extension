import { useState, type FormEvent } from 'react';
import { Lock, Ticket } from 'lucide-react';

interface LoginPageProps {
  submitting: boolean;
  error: string | null;
  usingDefaults: boolean;
  onLogin: (username: string, password: string) => Promise<boolean>;
}

export function LoginPage({ submitting, error, usingDefaults, onLogin }: LoginPageProps) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void onLogin(username, password);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-4 text-zinc-100">
      <div className="w-full max-w-sm space-y-5 rounded-3xl border border-zinc-800 bg-zinc-900/80 p-6 shadow-2xl shadow-black/60">
        <div className="flex flex-col items-center text-center">
          <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-400/15 text-amber-400 ring-1 ring-amber-400/30">
            <Ticket className="h-6 w-6" />
          </div>
          <h1 className="text-base font-bold text-white">Star Cineplex Auto-Booker</h1>
          <p className="mt-1 font-mono text-[11px] text-zinc-400">
            VPS Command Center · Sign In
          </p>
        </div>

        {usingDefaults && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
            Using fallback dev credentials because <code>APP_USERNAME</code> /{' '}
            <code>APP_PASSWORD</code> are not customized in <code>.env</code>.
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200"
          >
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1">
            <label htmlFor="app-login-username" className="text-xs font-medium text-zinc-300">
              Username
            </label>
            <input
              id="app-login-username"
              type="text"
              autoComplete="username"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="APP_USERNAME"
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="app-login-password" className="text-xs font-medium text-zinc-300">
              Password
            </label>
            <input
              id="app-login-password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="APP_PASSWORD"
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
            />
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-amber-400 px-4 py-2.5 text-xs font-bold text-zinc-950 transition hover:bg-amber-300 disabled:opacity-50"
          >
            <Lock className="h-3.5 w-3.5" />
            {submitting ? 'Signing In...' : 'Sign In to Dashboard'}
          </button>
        </form>
      </div>
    </div>
  );
}
