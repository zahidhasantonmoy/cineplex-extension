import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Armchair,
  Calendar,
  Check,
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
  Save,
  ShieldCheck,
  Sparkles,
  Terminal,
  Timer,
  Trash2,
  Volume2,
  VolumeX,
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
  getServerClockOffsetMs,
  getServerNowMs,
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
  type PaymentHandoffState,
  type PaymentMethod,
  type SeatZone,
  type ShowFormat,
  type Showtime,
  type SniperTelemetry,
  type TimeWindow,
  type Venue,
} from '../lib/types';
import { formatBdt, isValidBdPhone } from '../lib/validators';
import { playAlertChime, startAlarmLoop, stopAlarmLoop } from './audioAlert';
import {
  cancelScheduledDrop,
  checkAuthStatus,
  clearPaymentHandoff,
  clearSavedCredentials,
  focusTab,
  getPaymentHandoff,
  getScheduleStatus,
  getSniperStatus,
  isExtensionContext,
  loadCredentials,
  loadSavedPreferences,
  openLoginTab,
  saveCredentials,
  savePreferences,
  scheduleDrop,
  startSniper,
  stopSniper,
  triggerBooking,
  triggerLogout,
  triggerQuickLogin,
  triggerReleaseHold,
  triggerSwitchQrToCard,
} from './chromeBridge';
import { MiniSeatMap } from './components/MiniSeatMap';
import { PaymentHandoffCard } from './components/PaymentHandoffCard';

const AUTO_SYNC_INTERVAL_SEC = 10;

