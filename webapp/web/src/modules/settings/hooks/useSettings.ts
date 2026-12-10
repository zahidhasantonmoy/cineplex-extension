import { useCallback, useEffect, useState } from 'react';
import { ApiClientError, apiFetch } from '@/shared/api-client/client';
import type { AppErrorEvent, AppSettings, DefaultBookingPreferences } from '@/shared/types';

export function useSettings(onError?: (err: AppErrorEvent) => void) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingAuth, setSavingAuth] = useState(false);
  const [startingBrowserLogin, setStartingBrowserLogin] = useState(false);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [testingTelegram, setTestingTelegram] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const reportErr = useCallback(
    (source: string, err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Unexpected error';
      const detail = err instanceof ApiClientError ? err.detail : msg;
      const code = err instanceof ApiClientError ? err.code : 'CLIENT_ERROR';
      setMessage({ type: 'err', text: `${msg}: ${detail}` });
      onError?.({
        id: crypto.randomUUID(),
        source,
        code,
        error: msg,
        detail,
        timestamp: new Date().toISOString(),
      });
    },
    [onError]
  );

  const refresh = useCallback(async () => {
    try {
      const data = await apiFetch<AppSettings>('/api/settings');
      setSettings(data);
    } catch (err) {
      reportErr('settings', err);
    } finally {
      setLoading(false);
    }
  }, [reportErr]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const saveSessionToken = useCallback(
    async (payload: { kcSessionCookie?: string; manualAccessToken?: string; clearAuth?: boolean }) => {
      setSavingAuth(true);
      setMessage(null);
      try {
        const updated = await apiFetch<AppSettings>('/api/auth/session', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setSettings(updated);
        setMessage({
          type: updated.auth.authenticated ? 'ok' : 'err',
          text: updated.auth.authenticated
            ? `Session verified (${updated.auth.user?.email ?? updated.auth.mode})`
            : updated.auth.error ?? 'Session not authenticated',
        });
        return updated;
      } catch (err) {
        reportErr('auth', err);
        return null;
      } finally {
        setSavingAuth(false);
      }
    },
    [reportErr]
  );

  const saveBackupSession = useCallback(
    async (payload: { backupKcSessionCookie?: string; clearBackupAuth?: boolean }) => {
      setSavingAuth(true);
      setMessage(null);
      try {
        const updated = await apiFetch<AppSettings>('/api/auth/backup-session', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setSettings(updated);
        const ok = Boolean(updated.backupAuth?.authenticated);
        setMessage({
          type: payload.clearBackupAuth || ok ? 'ok' : 'err',
          text: payload.clearBackupAuth
            ? 'Backup failover account cleared.'
            : ok
              ? `Backup failover account verified (${updated.backupAuth?.user?.email ?? 'active'})`
              : updated.backupAuth?.error ?? 'Backup account not authenticated',
        });
        return updated;
      } catch (err) {
        reportErr('backup-auth', err);
        return null;
      } finally {
        setSavingAuth(false);
      }
    },
    [reportErr]
  );

  const saveDefaults = useCallback(
    async (payload: Partial<DefaultBookingPreferences>) => {
      setSavingDefaults(true);
      setMessage(null);
      try {
        const updated = await apiFetch<AppSettings>('/api/settings/defaults', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        setSettings(updated);
        setMessage({ type: 'ok', text: 'Default booking preferences saved.' });
        return updated;
      } catch (err) {
        reportErr('settings', err);
        return null;
      } finally {
        setSavingDefaults(false);
      }
    },
    [reportErr]
  );

  const startBrowserLogin = useCallback(async () => {
    setStartingBrowserLogin(true);
    setMessage(null);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>('/api/auth/browser-login', {
        method: 'POST',
        body: '{}',
      });
      setMessage({ type: 'ok', text: res.message });
      return true;
    } catch (err) {
      reportErr('auth', err);
      return false;
    } finally {
      setStartingBrowserLogin(false);
    }
  }, [reportErr]);

  const testTelegram = useCallback(async () => {
    setTestingTelegram(true);
    setMessage(null);
    try {
      await apiFetch<{ ok: boolean }>('/api/settings/telegram/test', { method: 'POST', body: '{}' });
      setMessage({ type: 'ok', text: 'Test alert sent to Telegram!' });
    } catch (err) {
      reportErr('telegram', err);
    } finally {
      setTestingTelegram(false);
    }
  }, [reportErr]);

  return {
    settings,
    setSettings,
    loading,
    savingAuth,
    startingBrowserLogin,
    savingDefaults,
    testingTelegram,
    message,
    refresh,
    saveSessionToken,
    saveBackupSession,
    startBrowserLogin,
    saveDefaults,
    testTelegram,
  };
}
