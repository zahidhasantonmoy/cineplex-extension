import { LoginPage, useAppAuth } from '@/modules/auth';
import { DashboardPage } from '@/modules/booking';

export function App() {
  const {
    checking,
    authenticated,
    username,
    usingDefaults,
    loginError,
    submitting,
    login,
    logout,
    setAuthenticated,
  } = useAppAuth();

  if (checking) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 font-mono text-xs text-zinc-400">
        Checking session...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginPage
        submitting={submitting}
        error={loginError}
        usingDefaults={usingDefaults}
        onLogin={login}
      />
    );
  }

  return (
    <DashboardPage
      username={username}
      onLogout={logout}
      onSessionExpired={() => setAuthenticated(false)}
    />
  );
}