const DEFAULT_PREFS: BookingPreferences = {
  venueId: '',
  backupVenueIds: [],
  movieId: '',
  date: '',
  showId: '',
  preferredFormat: 'any',
  timeWindow: 'any',
  category: 'any',
  seatCount: 2,
  zone: 'middle',
  manualSeatIds: [],
  phone: '',
  paymentMethod: 'sslcommerz-banglaqr',
  autoClickPay: false,
  sniperIntervalSec: 10,
  fallbackToAnyCategory: true,
  cascadeFallback: true,
  autoSyncEnabled: true,
  scheduledLaunchAt: '',
  prewarmSeconds: 30,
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

function toDatetimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function App() {
  const [venues, setVenues] = useState<Venue[]>([]);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<Showtime[]>([]);
  const [horizonDays, setHorizonDays] = useState<number>(2);
  const [availability, setAvailability] = useState<AvailabilityResponse | null>(null);

  const [prefs, setPrefs] = useState<BookingPreferences>(DEFAULT_PREFS);
  const prefsRef = useRef<BookingPreferences>(DEFAULT_PREFS);
  const venuesRef = useRef<Venue[]>([]);
  const hasHydratedPrefs = useRef(false);
  const paymentSectionRef = useRef<HTMLDivElement | null>(null);

  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingSeats, setLoadingSeats] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [autoSyncCountdown, setAutoSyncCountdown] = useState(AUTO_SYNC_INTERVAL_SEC);

  const [authState, setAuthState] = useState<'checking' | 'authenticated' | 'unauthenticated'>(
    'checking'
  );
  const [authEmail, setAuthEmail] = useState<string | undefined>(undefined);
  const [logoutBusy, setLogoutBusy] = useState(false);

  // Quick Login credentials
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [rememberCreds, setRememberCreds] = useState(false);
  const [credsSavedFlash, setCredsSavedFlash] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showQuickLogin, setShowQuickLogin] = useState(false);
  const [quickLoginBusy, setQuickLoginBusy] = useState(false);
  const [turnstileStatus, setTurnstileStatus] = useState<'idle' | 'ready' | 'needs_manual'>('idle');
  const [turnstileNotice, setTurnstileNotice] = useState<string | null>(null);

  const [sniperActive, setSniperActive] = useState(false);
  const [sniperTelemetry, setSniperTelemetry] = useState<SniperTelemetry>({
    active: false,
    pollCount: 0,
  });
  const [dropModeTab, setDropModeTab] = useState<'now' | 'schedule'>('now');
  const [scheduledTargetMs, setScheduledTargetMs] = useState<number | null>(null);
  const [paymentHandoff, setPaymentHandoff] = useState<PaymentHandoffState | null>(null);
  const [switchingToCard, setSwitchingToCard] = useState(false);
  const [bookingBusy, setBookingBusy] = useState(false);
  const [activeHold, setActiveHold] = useState<ActiveHold | null>(null);
  const [alarmBanner, setAlarmBanner] = useState<string | null>(null);
  const [loudAlarmEnabled, setLoudAlarmEnabled] = useState(true);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [serverClockSynced, setServerClockSynced] = useState(false);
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

  useEffect(() => {
    const id = setInterval(() => {
      const now = getServerNowMs();
      setNowMs(now);
      if (scheduledTargetMs && now >= scheduledTargetMs) {
        setScheduledTargetMs(null);
        void getSniperStatus().then((s) => {
          setSniperActive(Boolean(s.active));
          if (s.telemetry) setSniperTelemetry(s.telemetry);
        });
      }
    }, 1000);
    return () => clearInterval(id);
  }, [scheduledTargetMs]);

  useEffect(() => {
    if (hasHydratedPrefs.current) {
      void savePreferences(prefs);
    }
  }, [prefs]);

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
        const needStatic = venuesRef.current.length === 0 || !silent;

        // Fire auth, catalog, shows, and seat availability 100% in parallel!
        const [vList, mList, sList, win] = await Promise.all([
          needStatic ? fetchVenues() : Promise.resolve(venuesRef.current),
          fetchActiveMovies(),
          fetchShows(),
          needStatic
            ? fetchScheduleWindow().catch(() => ({ visibilityHorizonDays: 2 }))
            : Promise.resolve(null),
          refreshAuth(),
          prefsRef.current.showId
            ? refreshAvailability(prefsRef.current.showId, silent)
            : Promise.resolve(),
        ]);

        venuesRef.current = vList;
        setVenues(vList);
        setMovies(mList);
        setShows(sList);
        if (win) setHorizonDays(win.visibilityHorizonDays ?? 2);
        const clk = getServerClockOffsetMs();
        setServerOffsetMs(clk.offsetMs);
        setServerClockSynced(clk.synced);

        if (initial && !hasHydratedPrefs.current) {
          const saved = await loadSavedPreferences();
          hasHydratedPrefs.current = true;
          setPrefs((current) => {
            const merged = { ...current, ...saved };
            const validVenue = vList.some((v) => v.id === merged.venueId)
              ? merged.venueId
              : (vList.find((v) => v.shortCode === 'BSC')?.id ?? vList[0]?.id ?? '');
            const hasShowAtVenue = (mId: string) =>
              sList.some((s) => s.movieId === mId && s.venueId === validVenue);
            const firstPlayingMovie =
              mList.find((m) => hasShowAtVenue(m.id))?.id ?? mList[0]?.id ?? '';
            const validMovie = mList.some((m) => m.id === merged.movieId)
              ? merged.movieId
              : firstPlayingMovie;
            return {
              ...merged,
              venueId: validVenue,
              movieId: validMovie,
              backupVenueIds: Array.isArray(merged.backupVenueIds) ? merged.backupVenueIds : [],
              preferredFormat: merged.preferredFormat ?? 'any',
            };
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
    void loadCredentials().then((c) => {
      setLoginEmail(c.email);
      setLoginPassword(c.password);
      setRememberCreds(c.rememberLocally);
    });
    void runFullSync({ initial: true });
    void getSniperStatus().then((s) => {
      setSniperActive(Boolean(s.active));
      if (s.telemetry) setSniperTelemetry(s.telemetry);
    });
    void getScheduleStatus().then((s) => {
      setScheduledTargetMs(s.targetEpochMs ?? null);
      if (s.targetEpochMs) setDropModeTab('schedule');
    });
    void getPaymentHandoff().then((p) => setPaymentHandoff(p.handoff ?? null));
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

  const triggerLoudAlarm = useCallback(
    (kind: 'attention' | 'success', reason: string) => {
      setAlarmBanner(reason);
      if (loudAlarmEnabled) {
        startAlarmLoop(kind, 3000);
      } else {
        playAlertChime(kind, false);
      }
    },
    [loudAlarmEnabled]
  );

  const dismissAlarm = useCallback(() => {
    stopAlarmLoop();
    setAlarmBanner(null);
  }, []);

  useEffect(() => {
    return () => stopAlarmLoop();
  }, []);

  // Listen for live background/content events
  useEffect(() => {
    if (!isExtensionContext()) return;
    const listener = (message: { type?: string; message?: string; payload?: unknown }) => {
      if (message?.type === 'LOGIN_TURNSTILE_READY') {
        setTurnstileStatus('ready');
        setTurnstileNotice(null);
        dismissAlarm();
        addLog('success', 'Turnstile passed! Auto-clicking Sign In...');
      } else if (message?.type === 'LOGIN_ALERT_TURNSTILE') {
        const note =
          message.message ??
          'Cloudflare Turnstile needs manual verification — solve it and Sign In will auto-submit.';
        setTurnstileStatus('needs_manual');
        setTurnstileNotice(note);
        triggerLoudAlarm('attention', 'Turnstile verification needed on /login!');
        addLog('warn', note);
      } else if (message?.type === 'LOGIN_COMPLETED') {
        setTurnstileStatus('idle');
        setTurnstileNotice(null);
        setShowQuickLogin(false);
        dismissAlarm();
        playAlertChime('success');
        addLog('success', 'Login detected — auto-syncing session & live seats...');
        void runFullSync({ silent: false });
      } else if (message?.type === 'SNIPER_TELEMETRY' && message.payload) {
        const t = message.payload as SniperTelemetry;
        setSniperTelemetry(t);
        setSniperActive(t.active);
      } else if (message?.type === 'PAYMENT_HANDOFF_READY' && message.payload) {
        const handoff = message.payload as PaymentHandoffState;
        setPaymentHandoff(handoff);
        triggerLoudAlarm(
          'success',
          handoff.channel === 'banglaqr'
            ? 'Bangla QR Ready — Scan & Pay Now!'
            : 'SSLCommerz Link Ready — Complete Payment!'
        );
        addLog(
          'success',
          handoff.channel === 'banglaqr'
            ? 'Bangla QR ready at bottom of panel — scan to pay!'
            : 'SSLCommerz payment link ready at bottom of panel!'
        );
        setTimeout(() => {
          paymentSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
        }, 120);
      } else if (message?.type === 'PAYMENT_STATUS_UPDATE' && message.payload) {
        const update = message.payload as { status: string };
        setPaymentHandoff((prev) => (prev ? { ...prev, status: update.status } : prev));
        if (update.status === 'Settled') {
          dismissAlarm();
          playAlertChime('success');
          addLog('success', 'Payment settled! Tickets confirmed.');
        }
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [addLog, dismissAlarm, runFullSync, triggerLoudAlarm]);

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

  const { playingHereMovies, playingElsewhereMovies, upcomingMovies, showCountHere } = useMemo(() => {
    const countHere = new Map<string, number>();
    const countAny = new Map<string, number>();
    for (const s of shows) {
      countAny.set(s.movieId, (countAny.get(s.movieId) ?? 0) + 1);
      if (!prefs.venueId || s.venueId === prefs.venueId) {
        countHere.set(s.movieId, (countHere.get(s.movieId) ?? 0) + 1);
      }
    }

    const here: Movie[] = [];
    const elsewhere: Movie[] = [];
    const upcoming: Movie[] = [];
    for (const m of movies) {
      if ((countHere.get(m.id) ?? 0) > 0) {
        here.push(m);
      } else if ((countAny.get(m.id) ?? 0) > 0) {
        elsewhere.push(m);
      } else {
        upcoming.push(m);
      }
    }
    return {
      playingHereMovies: here,
      playingElsewhereMovies: elsewhere,
      upcomingMovies: upcoming,
      showCountHere: countHere,
    };
  }, [movies, shows, prefs.venueId]);

  const currentVenue = useMemo(
    () => venues.find((v) => v.id === prefs.venueId) ?? null,
    [venues, prefs.venueId]
  );

  const otherBranchesForMovie = useMemo(() => {
    if (!prefs.movieId) return [] as Array<{ venue: Venue; count: number }>;
    const counts = new Map<string, number>();
    for (const s of shows) {
      if (s.movieId === prefs.movieId && s.venueId !== prefs.venueId) {
        counts.set(s.venueId, (counts.get(s.venueId) ?? 0) + 1);
      }
    }
    return venues
      .filter((v) => (counts.get(v.id) ?? 0) > 0)
      .map((venue) => ({ venue, count: counts.get(venue.id) ?? 0 }));
  }, [shows, venues, prefs.movieId, prefs.venueId]);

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
      .filter(
        (s) =>
          s.date === prefs.date &&
          matchesTimeWindow(s.time, prefs.timeWindow) &&
          (prefs.preferredFormat === 'any' ||
            s.format.toUpperCase() === prefs.preferredFormat.toUpperCase())
      )
      .sort((a, b) => a.time.localeCompare(b.time));
  }, [showsForMovieAndBranch, prefs.date, prefs.timeWindow, prefs.preferredFormat]);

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
  const hasBookableShowNow = Boolean(
    selectedShow && isShowBookable(selectedShow) && seatPreview && seatPreview.seatIds.length > 0
  );

  const handleToggleBackupBranch = (venueId: string) => {
    setPrefs((p) => {
      const exists = p.backupVenueIds.includes(venueId);
      return {
        ...p,
        backupVenueIds: exists
          ? p.backupVenueIds.filter((id) => id !== venueId)
          : [...p.backupVenueIds, venueId],
      };
    });
  };

  const handleToggleManualSeat = (seatId: string) => {
    setPrefs((p) => {
      const exists = p.manualSeatIds.includes(seatId);
      const next = exists
        ? p.manualSeatIds.filter((id) => id !== seatId)
        : [...p.manualSeatIds, seatId].slice(0, MAX_SEATS_PER_BOOKING);
      return { ...p, manualSeatIds: next };
    });
  };

  const handleSaveCredentials = async () => {
    await saveCredentials({
      email: loginEmail.trim(),
      password: loginPassword,
      rememberLocally: rememberCreds,
    });
    setCredsSavedFlash(true);
    setTimeout(() => setCredsSavedFlash(false), 1800);
    addLog(
      'success',
      rememberCreds
        ? 'Quick Login credentials saved locally.'
        : 'Quick Login credentials saved for this session.'
    );
  };

  const handleClearCredentials = async () => {
    await clearSavedCredentials();
    setLoginEmail('');
    setLoginPassword('');
    setRememberCreds(false);
    addLog('info', 'Saved Quick Login credentials cleared.');
  };

  const handleQuickLogin = async () => {
    await saveCredentials({
      email: loginEmail.trim(),
      password: loginPassword,
      rememberLocally: rememberCreds,
    });
    setQuickLoginBusy(true);
    setTurnstileStatus('idle');
    setTurnstileNotice(null);
    addLog('info', 'Opening /login, filling email & password, auto-signing in when Turnstile passes...');
    try {
      const res = await triggerQuickLogin({
        email: loginEmail.trim(),
        password: loginPassword,
      });
      if (!res.ok) {
        addLog('error', res.error ?? 'Quick login failed.');
      } else {
        addLog('info', 'Credentials filled — will auto-click Sign In once Turnstile passes.');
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
        triggerLoudAlarm('success', `Seats Locked (${res.hold.seatIds.join(', ')}) — Complete Payment!`);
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

  const handleSwitchQrToCard = async () => {
    if (!paymentHandoff?.txnId) return;
    setSwitchingToCard(true);
    addLog('info', 'Switching Bangla QR to SSLCommerz Card (keeping 10m seat hold)...');
    try {
      const res = await triggerSwitchQrToCard({
        txnId: paymentHandoff.txnId,
        lockTicketId: paymentHandoff.lockTicketId ?? activeHold?.ticketId,
        phone: trimmedPhone,
      });
      if (res.ok) {
        addLog('success', 'Switched to Card — redirecting to SSLCommerz with seat hold intact!');
      } else {
        addLog('error', res.error ?? 'Could not switch to Card.');
      }
    } catch (err) {
      addLog('error', err instanceof Error ? err.message : 'Could not switch to Card.');
    } finally {
      setSwitchingToCard(false);
    }
  };

  const handleToggleSniper = async () => {
    if (sniperActive) {
      await stopSniper();
      setSniperActive(false);
      addLog('warn', 'Drop Watcher / Sniper stopped (Keep-Awake released).');
      return;
    }
    if (!phoneValid) {
      addLog('error', 'Phone number is invalid. Enter 01[3-9]XXXXXXXX or leave blank.');
      return;
    }
    const res = await startSniper(prefs);
    if (res.ok) {
      setScheduledTargetMs(null);
      setSniperActive(true);
      addLog(
        'success',
        prefs.burstMode
          ? 'Burst Drop Watcher active (2s poll + Keep-Awake ON)!'
          : 'Upcoming Drop Watcher active (10s poll + Keep-Awake ON)!'
      );
    } else {
      addLog('error', res.error ?? 'Failed to start Drop Watcher.');
    }
  };

  const setSchedulePreset = (preset: '1m' | '5m' | 'tomorrow10am') => {
    const d = new Date(getServerNowMs());
    if (preset === '1m') d.setMinutes(d.getMinutes() + 1);
    else if (preset === '5m') d.setMinutes(d.getMinutes() + 5);
    else {
      d.setDate(d.getDate() + 1);
      d.setHours(10, 0, 0, 0);
    }
    setPrefs((p) => ({ ...p, scheduledLaunchAt: toDatetimeLocalValue(d) }));
  };

  const handleArmSchedule = async () => {
    if (scheduledTargetMs) {
      await cancelScheduledDrop();
      setScheduledTargetMs(null);
      addLog('warn', 'Scheduled drop cancelled (Keep-Awake released).');
      return;
    }
    if (!prefs.scheduledLaunchAt) {
      addLog('error', 'Pick a target date & time to arm Scheduled Drop.');
      return;
    }
    const targetMs = Date.parse(prefs.scheduledLaunchAt);
    const serverNow = getServerNowMs();
    if (Number.isNaN(targetMs) || targetMs <= serverNow + 3000) {
      addLog('error', 'Scheduled launch time must be in the future (server time).');
      return;
    }
    const prewarmSec = prefs.prewarmSeconds || 30;
    const res = await scheduleDrop(targetMs, serverOffsetMs, prewarmSec, prefs);
    if (res.ok && res.targetEpochMs) {
      setSniperActive(false);
      setScheduledTargetMs(res.targetEpochMs);
      addLog(
        'success',
        `Scheduled ${selectedMovie?.title.en ?? 'movie'} at ${new Date(res.targetEpochMs).toLocaleTimeString()} server time (pre-warm -${prewarmSec}s · Keep-Awake ON).`
      );
    } else {
      addLog('error', res.error ?? 'Could not schedule drop.');
    }
  };

  const backupBranchCandidates = useMemo(
    () => venues.filter((v) => v.id !== prefs.venueId),
    [venues, prefs.venueId]
  );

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

        {/* Auth Bar */}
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

        {/* Collapsible Quick Login Drawer */}
        {showQuickLogin && (
          <div className="mt-2.5 space-y-2 rounded-xl border border-amber-400/30 bg-zinc-900/95 p-3">
            <div className="flex items-center justify-between text-[11px]">
              <span className="font-semibold text-amber-300">Quick Login (Auto Sign-In)</span>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[10px] text-zinc-300">
                <input
                  id="remember-creds"
                  type="checkbox"
                  checked={rememberCreds}
                  onChange={(e) => setRememberCreds(e.target.checked)}
                  className="h-3 w-3 accent-amber-400"
                />
                Remember locally
              </label>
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
            <div className="flex items-center gap-1.5">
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
                Fill & Auto Sign In
              </button>
              <button
                type="button"
                disabled={!loginEmail.trim() && !loginPassword}
                onClick={() => void handleSaveCredentials()}
                title="Save credentials"
                className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:border-amber-400 hover:text-amber-300 disabled:opacity-40"
              >
                {credsSavedFlash ? (
                  <Check className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                {credsSavedFlash ? 'Saved' : 'Save'}
              </button>
              <button
                type="button"
                onClick={() => void handleClearCredentials()}
                title="Clear saved credentials"
                aria-label="Clear saved credentials"
                className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-950 p-1.5 text-zinc-400 hover:border-rose-500/40 hover:text-rose-300"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => playAlertChime('attention')}
                title="Test alert sound"
                aria-label="Test alert sound"
                className="inline-flex items-center rounded-lg border border-zinc-800 bg-zinc-950 p-1.5 text-zinc-400 hover:text-white"
              >
                <Volume2 className="h-3.5 w-3.5" />
              </button>
            </div>
            {turnstileStatus === 'ready' && (
              <div className="flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-2 text-[11px] text-emerald-300">
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                <span>Turnstile passed! Auto-submitting Sign In...</span>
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
        {/* Loud Repeating Alarm Banner ("I'm Here" to stop) */}
        {alarmBanner && (
          <div className="mt-2.5 flex items-center justify-between gap-2 rounded-xl border border-rose-400 bg-rose-600/25 px-3 py-2 shadow-lg shadow-rose-950/50">
            <div className="flex min-w-0 items-center gap-2">
              <Volume2 className="h-4 w-4 shrink-0 animate-bounce text-amber-300" />
              <span className="truncate text-xs font-bold text-white">{alarmBanner}</span>
            </div>
            <button
              type="button"
              onClick={dismissAlarm}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-amber-400 px-2.5 py-1 text-[11px] font-extrabold text-zinc-950 hover:bg-amber-300"
            >
              <VolumeX className="h-3.5 w-3.5" /> I&apos;m Here
            </button>
          </div>
        )}
      </header>

      {/* Main Sequential 6-Step Flow */}
      <main className="flex-1 space-y-4 p-4 pb-28">
        {catalogError && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>{catalogError}</div>
          </div>
        )}

        {/* STEP 1 — Movie & Branch */}
        <section
          data-step="1"
          className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
        >
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
              <Film className="h-3.5 w-3.5 text-amber-400" /> 1. Movie & Branch
            </h2>
            <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
              {shows.length} live shows
            </span>
          </div>

          {/* 1A. Movie */}
          <div className="space-y-1">
            <label
              htmlFor="movie-select"
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
            >
              <Film className="h-3.5 w-3.5 text-amber-400" /> Movie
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
              {playingHereMovies.length > 0 && (
                <optgroup
                  label={`Now Showing at ${currentVenue?.shortCode ?? 'Selected Branch'} (${playingHereMovies.length})`}
                >
                  {playingHereMovies.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title.en}
                      {m.formats?.length ? ` (${m.formats.join('/')})` : ''} ·{' '}
                      {showCountHere.get(m.id) ?? 0} shows
                    </option>
                  ))}
                </optgroup>
              )}
              {playingElsewhereMovies.length > 0 && (
                <optgroup label={`Now Showing at Other Branches (${playingElsewhereMovies.length})`}>
                  {playingElsewhereMovies.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.title.en}
                      {m.formats?.length ? ` (${m.formats.join('/')})` : ''} · other branches
                    </option>
                  ))}
                </optgroup>
              )}
              {upcomingMovies.length > 0 && (
                <optgroup label={`Upcoming / No Shows Yet (${upcomingMovies.length})`}>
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

          {/* 1B. Primary Branch + Backup Branches */}
          <div className="space-y-1.5">
            <label
              htmlFor="branch-select"
              className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
            >
              <MapPin className="h-3.5 w-3.5 text-rose-400" /> Primary Branch
            </label>
            <select
              id="branch-select"
              value={prefs.venueId}
              onChange={(e) => {
                const nextId = e.target.value;
                setPrefs((p) => ({
                  ...p,
                  venueId: nextId,
                  backupVenueIds: p.backupVenueIds.filter((id) => id !== nextId),
                  showId: '',
                  manualSeatIds: [],
                }));
              }}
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

            {backupBranchCandidates.length > 0 && (
              <div className="space-y-1 pt-0.5">
                <span className="text-[10px] font-medium text-zinc-400">
                  Backup Branches (optional fallback if primary is full):
                </span>
                <div className="flex flex-wrap gap-1">
                  {backupBranchCandidates.map((v) => {
                    const selected = prefs.backupVenueIds.includes(v.id);
                    return (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => handleToggleBackupBranch(v.id)}
                        aria-pressed={selected}
                        title={v.name.en}
                        className={`rounded-md border px-2 py-0.5 font-mono text-[10px] font-semibold transition ${
                          selected
                            ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                            : 'border-zinc-800 bg-zinc-950 text-zinc-500 hover:border-zinc-700 hover:text-zinc-300'
                        }`}
                      >
                        {v.shortCode}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>

        {/* STEP 2 — Date, Format & Showtime */}
        <section
          data-step="2"
          className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
        >
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            <Calendar className="h-3.5 w-3.5 text-amber-400" /> 2. Date, Format & Showtime
          </h2>

          {/* Date Pills or Other-Branch Switch / Upcoming Notice */}
          <div className="space-y-1.5">
            <span className="text-xs font-medium text-zinc-300">Date</span>
            {availableDates.length === 0 ? (
              otherBranchesForMovie.length > 0 ? (
                <div className="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2.5 text-[11px] text-zinc-300">
                  <p>
                    No shows at <strong>{currentVenue?.shortCode ?? 'this branch'}</strong> —
                    currently playing at:
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {otherBranchesForMovie.map(({ venue, count }) => (
                      <button
                        key={venue.id}
                        type="button"
                        onClick={() =>
                          setPrefs((p) => ({
                            ...p,
                            venueId: venue.id,
                            backupVenueIds: p.backupVenueIds.filter((id) => id !== venue.id),
                            showId: '',
                            manualSeatIds: [],
                          }))
                        }
                        className="rounded-md border border-amber-400/50 bg-amber-400/10 px-2 py-1 font-mono text-[10px] font-semibold text-amber-300 hover:bg-amber-400/20"
                      >
                        [{venue.shortCode}] ({count} shows)
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-200/90">
                  Upcoming drop! Use <strong>Step 5 (Schedule Drop)</strong> or click{' '}
                  <strong>Watch & Auto-Book Drop</strong> below.
                </p>
              )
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

          {/* Format + Time Slot */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="format-select" className="text-xs font-medium text-zinc-300">
                Format
              </label>
              <select
                id="format-select"
                value={prefs.preferredFormat}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    preferredFormat: e.target.value as ShowFormat,
                    showId: '',
                    manualSeatIds: [],
                  }))
                }
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="any">Any Format (2D / 3D)</option>
                <option value="3D">3D Preferred</option>
                <option value="2D">2D Preferred</option>
              </select>
            </div>

            <div className="space-y-1">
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
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="any">Any Time</option>
                <option value="morning">Morning (&lt;12 PM)</option>
                <option value="afternoon">Afternoon (12–5 PM)</option>
                <option value="evening">Evening (5 PM+)</option>
              </select>
            </div>
          </div>

          {/* Showtime Dropdown */}
          <div className="space-y-1">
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
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400 disabled:opacity-50"
            >
              {showsForDate.length === 0 && <option value="">Waiting for matching drop...</option>}
              {showsForDate.map((s) => {
                const open = isShowBookable(s);
                const minPrice = s.priceRange?.minPaisa ?? s.pricing[0]?.price ?? 0;
                return (
                  <option key={s.id} value={s.id}>
                    {formatShowTime12h(s.time)} · {s.format} · {s.availableSeats}/{s.totalSeats} ·{' '}
                    {formatBdt(minPrice)} {open ? '' : '[Closed]'}
                  </option>
                );
              })}
            </select>
          </div>
        </section>

        {/* STEP 3 — Seats & Mini Map */}
        <section
          data-step="3"
          className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
        >
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
              <Armchair className="h-3.5 w-3.5 text-amber-400" /> 3. Seats & Mini Map
            </h2>
            {loadingSeats && <Loader2 className="h-3.5 w-3.5 animate-spin text-amber-400" />}
          </div>

          <div className="space-y-1">
            <label htmlFor="category-select" className="text-xs font-medium text-zinc-300">
              Seat Type / Category
            </label>
            <select
              id="category-select"
              value={prefs.category}
              onChange={(e) =>
                setPrefs((p) => ({ ...p, category: e.target.value, manualSeatIds: [] }))
              }
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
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
                  ? 'No matching seats open — use Watch & Auto-Book to grab freed seats.'
                  : 'Ready to watch! Best available seats will auto-lock when showtimes drop.'}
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

          <div className="space-y-1.5">
            <label className="flex items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-300">
              <span>Cascade Fallback (any open time/format if preferred unavailable)</span>
              <input
                id="cascade-fallback"
                type="checkbox"
                checked={prefs.cascadeFallback}
                onChange={(e) => setPrefs((p) => ({ ...p, cascadeFallback: e.target.checked }))}
                className="h-3.5 w-3.5 accent-amber-400"
              />
            </label>
            <label className="flex items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-300">
              <span>Auto-fallback to any open seat category if preferred is full</span>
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
          </div>
        </section>

        {/* STEP 4 — Checkout Preferences */}
        <section
          data-step="4"
          className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
        >
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" /> 4. Checkout Preferences
          </h2>

          <div className="grid grid-cols-2 gap-2">
            {(
              [
                {
                  id: 'sslcommerz-banglaqr',
                  label: 'Bangla QR',
                  sub: 'QR + Switch to Card',
                  icon: QrCode,
                },
                {
                  id: 'sslcommerz',
                  label: 'Cards & more',
                  sub: 'Link + Copy Button',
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
                Shows Bangla QR or SSLCommerz Link in Step 6 below automatically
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

          <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2">
            <div>
              <p className="text-xs font-medium text-zinc-200">Loud Alarm Loop (every 3s)</p>
              <p className="text-[10px] text-zinc-400">
                Rings loudly on seat lock / QR / payment link until you click &ldquo;I&apos;m Here&rdquo;
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => triggerLoudAlarm('success', 'Test Alarm — Click "I\'m Here" to stop')}
                title="Test Loud Alarm Loop"
                className="rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-medium text-amber-300 hover:border-amber-400"
              >
                Test
              </button>
              <input
                id="loud-alarm-toggle"
                type="checkbox"
                aria-label="Loud Alarm Loop"
                checked={loudAlarmEnabled}
                onChange={(e) => setLoudAlarmEnabled(e.target.checked)}
                className="h-4 w-4 accent-amber-400"
              />
            </div>
          </div>
        </section>

        {/* STEP 5 — Auto-Book Mode: Start Now vs Schedule Later (Zero Conflict) */}
        <section
          data-step="5"
          className="space-y-3 rounded-2xl border border-amber-500/30 bg-zinc-900/60 p-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-amber-300 uppercase">
              <Timer className="h-3.5 w-3.5 text-amber-400" /> 5. Auto-Book Mode
            </h2>
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
              <Flame className="h-3 w-3" /> 5x 409 Retry
            </span>
          </div>

          {/* 2-Tab Mode Switch: Start Now vs Schedule Later */}
          <div className="grid grid-cols-2 gap-1 rounded-xl border border-zinc-800 bg-zinc-950 p-1">
            <button
              type="button"
              onClick={() => setDropModeTab('now')}
              aria-pressed={dropModeTab === 'now'}
              className={`rounded-lg py-1.5 text-xs font-semibold transition ${
                dropModeTab === 'now'
                  ? 'bg-amber-400 text-zinc-950 shadow'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Start Now
            </button>
            <button
              type="button"
              onClick={() => setDropModeTab('schedule')}
              aria-pressed={dropModeTab === 'schedule'}
              className={`rounded-lg py-1.5 text-xs font-semibold transition ${
                dropModeTab === 'schedule'
                  ? 'bg-amber-400 text-zinc-950 shadow'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              Schedule Later
            </button>
          </div>

          {dropModeTab === 'now' ? (
            <div className="space-y-2.5">
              <p className="text-[11px] text-zinc-400">
                Choose polling speed for{' '}
                <strong className="text-zinc-200">{selectedMovie?.title.en ?? 'movie'}</strong>,
                then click the button below to start watching immediately:
              </p>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setPrefs((p) => ({ ...p, burstMode: true }))}
                  aria-pressed={prefs.burstMode}
                  className={`rounded-xl border p-2 text-left transition ${
                    prefs.burstMode
                      ? 'border-amber-400 bg-amber-400/10 text-white'
                      : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <p className="text-xs font-bold">2s Burst</p>
                  <p className="text-[10px] opacity-75">High-traffic drop day</p>
                </button>
                <button
                  type="button"
                  onClick={() => setPrefs((p) => ({ ...p, burstMode: false }))}
                  aria-pressed={!prefs.burstMode}
                  className={`rounded-xl border p-2 text-left transition ${
                    !prefs.burstMode
                      ? 'border-amber-400 bg-amber-400/10 text-white'
                      : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700'
                  }`}
                >
                  <p className="text-xs font-bold">10s Gentle</p>
                  <p className="text-[10px] opacity-75">Long upcoming watch</p>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-2.5">
              {/* Live Server-Synced Clock Badge */}
              <div className="flex items-center justify-between rounded-lg border border-zinc-800 bg-zinc-950/80 px-2.5 py-1.5 font-mono text-[10px]">
                <span className="text-zinc-400">
                  Server Time:{' '}
                  <strong className="text-emerald-300">
                    {new Date(nowMs).toLocaleTimeString('en-US', { hour12: true })}
                  </strong>
                </span>
                <span className={serverClockSynced ? 'text-emerald-400' : 'text-zinc-500'}>
                  {serverClockSynced
                    ? `Offset ${serverOffsetMs >= 0 ? '+' : ''}${(serverOffsetMs / 1000).toFixed(1)}s`
                    : 'Local'}
                </span>
              </div>

              <div className="flex items-center justify-between gap-2">
                <label htmlFor="prewarm-select" className="text-[11px] font-medium text-zinc-300">
                  Pre-warm Refresh Before Drop
                </label>
                <select
                  id="prewarm-select"
                  value={prefs.prewarmSeconds}
                  disabled={Boolean(scheduledTargetMs)}
                  onChange={(e) =>
                    setPrefs((p) => ({
                      ...p,
                      prewarmSeconds: Number.parseInt(e.target.value, 10) || 30,
                    }))
                  }
                  className="rounded-lg border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-amber-300 outline-none focus:border-amber-400 disabled:opacity-60"
                >
                  <option value={10}>10s before</option>
                  <option value={15}>15s before</option>
                  <option value={30}>30s before (Default)</option>
                  <option value={45}>45s before</option>
                  <option value={60}>60s before</option>
                </select>
              </div>

              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={Boolean(scheduledTargetMs)}
                  onClick={() => setSchedulePreset('1m')}
                  className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-[10px] font-medium text-zinc-300 hover:border-amber-400/60 hover:text-amber-300 disabled:opacity-40"
                >
                  +1 min
                </button>
                <button
                  type="button"
                  disabled={Boolean(scheduledTargetMs)}
                  onClick={() => setSchedulePreset('5m')}
                  className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-[10px] font-medium text-zinc-300 hover:border-amber-400/60 hover:text-amber-300 disabled:opacity-40"
                >
                  +5 min
                </button>
                <button
                  type="button"
                  disabled={Boolean(scheduledTargetMs)}
                  onClick={() => setSchedulePreset('tomorrow10am')}
                  className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-[10px] font-medium text-zinc-300 hover:border-amber-400/60 hover:text-amber-300 disabled:opacity-40"
                >
                  Tomorrow 10:00 AM
                </button>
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
                  {scheduledTargetMs ? 'Cancel' : 'Arm Schedule'}
                </button>
              </div>

              {scheduledTargetMs && (
                <div className="flex items-center justify-between rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs">
                  <span className="font-medium text-amber-200">
                    Scheduled (pre-warm -{prefs.prewarmSeconds}s · Awake ON)
                  </span>
                  <span className="font-mono font-bold text-amber-300">
                    {formatCountdown(scheduledTargetMs, nowMs)}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* Live Drop Radar Status */}
          {sniperActive && (
            <div className="space-y-1.5 rounded-xl border border-rose-500/40 bg-rose-950/25 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Radar className="h-4 w-4 animate-pulse text-rose-400" />
                  <span className="text-xs font-bold text-rose-200">
                    Watching: {selectedMovie?.title.en ?? 'Selected Movie'}
                  </span>
                </div>
                <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                  Awake ON
                </span>
              </div>
              <p className="font-mono text-[10px] text-zinc-300">
                Checked {sniperTelemetry.pollCount} times
                {sniperTelemetry.lastCheckedAt ? ` · Last: ${sniperTelemetry.lastCheckedAt}` : ''}
                {sniperTelemetry.lastStatus ? ` · ${sniperTelemetry.lastStatus}` : ''}
              </p>
            </div>
          )}
        </section>

        {/* STEP 6 — Payment Handoff (At the Very Bottom — Auto-Scrolls on Arrival) */}
        <div ref={paymentSectionRef} data-step="6" className="space-y-3">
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

          {paymentHandoff ? (
            <PaymentHandoffCard
              handoff={paymentHandoff}
              nowMs={nowMs}
              switchingToCard={switchingToCard}
              onFocusTab={() => void focusTab(paymentHandoff.tabId, paymentHandoff.url)}
              onSwitchToCard={() => void handleSwitchQrToCard()}
              onDismiss={() => {
                setPaymentHandoff(null);
                void clearPaymentHandoff();
              }}
            />
          ) : (
            <section className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 p-3 text-center">
              <p className="text-[11px] font-medium text-zinc-400">
                6. Payment QR / Link will appear right here once seats lock &amp; checkout initiates.
              </p>
            </section>
          )}
        </div>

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
        {hasBookableShowNow ? (
          <div className="grid grid-cols-5 gap-2">
            <button
              type="button"
              disabled={!phoneValid || bookingBusy}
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
              {sniperActive ? 'Stop' : prefs.burstMode ? 'Burst' : 'Watch'}
            </button>
          </div>
        ) : (
          <button
            type="button"
            disabled={!phoneValid}
            onClick={() => void handleToggleSniper()}
            className={`flex w-full items-center justify-center gap-2 rounded-xl px-4 py-2.5 text-xs font-bold transition disabled:opacity-40 ${
              sniperActive
                ? 'border border-rose-500 bg-rose-600/20 text-rose-200 hover:bg-rose-600/30'
                : 'bg-gradient-to-r from-amber-400 to-amber-500 text-zinc-950 shadow-lg shadow-amber-500/20 hover:from-amber-300 hover:to-amber-400'
            }`}
          >
            <Radar className={`h-4 w-4 ${sniperActive ? 'animate-pulse text-rose-400' : ''}`} />
            {sniperActive
              ? `Stop Drop Watcher (${sniperTelemetry.pollCount} checks)`
              : `Watch & Auto-Book Drop (${prefs.burstMode ? '2s Burst' : '10s Poll'})`}
          </button>
        )}
      </footer>
    </div>
  );
}
