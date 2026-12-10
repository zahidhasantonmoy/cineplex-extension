import { useCallback, useEffect, useState } from 'react';
import { LoginPage, useAppAuth } from '@/modules/auth';
import { DashboardPage } from '@/modules/booking';
import { TaskDetailPage } from '@/modules/tasks';

type RouteState =
  | { view: 'dashboard' }
  | { view: 'settings' }
  | { view: 'task'; taskId: string };

function parseLocation(pathname: string): RouteState {
  const taskMatch = pathname.match(/^\/tasks\/([^/]+)\/?$/);
  if (taskMatch?.[1]) {
    return { view: 'task', taskId: decodeURIComponent(taskMatch[1]) };
  }
  if (pathname === '/settings' || pathname === '/settings/') {
    return { view: 'settings' };
  }
  return { view: 'dashboard' };
}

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

  const [route, setRoute] = useState<RouteState>(() => parseLocation(window.location.pathname));

  const navigate = useCallback((path: string) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
    setRoute(parseLocation(path));
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(parseLocation(window.location.pathname));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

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

  if (route.view === 'task') {
    return (
      <TaskDetailPage
        taskId={route.taskId}
        onBack={() => navigate('/')}
        onOpenSettings={() => navigate('/settings')}
        onSessionExpired={() => setAuthenticated(false)}
      />
    );
  }

  return (
    <DashboardPage
      initialTab={route.view === 'settings' ? 'settings' : 'dashboard'}
      username={username}
      onLogout={logout}
      onSessionExpired={() => setAuthenticated(false)}
      onNavigate={navigate}
    />
  );
}
