import { Bell, Send } from 'lucide-react';
import type { AppSettings } from '@/shared/types';

interface TelegramConfigCardProps {
  settings: AppSettings | null;
  testing: boolean;
  onTest: () => Promise<unknown>;
}

export function TelegramConfigCard({ settings, testing, onTest }: TelegramConfigCardProps) {
  return (
    <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Bell className="h-4 w-4 text-amber-400" />
          <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
            Telegram Notifications (.env)
          </h2>
        </div>
        <span
          className={`shrink-0 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-[10px] font-semibold ${
            settings?.telegramConfigured
              ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
              : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
          }`}
        >
          {settings?.telegramConfigured ? 'Configured in .env' : 'Missing in .env'}
        </span>
      </div>

      <p className="text-[11px] text-zinc-400">
        Telegram secrets are loaded securely from <code className="text-amber-300">webapp/.env</code>{' '}
        (<code>TELEGRAM_BOT_TOKEN</code> &amp; <code>TELEGRAM_CHAT_ID</code>). Alerts are sent on{' '}
        <strong>task creation</strong>, <strong>5 minutes before start</strong>, and with the{' '}
        <strong>QR / Payment Link</strong> on completion.
      </p>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <div className="rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2">
          <p className="text-[10px] text-zinc-500 uppercase">TELEGRAM_BOT_TOKEN</p>
          <p className="mt-0.5 font-mono text-xs text-zinc-200">
            {settings?.telegramBotTokenMasked || 'Not set in .env'}
          </p>
        </div>
        <div className="rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2">
          <p className="text-[10px] text-zinc-500 uppercase">TELEGRAM_CHAT_ID</p>
          <p className="mt-0.5 font-mono text-xs text-zinc-200">
            {settings?.telegramChatId || 'Not set in .env'}
          </p>
        </div>
      </div>

      <div className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-950 px-3 py-2.5 text-[11px]">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-[10px] text-zinc-400 uppercase">APP_PUBLIC_URL</span>
          <span
            className={`rounded-full px-2 py-0.5 font-mono text-[9px] font-bold uppercase ${
              settings?.appPublicUrlIsHttps
                ? 'bg-emerald-500/20 text-emerald-300'
                : 'bg-amber-500/15 text-amber-300'
            }`}
          >
            {settings?.appPublicUrlIsHttps ? 'HTTPS Inline Buttons ON' : 'Localhost (Text Links)'}
          </span>
        </div>
        <p className="font-mono text-xs text-zinc-200">
          {settings?.appPublicUrl || 'http://localhost:4100'}
        </p>
        <p className="text-[10px] text-zinc-400">
          Two-way Telegram bot commands active: <code>/status</code>, <code>/readiness</code>,{' '}
          <code>/release</code>, <code>/pause &lt;id&gt;</code>, <code>/resume &lt;id&gt;</code>,{' '}
          <code>/help</code>.
        </p>
      </div>

      <button
        type="button"
        disabled={testing}
        onClick={() => void onTest()}
        className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500/20 px-3 py-2 text-xs font-semibold text-sky-300 transition hover:bg-sky-500/30 disabled:opacity-40"
      >
        <Send className="h-3.5 w-3.5" />
        {testing ? 'Sending Test Alert...' : 'Send Test Telegram Alert'}
      </button>
    </section>
  );
}
