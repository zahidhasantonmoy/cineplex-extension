import { useCallback, useEffect, useState } from 'react';
import { Globe, RefreshCw, Shield } from 'lucide-react';
import { apiFetch } from '@/shared/api-client/client';

interface ObscuraStatusResponse {
  enabled: boolean;
  transportMode?: 'primary' | 'rescue' | 'off';
  mode: 'off' | 'external-cdp' | 'embedded';
  connected: boolean;
  hasKcCookieInContext: boolean;
  fallbackCount?: number;
  lastSyncAt?: string;
  lastWarmAt?: string;
  lastRescueAt?: string;
  lastRescueStatus?: string;
  lastError?: string;
}

export function ObscuraCard() {
  const [status, setStatus] = useState<ObscuraStatusResponse | null>(null);
  const [warming, setWarming] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const data = await apiFetch<ObscuraStatusResponse>('/api/obscura/status');
      setStatus(data);
    } catch {
      // Ignore transient load failure
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleWarm = async () => {
    setWarming(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        status: ObscuraStatusResponse;
        warm: { ok: boolean; loadMs: number; error?: string };
      }>('/api/obscura/warm', { method: 'POST', body: '{}' });
      setStatus(res.status);
      setFeedback(
        res.warm.ok
          ? `Warmed clearance in ${res.warm.loadMs}ms`
          : `Warm failed: ${res.warm.error ?? 'unknown error'}`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Warm request failed');
    } finally {
      setWarming(false);
    }
  };

  const handleSync = async () => {
    setSyncing(true);
    setFeedback(null);
    try {
      const res = await apiFetch<{
        status: ObscuraStatusResponse;
        sync: { updatedKc: boolean; cookieCount: number };
      }>('/api/obscura/sync', { method: 'POST', body: '{}' });
      setStatus(res.status);
      setFeedback(
        `Synced ${res.sync.cookieCount} cookies${res.sync.updatedKc ? ' (session updated)' : ''}`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Cookie sync failed');
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
      <div className="mb-3 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-emerald-400" />
          <h3 className="text-sm font-semibold text-zinc-100">Obscura Browser Guardian</h3>
        </div>
        <span
          className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
            status?.enabled
              ? status.connected
                ? 'bg-emerald-500/15 text-emerald-300'
                : 'bg-amber-500/15 text-amber-300'
              : 'bg-zinc-800 text-zinc-400'
          }`}
        >
          {status ? `${status.mode}${status.connected ? ' · connected' : ''}` : 'loading...'}
        </span>
      </div>

      <div className="space-y-1.5 text-xs text-zinc-400">
        <div>
          Transport:{' '}
          <span className="text-zinc-200">
            {status?.transportMode ?? 'rescue'} · Fallbacks: {status?.fallbackCount ?? 0}
          </span>
        </div>
        <div>
          Context cookie:{' '}
          <span className="text-zinc-200">
            {status?.hasKcCookieInContext ? 'Seeded (__Host-kc_session)' : 'Not seeded'}
          </span>
        </div>
        {status?.lastWarmAt && (
          <div>Last warm: {new Date(status.lastWarmAt).toLocaleTimeString()}</div>
        )}
        {status?.lastSyncAt && (
          <div>Last sync: {new Date(status.lastSyncAt).toLocaleTimeString()}</div>
        )}
        {status?.lastRescueAt && (
          <div>
            Last rescue: {status.lastRescueStatus ?? 'unknown'} at{' '}
            {new Date(status.lastRescueAt).toLocaleTimeString()}
          </div>
        )}
        {status?.lastError && (
          <div className="text-amber-400">Last error: {status.lastError}</div>
        )}
        {feedback && <div className="text-emerald-300">{feedback}</div>}
      </div>

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => void handleWarm()}
          disabled={!status?.enabled || warming}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
        >
          <Globe className="h-3.5 w-3.5" />
          {warming ? 'Warming...' : 'Warm now'}
        </button>
        <button
          type="button"
          onClick={() => void handleSync()}
          disabled={!status?.enabled || syncing}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-medium text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {syncing ? 'Syncing...' : 'Sync cookies now'}
        </button>
      </div>
    </div>
  );
}
