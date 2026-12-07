import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Armchair,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  CreditCard,
  ExternalLink,
  Eye,
  EyeOff,
  Film,
  Flame,
  KeyRound,
  Loader2,
  LogIn,
  LogOut,
  MapPin,
  QrCode,
  Radar,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Timer,
  Trash2,
  Volume2,
  Zap,
} from 'lucide-react';
import {
  fetchActiveMovies,
  fetchScheduleWindow,
  fetchShowAvailability,
  fetchShows,
  fetchVenues,
  formatDateLabel,
  formatShowTime12h,
  isShowBookable,
  matchesTimeWindow,
} from '../lib/api';
import { selectOptimalSeats } from '../lib/seatSelector';
import {
  MAX_SEATS_PER_BOOKING,
  type ActiveHold,
  type ActivityLogEntry,
  type AvailabilityResponse,
  type BookingPreferences,
  type Movie,
  type PaymentMethod,
  type SeatZone,
  type Showtime,
  type TimeWindow,
  type Venue,
} from '../lib/types';
import { formatBdt, isValidBdPhone } from '../lib/validators';
import { playAlertChime } from './audioAlert';
import {
  cancelScheduledDrop,
  checkAuthStatus,
  getScheduleStatus,
  getSniperStatus,
  isExtensionContext,
  loadSavedPreferences,
  loadSessionCredentials,
  openLoginTab,
  savePreferences,
  saveSessionCredentials,
  scheduleDrop,
  startSniper,
  stopSniper,
  triggerBooking,
  triggerLogout,
  triggerQuickLogin,
  triggerReleaseHold,
} from './chromeBridge';
import { MiniSeatMap } from './components/MiniSeatMap';

const AUTO_SYNC_INTERVAL_SEC = 10;

const DEFAULT_PREFS: BookingPreferences = {
  venueId: '',
  movieId: '',
  date: '',
  showId: '',
  timeWindow: 'any',
  category: 'any',
  seatCount: 2,
  zone: 'middle',
  manualSeatIds: [],
  phone: '',
  paymentMethod: 'sslcommerz-banglaqr',
  autoClickPay: false,
  sniperIntervalSec: 15,
  fallbackToAnyCategory: true,
  autoSyncEnabled: true,
  scheduledLaunchAt: '',
  burstMode: true,
};

