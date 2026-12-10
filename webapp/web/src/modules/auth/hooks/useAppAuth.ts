import { useCallback, useEffect, useState } from 'react';
import { ApiClientError, apiFetch } from '@/shared/api-client/client';

export function useAppAuth() {
  const [checking, setChecking] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [username, setUsername] = useState<string | undefined>();
  const [usingDefaults, setUsingDefaults] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const checkSession = useCallback(async () => {
    try {
      const res = await apiFetch<{
        authenticated: boolean;
        username?: string;
        usingDefaultCredentials?: boolean;
      }>('/api/app-auth/me');
      setAuthenticated(res.authenticated);
      setUsername(res.username);
      setUsingDefaults(Boolean(res.usingDefaultCredentials));
    } catch {
      setAuthenticated(false);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void checkSession();
  }, [checkSession]);

  const login = useCallback(async (user: string, pass: string) => {
    setSubmitting(true);
    setLoginError(null);
    try {
      const res = await apiFetch<{ ok: boolean; username: string }>('/api/app-auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: user, password: pass }),
      });
      setAuthenticated(true);
      setUsername(res.username);
      return true;
    } catch (err) {
      if (err instanceof ApiClientError) {
        setLoginError(`${err.message}: ${err.detail}`);
      } else {
        setLoginError(err instanceof Error ? err.message : 'Login failed');
      }
      return false;
    } finally {
      setSubmitting(false);
    }
  }, []);

  const logout = useCallback(async () => {
    await apiFetch('/api/app-auth/logout', { method: 'POST', body: '{}' }).catch(() => null);
    setAuthenticated(false);
    setUsername(undefined);
  }, []);

  return {
    checking,
    authenticated,
    username,
    usingDefaults,
    loginError,
    submitting,
    login,
    logout,
    setAuthenticated,
  };
}