function formatCountdown(targetMs: number, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function App() {
  const [venues, setVenues] = useState<Venue[]>([]);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<Showtime[]>([]);
  const [horizonDays, setHorizonDays] = useState<number>(2);
  const [availability, setAvailability] = useState<AvailabilityResponse | null>(null);

  const [prefs, setPrefs] = useState<BookingPreferences>(DEFAULT_PREFS);
  const prefsRef = useRef<BookingPreferences>(DEFAULT_PREFS);
  const hasHydratedPrefs = useRef(false);

  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingSeats, setLoadingSeats] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [autoSyncCountdown, setAutoSyncCountdown] = useState(AUTO_SYNC_INTERVAL_SEC);

  const [authState, setAuthState] = useState<'checking' | 'authenticated' | 'unauthenticated'>(
    'checking'
  );
  const [authEmail, setAuthEmail] = useState<string | undefined>(undefined);
  const [logoutBusy, setLogoutBusy] = useState(false);

  // Session-only Quick Login credentials
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showQuickLogin, setShowQuickLogin] = useState(false);
  const [quickLoginBusy, setQuickLoginBusy] = useState(false);
  const [turnstileStatus, setTurnstileStatus] = useState<'idle' | 'ready' | 'needs_manual'>('idle');
  const [turnstileNotice, setTurnstileNotice] = useState<string | null>(null);

  const [sniperActive, setSniperActive] = useState(false);
  const [scheduledTargetMs, setScheduledTargetMs] = useState<number | null>(null);
  const [bookingBusy, setBookingBusy] = useState(false);
  const [activeHold, setActiveHold] = useState<ActiveHold | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [showSeatMap, setShowSeatMap] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<ActivityLogEntry[]>([]);

  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);

  const addLog = useCallback((level: ActivityLogEntry['level'], message: string) => {
    setLogs((prev) => [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toLocaleTimeString('en-US', { hour12: false }),
        level,
        message,
      },
      ...prev.slice(0, 39),
    ]);
  }, []);

  // Tick 1s clock whenever hold or scheduled drop countdown is active
  useEffect(() => {
    if (!activeHold && !scheduledTargetMs) return;
    const id = setInterval(() => {
      const now = Date.now();
      setNowMs(now);
      if (scheduledTargetMs && now >= scheduledTargetMs) {
        setScheduledTargetMs(null);
        void getSniperStatus().then((s) => setSniperActive(Boolean(s.active)));
      }
    }, 1000);
    return () => clearInterval(id);
  }, [activeHold, scheduledTargetMs]);

  useEffect(() => {
    if (hasHydratedPrefs.current) {
      void savePreferences(prefs);
    }
  }, [prefs]);

  useEffect(() => {
    if (loginEmail || loginPassword) {
      void saveSessionCredentials({ email: loginEmail, password: loginPassword });
    }
  }, [loginEmail, loginPassword]);

  const refreshAuth = useCallback(async () => {
    const res = await checkAuthStatus();
    setAuthState(res.authenticated ? 'authenticated' : 'unauthenticated');
    setAuthEmail(res.email);
    if (res.authenticated) {
      setTurnstileStatus('idle');
      setTurnstileNotice(null);
      setShowQuickLogin(false);
    }
    return res.authenticated;
  }, []);

  const refreshAvailability = useCallback(
    async (showId: string, silent = false) => {
      if (!showId) {
        setAvailability(null);
        return;
      }
      if (!silent) setLoadingSeats(true);
      try {
        const data = await fetchShowAvailability(showId);
        setAvailability(data);
        if (!silent) {
          addLog(
            'info',
            `Live seat map loaded: ${data.availableSeats}/${data.totalSeats} seats open.`
          );
        }
      } catch (err) {
        if (!silent) {
          setAvailability(null);
          addLog('warn', err instanceof Error ? err.message : 'Failed to load seat map.');
        }
      } finally {
        if (!silent) setLoadingSeats(false);
      }
    },
    [addLog]
  );

  const runFullSync = useCallback(
    async (options: { initial?: boolean; silent?: boolean } = {}) => {
      const { initial = false, silent = false } = options;
      if (!silent) setLoadingCatalog(true);
      setCatalogError(null);
      try {
        const [vList, mList, sList, win] = await Promise.all([
          fetchVenues(),
          fetchActiveMovies(),
          fetchShows(),
          fetchScheduleWindow().catch(() => ({ visibilityHorizonDays: 2 })),
        ]);

        setVenues(vList);
        setMovies(mList);
        setShows(sList);
        setHorizonDays(win.visibilityHorizonDays ?? 2);

        if (initial && !hasHydratedPrefs.current) {
          const saved = await loadSavedPreferences();
          hasHydratedPrefs.current = true;
          setPrefs((current) => {
            const merged = { ...current, ...saved };
            const validVenue = vList.some((v) => v.id === merged.venueId)
              ? merged.venueId
              : (vList.find((v) => v.shortCode === 'BSC')?.id ?? vList[0]?.id ?? '');
            const validMovie = mList.some((m) => m.id === merged.movieId)
              ? merged.movieId
              : (mList[0]?.id ?? '');
            return { ...merged, venueId: validVenue, movieId: validMovie };
          });
        } else {
          setPrefs((current) => {
            const validVenue = vList.some((v) => v.id === current.venueId)
              ? current.venueId
              : (vList.find((v) => v.shortCode === 'BSC')?.id ?? vList[0]?.id ?? '');
            const validMovie = mList.some((m) => m.id === current.movieId)
              ? current.movieId
              : (mList[0]?.id ?? '');
            if (validVenue === current.venueId && validMovie === current.movieId) {
              return current;
            }
            return { ...current, venueId: validVenue, movieId: validMovie };
          });
        }

        await Promise.all([
          refreshAuth(),
          prefsRef.current.showId
            ? refreshAvailability(prefsRef.current.showId, silent)
            : Promise.resolve(),
        ]);

        setAutoSyncCountdown(AUTO_SYNC_INTERVAL_SEC);
        if (!silent) {
          addLog(
            'success',
            `Synced live catalog: ${vList.length} branches, ${mList.length} movies, ${sList.length} shows.`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to load live Star Cineplex catalog.';
        setCatalogError(msg);
        if (!silent) addLog('error', msg);
      } finally {
        if (!silent) setLoadingCatalog(false);
      }
    },
    [addLog, refreshAuth, refreshAvailability]
  );

  useEffect(() => {
    void loadSessionCredentials().then((c) => {
      setLoginEmail(c.email);
      setLoginPassword(c.password);
    });
    void runFullSync({ initial: true });
    void getSniperStatus().then((s) => setSniperActive(Boolean(s.active)));
    void getScheduleStatus().then((s) => setScheduledTargetMs(s.targetEpochMs ?? null));
  }, [runFullSync]);

  // 10-second Auto-Sync loop
  useEffect(() => {
    if (!prefs.autoSyncEnabled) return;
    const tick = setInterval(() => {
      setAutoSyncCountdown((prev) => {
        if (prev <= 1) {
          void runFullSync({ silent: true });
          return AUTO_SYNC_INTERVAL_SEC;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(tick);
  }, [prefs.autoSyncEnabled, runFullSync]);

  // Listen for Turnstile Ready / Alert & Login Completed events
  useEffect(() => {
    if (!isExtensionContext()) return;
    const listener = (message: { type?: string; message?: string }) => {
      if (message?.type === 'LOGIN_TURNSTILE_READY') {
        setTurnstileStatus('ready');
        setTurnstileNotice(null);
        addLog('success', 'Cloudflare Turnstile passed! Click Sign In on the page.');
      } else if (message?.type === 'LOGIN_ALERT_TURNSTILE') {
        const note =
          message.message ??
          'Cloudflare Turnstile needs manual verification — please solve it and click Sign In.';
        setTurnstileStatus('needs_manual');
        setTurnstileNotice(note);
        playAlertChime('attention');
        addLog('warn', note);
      } else if (message?.type === 'LOGIN_COMPLETED') {
        setTurnstileStatus('idle');
        setTurnstileNotice(null);
        setShowQuickLogin(false);
        playAlertChime('success');
        addLog('success', 'Login detected — auto-syncing session & live seats...');
        void runFullSync({ silent: false });
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [addLog, runFullSync]);

  const venuesByCity = useMemo(() => {
    const map = new Map<string, Venue[]>();
    for (const v of venues) {
      const city = v.cityName || 'Other';
      const arr = map.get(city) ?? [];
      arr.push(v);
      map.set(city, arr);
    }
    return Array.from(map.entries());
  }, [venues]);

  const { nowShowingMovies, upcomingMovies } = useMemo(() => {
    const nowShowing: Movie[] = [];
    const upcoming: Movie[] = [];
    for (const m of movies) {
      if (m.isUpcoming && !m.isNowShowing) {
        upcoming.push(m);
      } else {
        nowShowing.push(m);
      }
    }
    return { nowShowingMovies: nowShowing, upcomingMovies: upcoming };
  }, [movies]);

  const selectedMovie = useMemo(
    () => movies.find((m) => m.id === prefs.movieId) ?? null,
    [movies, prefs.movieId]
  );

  const showsForMovieAndBranch = useMemo(() => {
    return shows.filter(
      (s) =>
        (!prefs.movieId || s.movieId === prefs.movieId) &&
        (!prefs.venueId || s.venueId === prefs.venueId)
    );
  }, [shows, prefs.movieId, prefs.venueId]);

  const availableDates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of showsForMovieAndBranch) {
      counts.set(s.date, (counts.get(s.date) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, count]) => ({ date, count }));
  }, [showsForMovieAndBranch]);

  useEffect(() => {
    if (availableDates.length === 0) {
      if (prefs.date) setPrefs((p) => ({ ...p, date: '', showId: '', manualSeatIds: [] }));
      return;
    }
    if (!availableDates.some((d) => d.date === prefs.date)) {
      setPrefs((p) => ({ ...p, date: availableDates[0].date, showId: '', manualSeatIds: [] }));
    }
  }, [availableDates, prefs.date]);

  const showsForDate = useMemo(() => {
    return showsForMovieAndBranch
      .filter((s) => s.date === prefs.date && matchesTimeWindow(s.time, prefs.timeWindow))
      .sort((a, b) => a.time.localeCompare(b.time));
  }, [showsForMovieAndBranch, prefs.date, prefs.timeWindow]);

  useEffect(() => {
    if (showsForDate.length === 0) {
      if (prefs.showId) setPrefs((p) => ({ ...p, showId: '', manualSeatIds: [] }));
      return;
    }
    if (!showsForDate.some((s) => s.id === prefs.showId)) {
      const firstBookable = showsForDate.find((s) => isShowBookable(s)) ?? showsForDate[0];
      setPrefs((p) => ({
        ...p,
        showId: firstBookable.id,
        category: 'any',
        manualSeatIds: [],
      }));
    }
  }, [showsForDate, prefs.showId]);

  const selectedShow = useMemo(
    () => showsForDate.find((s) => s.id === prefs.showId) ?? null,
    [showsForDate, prefs.showId]
  );

  useEffect(() => {
    if (prefs.showId) {
      void refreshAvailability(prefs.showId);
    } else {
      setAvailability(null);
    }
  }, [prefs.showId, refreshAvailability]);

  const seatPreview = useMemo(() => {
    if (!availability || !selectedShow) return null;
    return selectOptimalSeats({
      seats: availability.seats,
      pricing: selectedShow.pricing,
      count: prefs.seatCount,
      category: prefs.category,
      zone: prefs.zone,
      manualSeatIds: prefs.manualSeatIds,
      fallbackToAnyCategory: prefs.fallbackToAnyCategory,
    });
  }, [
    availability,
    selectedShow,
    prefs.seatCount,
    prefs.category,
    prefs.zone,
    prefs.manualSeatIds,
    prefs.fallbackToAnyCategory,
  ]);

  const trimmedPhone = prefs.phone.trim();
  const phoneValid = trimmedPhone === '' || isValidBdPhone(trimmedPhone);
  const canBookNow = Boolean(
    selectedShow &&
      isShowBookable(selectedShow) &&
      seatPreview &&
      seatPreview.seatIds.length > 0 &&
      phoneValid &&
      !bookingBusy
  );

  const handleToggleManualSeat = (seatId: string) => {
    setPrefs((p) => {
      const exists = p.manualSeatIds.includes(seatId);
      const next = exists
        ? p.manualSeatIds.filter((id) => id !== seatId)
        : [...p.manualSeatIds, seatId].slice(0, MAX_SEATS_PER_BOOKING);
      return { ...p, manualSeatIds: next };
    });
  };

  const handleQuickLogin = async () => {
    setQuickLoginBusy(true);
    setTurnstileStatus('idle');
    setTurnstileNotice(null);
    addLog('info', 'Opening /login, filling email & password, monitoring Turnstile...');
    try {
      const res = await triggerQuickLogin({
        email: loginEmail.trim(),
        password: loginPassword,
      });
      if (!res.ok) {
        addLog('error', res.error ?? 'Quick login failed.');
      } else {
        addLog('info', 'Credentials filled — checking Turnstile (sound alert in 8s if manual needed).');
      }
    } catch (err) {
      addLog('error', err instanceof Error ? err.message : 'Quick login failed.');
    } finally {
      setQuickLoginBusy(false);
    }
  };

  const handleLogout = async () => {
    setLogoutBusy(true);
    addLog('info', 'Logging out of starcineplex.com...');
    try {
      const res = await triggerLogout();
      if (res.ok) {
        setAuthState('unauthenticated');
        setAuthEmail(undefined);
        setShowQuickLogin(true);
        addLog('success', 'Logged out cleanly (session cookies cleared).');
      } else {
        addLog('error', res.error ?? 'Logout failed.');
      }
    } catch (err) {
      addLog('error', err instanceof Error ? err.message : 'Logout failed.');
    } finally {
      setLogoutBusy(false);
    }
  };

  const handleInstantBook = async () => {
    if (!selectedShow || !seatPreview) return;
    setBookingBusy(true);
    addLog(
      'info',
      `Locking ${seatPreview.seatIds.join(', ')} (${formatBdt(seatPreview.totalPaisa)}) with 5x conflict retry...`
    );
    try {
      const res = await triggerBooking({
        showId: selectedShow.id,
        seatIds: seatPreview.seatIds,
        phone: trimmedPhone,
        paymentMethod: prefs.paymentMethod,
        autoClickPay: prefs.autoClickPay,
        retryOptions: {
          count: prefs.seatCount,
          category: prefs.category,
          zone: prefs.zone,
          fallbackToAnyCategory: prefs.fallbackToAnyCategory,
          pricing: selectedShow.pricing,
        },
      });
      if (res.ok && res.hold) {
        setActiveHold({ ...res.hold, totalPaisa: seatPreview.totalPaisa });
        playAlertChime('success');
        addLog('success', `Seats locked! Teleported to /checkout (${res.hold.seatIds.join(', ')}).`);
      } else {
        addLog('error', res.error ?? 'Booking failed.');
      }
    } catch (err) {
      addLog('error', err instanceof Error ? err.message : 'Booking failed.');
    } finally {
      setBookingBusy(false);
    }
  };

  const handleReleaseHold = async () => {
    if (!activeHold) return;
    addLog('info', `Releasing seats ${activeHold.seatIds.join(', ')}...`);
    const res = await triggerReleaseHold({
      showId: activeHold.showId,
      ticketId: activeHold.ticketId,
      seatIds: activeHold.seatIds,
    });
    if (res.ok) {
      addLog('success', 'Seats released back to public pool.');
      setActiveHold(null);
      if (prefs.showId) void refreshAvailability(prefs.showId);
    } else {
      addLog('error', res.error ?? 'Could not release seats.');
    }
  };

  const handleToggleSniper = async () => {
    if (sniperActive) {
      await stopSniper();
      setSniperActive(false);
      addLog('warn', 'Sniper polling stopped.');
      return;
    }
    if (!phoneValid) {
      addLog('error', 'Phone number is invalid. Enter 01[3-9]XXXXXXXX or leave blank.');
      return;
    }
    const res = await startSniper(prefs);
    if (res.ok) {
      setSniperActive(true);
      addLog(
        'success',
        prefs.burstMode
          ? 'Burst Sniper active — polling every 2s with 5x conflict retry!'
          : `Sniper active — polling every ${prefs.sniperIntervalSec}s.`
      );
    } else {
      addLog('error', res.error ?? 'Failed to start Sniper.');
    }
  };

  const handleArmSchedule = async () => {
    if (scheduledTargetMs) {
      await cancelScheduledDrop();
      setScheduledTargetMs(null);
      addLog('warn', 'Scheduled drop cancelled.');
      return;
    }
    if (!prefs.scheduledLaunchAt) {
      addLog('error', 'Pick a target date & time to arm Scheduled Drop.');
      return;
    }
    const targetMs = Date.parse(prefs.scheduledLaunchAt);
    if (Number.isNaN(targetMs) || targetMs <= Date.now() + 3000) {
      addLog('error', 'Scheduled launch time must be in the future.');
      return;
    }
    const res = await scheduleDrop(targetMs, prefs);
    if (res.ok && res.targetEpochMs) {
      setScheduledTargetMs(res.targetEpochMs);
      addLog(
        'success',
        `Drop scheduled for ${new Date(res.targetEpochMs).toLocaleString()} (pre-warms 30s early, 2s burst at launch).`
      );
    } else {
      addLog('error', res.error ?? 'Could not schedule drop.');
    }
  };

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col bg-zinc-950 text-zinc-100">
      {/* Top Cinema Header */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/95 px-4 py-3 backdrop-blur">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-rose-600 to-red-800 shadow-lg shadow-rose-950/60 ring-1 ring-amber-400/40">
              <Sparkles className="h-4.5 w-4.5 text-amber-300" />
            </div>
            <div>
              <h1 className="text-sm font-bold tracking-tight text-white">
                Star Cineplex <span className="text-amber-400">Auto-Booker</span>
              </h1>
              <p className="text-[11px] text-zinc-400">
                Live Ki Chole API · {horizonDays + 1}-day schedule
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPrefs((p) => ({ ...p, autoSyncEnabled: !p.autoSyncEnabled }))}
              aria-pressed={prefs.autoSyncEnabled}
              title="Toggle 10-second automatic live sync"
              className={`rounded-lg border px-2 py-1.5 font-mono text-[10px] font-semibold transition ${
                prefs.autoSyncEnabled
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-500 hover:text-zinc-300'
              }`}
            >
              {prefs.autoSyncEnabled ? `Auto ${autoSyncCountdown}s` : 'Auto OFF'}
            </button>
            <button
              type="button"
              onClick={() => void runFullSync({ silent: false })}
              disabled={loadingCatalog}
              title="Refresh live branches, movies, showtimes, seats & session"
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? 'animate-spin' : ''}`} />
              Sync
            </button>
          </div>
        </div>

        {/* Auth Bar — BOTH Go to Login Page AND Quick Login + Logout */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-3 py-1.5 text-[11px]">
          <div className="flex min-w-0 items-center gap-2">
            {authState === 'authenticated' ? (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]" />
                <span className="truncate font-medium text-emerald-300">
                  {authEmail ? authEmail : 'Session Active'}
                </span>
              </>
            ) : authState === 'checking' ? (
              <>
                <Loader2 className="h-3 w-3 shrink-0 animate-spin text-amber-400" />
                <span className="text-zinc-400">Checking session...</span>
              </>
            ) : (
              <>
                <span className="h-2 w-2 shrink-0 rounded-full bg-amber-400" />
                <span className="text-amber-300">
                  {isExtensionContext() ? 'Login Required' : 'Preview Mode'}
                </span>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={openLoginTab}
              className="inline-flex items-center gap-1 text-zinc-300 hover:text-white"
              title="Open starcineplex.com/login directly"
            >
              Go to Login <ExternalLink className="h-3 w-3" />
            </button>
            <span className="text-zinc-700">|</span>
            <button
              type="button"
              onClick={() => setShowQuickLogin((v) => !v)}
              className="inline-flex items-center gap-1 font-medium text-amber-400 hover:text-amber-300"
            >
              <KeyRound className="h-3 w-3" />
              {showQuickLogin ? 'Hide Form' : 'Quick Login'}
            </button>
            {authState === 'authenticated' && (
              <button
                type="button"
                disabled={logoutBusy}
                onClick={() => void handleLogout()}
                className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-950/60 px-2 py-0.5 font-medium text-rose-300 hover:bg-rose-900/70 disabled:opacity-50"
              >
                <LogOut className="h-3 w-3" />
                Logout
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Session-Only Quick Login Drawer */}
        {showQuickLogin && (
          <div className="mt-2.5 space-y-2 rounded-xl border border-amber-400/30 bg-zinc-900/95 p-3">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-amber-300">Quick Login (Session-Only)</span>
              <span className="text-[10px] text-zinc-400">Wiped when Chrome closes</span>
            </div>
            <div className="space-y-1.5">
              <input
                id="quick-login-email"
                type="email"
                placeholder="Star Cineplex Email"
                value={loginEmail}
                onChange={(e) => setLoginEmail(e.target.value)}
                className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
              />
              <div className="relative">
                <input
                  id="quick-login-password"
                  type={showPassword ? 'text' : 'password'}
                  placeholder="Password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 py-1.5 pr-8 pl-2.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200"
                >
                  {showPassword ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={quickLoginBusy || !loginEmail.trim() || !loginPassword}
                onClick={() => void handleQuickLogin()}
                className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-amber-400 px-3 py-1.5 text-xs font-bold text-zinc-950 hover:bg-amber-300 disabled:opacity-40"
              >
                {quickLoginBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <LogIn className="h-3.5 w-3.5" />
                )}
                Fill & Open Login
              </button>
              <button
                type="button"
                onClick={() => playAlertChime('attention')}
                title="Test alert sound"
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-[11px] text-zinc-300 hover:text-white"
              >
                <Volume2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {turnstileStatus === 'ready' && (
              <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px] text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span>Turnstile passed! Click Sign In on the page.</span>
              </div>
            )}
            {turnstileNotice && (
              <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2 text-[11px] text-amber-200">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                <span>{turnstileNotice}</span>
              </div>
            )}
          </div>
        )}
      </header>

      {/* Main Scrollable Content */}
      <main className="flex-1 space-y-4 p-4 pb-28">
        {catalogError && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>{catalogError}</div>
          </div>
        )}

        {/* Active Seat Hold Countdown Banner */}
        {activeHold && (
          <section className="rounded-xl border border-emerald-500/40 bg-emerald-950/30 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <div>
                  <p className="text-xs font-semibold text-emerald-200">
                    Seats Locked: {activeHold.seatIds.join(', ')}
                  </p>
                  <p className="font-mono text-[11px] text-emerald-400">
                    Hold expires in {formatCountdown(Date.parse(activeHold.expiresAt), nowMs)}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => void handleReleaseHold()}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-950/60 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-900/70"
              >
                <Trash2 className="h-3 w-3" /> Release
              </button>
            </div>
          </section>
        )}

        {/* Section 1: Real-Time Server Dropdowns */}
        <section className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
              <Film className="h-3.5 w-3.5 text-amber-400" /> 1. Live Show Selection
            </h2>
            <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
              {shows.length} live shows
            </span>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="branch-select"
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
            >
              <MapPin className="h-3.5 w-3.5 text-rose-400" /> Branch
            </label>
            <select
              id="branch-select"
              value={prefs.venueId}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, venueId: e.target.value, showId: '', manualSeatIds: [] }))
              }
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20"
            >
              {venues.length === 0 && <option value="">Loading branches...</option>}
              {venuesByCity.map(([city, list]) => (
                <optgroup key={city} label={city}>
                  {list.map((v) => (
                    <option key={v.id} value={v.id}>
                      [{v.shortCode}] {v.name.en}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="movie-select"
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
            >
              <Film className="h-3.5 w-3.5 text-amber-400" /> Movie (Now Showing & Upcoming)
            </label>
            <select
              id="movie-select"
              value={prefs.movieId}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, movieId: e.target.value, showId: '', manualSeatIds: [] }))
              }
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20"
            >
              {movies.length === 0 && <option value="">Loading movies...</option>}
              {nowShowingMovies.length > 0 && (
                <optgroup label="Now Showing">
                  {nowShowingMovies.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title.en}
                      {m.formats?.length ? ` (${m.formats.join('/')})` : ''}
                    </option>
                  ))}
                </optgroup>
              )}
              {upcomingMovies.length > 0 && (
                <optgroup label="Upcoming (Pre-Arm Drops)">
                  {upcomingMovies.map((m) => (
                    <option key={m.id} value={m.id}>
                      [Upcoming] {m.title.en}
                      {m.formats?.length ? ` (${m.formats.join('/')})` : ''}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>

            {selectedMovie && (
              <div className="mt-2 flex items-center gap-2.5 rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-2">
                {selectedMovie.posterUrl && (
                  <img
                    src={selectedMovie.posterUrl}
                    alt={selectedMovie.title.en}
                    className="h-12 w-9 shrink-0 rounded-md object-cover ring-1 ring-zinc-700"
                  />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-white">
                    {selectedMovie.title.en}
                  </p>
                  <p className="mt-0.5 text-[11px] text-zinc-400">
                    {[
                      selectedMovie.isUpcoming && !selectedMovie.isNowShowing ? 'Upcoming' : null,
                      selectedMovie.duration ? `${selectedMovie.duration}m` : null,
                      selectedMovie.language?.toUpperCase(),
                      selectedMovie.certificate,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                </div>
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
              <Calendar className="h-3.5 w-3.5 text-amber-400" /> Date
            </span>
            {availableDates.length === 0 ? (
              <p className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-400">
                No showtimes published yet — arm <strong>Schedule Drop</strong> or{' '}
                <strong>Burst Sniper</strong> below to catch them the instant they drop!
              </p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {availableDates.map(({ date, count }) => {
                  const active = prefs.date === date;
                  return (
                    <button
                      key={date}
                      type="button"
                      onClick={() =>
                        setPrefs((p) => ({ ...p, date, showId: '', manualSeatIds: [] }))
                      }
                      aria-pressed={active}
                      className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                        active
                          ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                      }`}
                    >
                      {formatDateLabel(date)} <span className="opacity-65">({count})</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Time Window + Showtime */}
          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-1 space-y-1">
              <label htmlFor="time-window-select" className="text-xs font-medium text-zinc-300">
                Time Slot
              </label>
              <select
                id="time-window-select"
                value={prefs.timeWindow}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    timeWindow: e.target.value as TimeWindow,
                    showId: '',
                    manualSeatIds: [],
                  }))
                }
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-2 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="any">Any</option>
                <option value="morning">Morning</option>
                <option value="afternoon">Afternoon</option>
                <option value="evening">Evening</option>
              </select>
            </div>

            <div className="col-span-2 space-y-1">
              <label
                htmlFor="showtime-select"
                className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
              >
                <Clock className="h-3.5 w-3.5 text-amber-400" /> Showtime
              </label>
              <select
                id="showtime-select"
                value={prefs.showId}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    showId: e.target.value,
                    category: 'any',
                    manualSeatIds: [],
                  }))
                }
                disabled={showsForDate.length === 0}
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-2.5 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400 disabled:opacity-50"
              >
                {showsForDate.length === 0 && <option value="">Waiting for drop...</option>}
                {showsForDate.map((s) => {
                  const open = isShowBookable(s);
                  const minPrice = s.priceRange?.minPaisa ?? s.pricing[0]?.price ?? 0;
                  return (
                    <option key={s.id} value={s.id}>
                      {formatShowTime12h(s.time)} · {s.format} · {s.availableSeats}/{s.totalSeats}{' '}
                      · {formatBdt(minPrice)} {open ? '' : '[Closed]'}
                    </option>
                  );
                })}
              </select>
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="category-select"
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
            >
              <Armchair className="h-3.5 w-3.5 text-amber-400" /> Seat Type / Category
            </label>
            <select
              id="category-select"
              value={prefs.category}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, category: e.target.value, manualSeatIds: [] }))
              }
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20"
            >
              <option value="any">Any Available Category</option>
              {(selectedShow?.pricing ?? []).map((p) => (
                <option key={p.category} value={p.category}>
                  {p.category.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())} —{' '}
                  {formatBdt(p.price)}
                </option>
              ))}
            </select>
          </div>
        </section>

        {/* Section 2: Seat Strategy & Upgraded Mini Seat Map */}
        <section className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
              <Armchair className="h-3.5 w-3.5 text-amber-400" /> 2. Seat Strategy
            </h2>
            {loadingSeats && <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="seat-count" className="text-xs font-medium text-zinc-300">
                Seats (1–10)
              </label>
              <select
                id="seat-count"
                value={prefs.seatCount}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    seatCount: Number.parseInt(e.target.value, 10),
                    manualSeatIds: [],
                  }))
                }
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                {Array.from({ length: MAX_SEATS_PER_BOOKING }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n} {n === 1 ? 'Seat' : 'Seats'}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label htmlFor="zone-select" className="text-xs font-medium text-zinc-300">
                Row Zone
              </label>
              <select
                id="zone-select"
                value={prefs.zone}
                onChange={(e) => setPrefs((p) => ({ ...p, zone: e.target.value as SeatZone }))}
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="middle">Middle (Best View)</option>
                <option value="back">Back Rows</option>
                <option value="front">Front Rows</option>
                <option value="any">Any Row</option>
              </select>
            </div>
          </div>

          <label className="flex items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-300">
            <span>Auto-fallback to any open seat if preferred type is full</span>
            <input
              id="fallback-any-cat"
              type="checkbox"
              checked={prefs.fallbackToAnyCategory}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, fallbackToAnyCategory: e.target.checked }))
              }
              className="h-3.5 w-3.5 accent-amber-400"
            />
          </label>

          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-2.5 text-xs">
            {seatPreview ? (
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p
                    className={`font-semibold ${
                      seatPreview.strategy === 'category-fallback'
                        ? 'text-amber-300'
                        : 'text-emerald-300'
                    }`}
                  >
                    Target: {seatPreview.seatIds.join(', ')}
                  </p>
                  <p className="truncate text-[11px] text-zinc-400">{seatPreview.reason}</p>
                </div>
                <span className="shrink-0 rounded-lg bg-amber-400/15 px-2.5 py-1 font-mono text-xs font-bold text-amber-300">
                  {formatBdt(seatPreview.totalPaisa)}
                </span>
              </div>
            ) : (
              <p className="text-[11px] text-zinc-400">
                {selectedShow
                  ? 'No matching seats currently open — use Burst Sniper to auto-lock when freed.'
                  : 'Choose a showtime above (or arm Schedule Drop for upcoming movies).'}
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={() => setShowSeatMap((v) => !v)}
            className="flex w-full items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs font-medium text-zinc-300 hover:border-zinc-700 hover:text-white"
          >
            <span>
              Live Mini Seat Map{' '}
              {prefs.manualSeatIds.length > 0 && (
                <span className="ml-1 text-amber-400">
                  ({prefs.manualSeatIds.length} manual override)
                </span>
              )}
            </span>
            {showSeatMap ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>

          {showSeatMap && (
            <MiniSeatMap
              seats={availability?.seats ?? []}
              pricing={selectedShow?.pricing ?? []}
              selectedCategory={prefs.category}
              manualSeatIds={prefs.manualSeatIds}
              autoPreviewSeatIds={seatPreview?.seatIds ?? []}
              onToggleSeat={handleToggleManualSeat}
              onClearManual={() => setPrefs((p) => ({ ...p, manualSeatIds: [] }))}
            />
          )}
        </section>

        {/* Section 3: Scheduled Drop & High-Traffic Burst Mode */}
        <section className="space-y-3 rounded-2xl border border-amber-500/30 bg-zinc-900/60 p-3.5">
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-amber-300 uppercase">
              <Timer className="h-3.5 w-3.5 text-amber-400" /> 3. Schedule Drop (High-Traffic)
            </h2>
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
              <Flame className="h-3 w-3" /> 5x 409 Retry
            </span>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="schedule-launch-input"
              type="datetime-local"
              step="1"
              value={prefs.scheduledLaunchAt}
              onChange={(e) => setPrefs((p) => ({ ...p, scheduledLaunchAt: e.target.value }))}
              disabled={Boolean(scheduledTargetMs)}
              className="min-w-0 flex-1 rounded-xl border border-zinc-700/80 bg-zinc-950 px-2.5 py-2 font-mono text-[11px] text-zinc-100 outline-none focus:border-amber-400 disabled:opacity-60"
            />
            <button
              type="button"
              onClick={() => void handleArmSchedule()}
              className={`shrink-0 rounded-xl px-3 py-2 text-xs font-bold transition ${
                scheduledTargetMs
                  ? 'border border-rose-500/50 bg-rose-600/20 text-rose-200 hover:bg-rose-600/30'
                  : 'bg-amber-400 text-zinc-950 hover:bg-amber-300'
              }`}
            >
              {scheduledTargetMs ? 'Cancel' : 'Arm Drop'}
            </button>
          </div>

          {scheduledTargetMs && (
            <div className="flex items-center justify-between rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs">
              <span className="font-medium text-amber-200">Drop armed (pre-warms 30s early)</span>
              <span className="font-mono font-bold text-amber-300">
                {formatCountdown(scheduledTargetMs, nowMs)}
              </span>
            </div>
          )}

          <label className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2 text-[11px] text-zinc-300">
            <div>
              <p className="font-medium text-zinc-200">High-Traffic Burst Mode (2s Poll)</p>
              <p className="text-[10px] text-zinc-400">
                Rapid 2s API polling + instant 409 seat-steal fallback for blockbuster drops
              </p>
            </div>
            <input
              id="burst-mode-toggle"
              type="checkbox"
              checked={prefs.burstMode}
              onChange={(e) => setPrefs((p) => ({ ...p, burstMode: e.target.checked }))}
              className="h-4 w-4 accent-amber-400"
            />
          </label>
        </section>

        {/* Section 4: Checkout Preferences (No Max Budget) */}
        <section className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" /> 4. Checkout Preferences
          </h2>

          <div className="grid grid-cols-2 gap-2">
            {(
              [
                {
                  id: 'sslcommerz-banglaqr',
                  label: 'Bangla QR',
                  sub: 'bKash / Nagad / Bank',
                  icon: QrCode,
                },
                {
                  id: 'sslcommerz',
                  label: 'Cards & more',
                  sub: 'Visa / MC / AMEX',
                  icon: CreditCard,
                },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              const active = prefs.paymentMethod === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() =>
                    setPrefs((p) => ({ ...p, paymentMethod: opt.id as PaymentMethod }))
                  }
                  aria-pressed={active}
                  className={`flex flex-col items-start rounded-xl border p-2.5 text-left transition ${
                    active
                      ? 'border-amber-400 bg-amber-400/10 text-white'
                      : 'border-zinc-800 bg-zinc-950/70 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <Icon className={`mb-1 h-4 w-4 ${active ? 'text-amber-400' : 'text-zinc-500'}`} />
                  <span className="text-xs font-semibold">{opt.label}</span>
                  <span className="text-[10px] opacity-75">{opt.sub}</span>
                </button>
              );
            })}
          </div>

          <div className="space-y-1">
            <label htmlFor="checkout-phone" className="text-xs font-medium text-zinc-300">
              SMS Phone <span className="text-[10px] text-zinc-500">(Optional)</span>
            </label>
            <input
              id="checkout-phone"
              type="tel"
              placeholder="017XXXXXXXX (leave blank to use account default)"
              value={prefs.phone}
              onChange={(e) => setPrefs((p) => ({ ...p, phone: e.target.value }))}
              className={`w-full rounded-xl border bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none transition ${
                trimmedPhone && !phoneValid
                  ? 'border-rose-500 focus:ring-2 focus:ring-rose-500/20'
                  : 'border-zinc-700/80 focus:border-amber-400'
              }`}
            />
          </div>

          <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2">
            <div>
              <p className="text-xs font-medium text-zinc-200">Auto-click Pay on /checkout</p>
              <p className="text-[10px] text-zinc-400">
                Jumps straight to Bangla QR / SSLCommerz after locking seats
              </p>
            </div>
            <input
              id="auto-click-pay"
              type="checkbox"
              aria-label="Auto-click Pay on checkout"
              checked={prefs.autoClickPay}
              onChange={(e) => setPrefs((p) => ({ ...p, autoClickPay: e.target.checked }))}
              className="h-4 w-4 accent-amber-400"
            />
          </div>
        </section>

        {/* Collapsible Activity Log */}
        <section className="rounded-2xl border border-zinc-800/90 bg-zinc-900/40">
          <button
            type="button"
            onClick={() => setShowLogs((v) => !v)}
            className="flex w-full items-center justify-between px-3.5 py-2.5 text-xs font-medium text-zinc-300"
          >
            <span className="flex items-center gap-1.5">
              <Terminal className="h-3.5 w-3.5 text-zinc-400" /> Activity Log ({logs.length})
            </span>
            {showLogs ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
          </button>
          {showLogs && (
            <div className="max-h-40 space-y-1 overflow-y-auto border-t border-zinc-800/80 px-3 py-2 font-mono text-[10px]">
              {logs.length === 0 ? (
                <p className="text-zinc-500">No events yet.</p>
              ) : (
                logs.map((entry) => (
                  <div key={entry.id} className="flex gap-2">
                    <span className="shrink-0 text-zinc-500">{entry.timestamp}</span>
                    <span
                      className={
                        entry.level === 'error'
                          ? 'text-rose-400'
                          : entry.level === 'success'
                            ? 'text-emerald-400'
                            : entry.level === 'warn'
                              ? 'text-amber-300'
                              : 'text-zinc-300'
                      }
                    >
                      {entry.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
        </section>
      </main>

      {/* Sticky Bottom Action Footer */}
      <footer className="fixed right-0 bottom-0 left-0 z-20 mx-auto max-w-md border-t border-zinc-800 bg-zinc-950/95 p-3 backdrop-blur">
        <div className="grid grid-cols-5 gap-2">
          <button
            type="button"
            disabled={!canBookNow}
            onClick={() => void handleInstantBook()}
            className="col-span-3 inline-flex items-center justify-center gap-1.5 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 px-3 py-2.5 text-xs font-bold text-zinc-950 shadow-lg shadow-amber-500/20 transition hover:from-amber-300 hover:to-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {bookingBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Zap className="h-4 w-4" />
            )}
            Lock & Checkout
          </button>

          <button
            type="button"
            onClick={() => void handleToggleSniper()}
            className={`col-span-2 inline-flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold transition ${
              sniperActive
                ? 'border-rose-500 bg-rose-600/20 text-rose-300 hover:bg-rose-600/30'
                : 'border-zinc-700 bg-zinc-900 text-zinc-200 hover:border-amber-400/60 hover:text-amber-300'
            }`}
          >
            <Radar className={`h-4 w-4 ${sniperActive ? 'animate-pulse text-rose-400' : ''}`} />
            {sniperActive ? 'Stop' : prefs.burstMode ? 'Burst' : 'Sniper'}
          </button>
        </div>
      </footer>
    </div>
  );
}
