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
  Ticket,
  Timer,
  Trash2,
  Volume2,
  VolumeX,
  X,
  Zap,
} from 'lucide-react';
import {
  benchmarkKiCholeLatency,
  fetchActiveMovies,
  fetchHalls,
  fetchHoldPolicy,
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
  type AuditEntry,
  type AvailabilityResponse,
  type BookingPreferences,
  type Hall,
  type Movie,
  type PaymentHandoffState,
  type PaymentMethod,
  type ReadinessReport,
  type SeatZone,
  type ShowFormat,
  type Showtime,
  type SniperTelemetry,
  type StandingOrder,
  type TimeWindow,
  type Venue,
} from '../lib/types';
import { formatBdt, isValidBdPhone } from '../lib/validators';
import { playAlertChime, startAlarmLoop, stopAlarmLoop } from './audioAlert';
import {
  cancelScheduledDrop,
  checkAuthStatus,
  clearAuditHistory,
  clearPaymentHandoff,
  clearSavedCredentials,
  confirmOwnerReceipt,
  focusTab,
  getOrdersState,
  getPaymentHandoff,
  getScheduleStatus,
  getSniperStatus,
  isExtensionContext,
  loadCredentials,
  loadSavedPreferences,
  notifyDesktopError,
  openLoginTab,
  openOrFocusSite,
  proceedToCheckout,
  runReadinessCheck,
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
  timeRangeStart: '14:00',
  timeRangeEnd: '21:00',
  hallFilter: '',
  category: 'any',
  seatCount: 2,
  zone: 'middle',
  allowNonContiguous: false,
  maxTotalBdt: 0,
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
  preFireLeadMs: 350,
  burstMode: true,
  forceDomMode: false,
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
  const [halls, setHalls] = useState<Hall[]>([]);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<Showtime[]>([]);
  const [horizonDays, setHorizonDays] = useState<number>(2);
  const [availability, setAvailability] = useState<AvailabilityResponse | null>(null);

  const [prefs, setPrefs] = useState<BookingPreferences>(DEFAULT_PREFS);
  const prefsRef = useRef<BookingPreferences>(DEFAULT_PREFS);
  const venuesRef = useRef<Venue[]>([]);
  const hallsRef = useRef<Hall[]>([]);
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
  const [splitConfirm, setSplitConfirm] = useState<{
    hold: ActiveHold;
    reason: string;
  } | null>(null);
  const [alarmBanner, setAlarmBanner] = useState<string | null>(null);
  const [loudAlarmEnabled, setLoudAlarmEnabled] = useState(true);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [serverClockSynced, setServerClockSynced] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [showSeatMap, setShowSeatMap] = useState(false);
  const [activeChoiceTab, setActiveChoiceTab] = useState<'primary' | 'secondary'>('primary');
  const [seatMapAutoRefresh, setSeatMapAutoRefresh] = useState(false);
  const [holdPolicy, setHoldPolicy] = useState<{
    turnstileRequired: boolean;
    highDemand?: boolean;
  } | null>(null);
  const [relockingNext, setRelockingNext] = useState(false);
  const [benchmarkingLead, setBenchmarkingLead] = useState(false);
  const [benchmarkSummary, setBenchmarkSummary] = useState<string | null>(null);
  const [pendingScheduleConfirm, setPendingScheduleConfirm] = useState<{
    targetMs: number;
    prewarmSec: number;
    leadMs: number;
  } | null>(null);
  const [notifications, setNotifications] = useState<
    Array<{ id: string; level: 'info' | 'success' | 'warn' | 'error'; message: string; time: string }>
  >([]);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<ActivityLogEntry[]>([]);
  const [readiness, setReadiness] = useState<ReadinessReport | null>(null);
  const [readinessBusy, setReadinessBusy] = useState(false);
  const [errorAlert, setErrorAlert] = useState<{
    id: string;
    title: string;
    message: string;
    timestamp: string;
  } | null>(null);

  // Persistent Redacted Audit History & Active Hold sync
  const [orders, setOrders] = useState<StandingOrder[]>([]);
  const [auditHistory, setAuditHistory] = useState<AuditEntry[]>([]);

  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);

  const addLog = useCallback((level: ActivityLogEntry['level'], message: string) => {
    const time = new Date().toLocaleTimeString('en-US', { hour12: false });
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setLogs((prev) => [
      { id, timestamp: time, level, message },
      ...prev.slice(0, 39),
    ]);
    if (level === 'success' || level === 'warn') {
      setNotifications((prev) => [{ id, level, message, time }, ...prev].slice(0, 4));
      window.setTimeout(() => {
        setNotifications((prev) => prev.filter((n) => n.id !== id));
      }, 8000);
    }
  }, []);

  const reportError = useCallback(
    (
      title: string,
      message: string,
      options: { notify?: boolean; chime?: boolean } = {}
    ) => {
      const { notify = true, chime = true } = options;
      const timestamp = new Date().toLocaleTimeString('en-US', { hour12: false });
      setErrorAlert({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title,
        message,
        timestamp,
      });
      addLog('error', `${title}: ${message}`);
      if (chime) {
        playAlertChime('attention');
      }
      if (notify) {
        notifyDesktopError(title, message);
      }
    },
    [addLog]
  );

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

  const reauthAlertedRef = useRef(false);

  const refreshAuth = useCallback(async () => {
    const res = await checkAuthStatus();
    setAuthState(res.authenticated ? 'authenticated' : 'unauthenticated');
    setAuthEmail(res.email);
    if (res.authenticated) {
      reauthAlertedRef.current = false;
      setTurnstileStatus('idle');
      setTurnstileNotice(null);
      setShowQuickLogin(false);
    } else if (
      !reauthAlertedRef.current &&
      isExtensionContext() &&
      (scheduledTargetMs || orders.some((o) => o.status === 'active'))
    ) {
      reauthAlertedRef.current = true;
      triggerLoudAlarm('attention', 'JWT Session Expired — Opening /login...');
      addLog('warn', 'Session expired while drop is armed — opening /login!');
      if (loginEmail.trim() && loginPassword) {
        void triggerQuickLogin({ email: loginEmail.trim(), password: loginPassword });
      } else {
        openLoginTab();
      }
    }
    return res.authenticated;
  }, [scheduledTargetMs, orders, triggerLoudAlarm, addLog, loginEmail, loginPassword]);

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
          reportError(
            'Seat Map Load Failed',
            err instanceof Error ? err.message : 'Failed to load seat map.',
            { notify: false, chime: false }
          );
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

        // Fire auth, catalog, halls, shows, and seat availability 100% in parallel!
        const [vList, hList, mList, sList, win] = await Promise.all([
          needStatic ? fetchVenues() : Promise.resolve(venuesRef.current),
          needStatic ? fetchHalls().catch(() => hallsRef.current) : Promise.resolve(hallsRef.current),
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
        hallsRef.current = hList;
        setVenues(vList);
        setHalls(hList);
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
        if (!silent) reportError('Catalog Sync Failed', msg, { notify: false, chime: false });
      } finally {
        if (!silent) setLoadingCatalog(false);
      }
    },
    [addLog, refreshAuth, refreshAvailability]
  );

  const refreshOrders = useCallback(async () => {
    const res = await getOrdersState();
    if (res.ok) {
      setOrders(res.orders ?? []);
      if (res.audit) setAuditHistory(res.audit);
      if (res.activeHold) setActiveHold(res.activeHold);
    }
  }, []);

  const didMountRef = useRef(false);
  useEffect(() => {
    if (didMountRef.current) return;
    didMountRef.current = true;
    void openOrFocusSite();
    void loadCredentials().then((c) => {
      setLoginEmail(c.email);
      setLoginPassword(c.password);
      setRememberCreds(c.rememberLocally);
    });
    void runFullSync({ initial: true });
    void refreshOrders();
    void getSniperStatus().then((s) => {
      setSniperActive(Boolean(s.active));
      if (s.telemetry) setSniperTelemetry(s.telemetry);
    });
    void getScheduleStatus().then((s) => {
      setScheduledTargetMs(s.targetEpochMs ?? null);
      if (s.targetEpochMs) setDropModeTab('schedule');
    });
    void getPaymentHandoff().then((p) => setPaymentHandoff(p.handoff ?? null));
  }, [runFullSync, refreshOrders]);

  // Live storage sync so background Standing Order updates reflect immediately in Dashboard
  useEffect(() => {
    if (!isExtensionContext() || !chrome.storage?.onChanged) return;
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (
        area === 'local' &&
        (changes.sc_standing_orders_v1 || changes.sc_active_hold_v1 || changes.sc_global_paused_v1)
      ) {
        void refreshOrders();
      }
      if (area === 'session' && changes.sc_payment_handoff?.newValue) {
        setPaymentHandoff(changes.sc_payment_handoff.newValue as PaymentHandoffState);
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [refreshOrders]);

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
      } else if (message?.type === 'TURNSTILE_ATTENTION_REQUIRED') {
        const data = (message.payload ?? {}) as { seatIds?: string[] };
        const seatLabel = data.seatIds?.length ? ` (${data.seatIds.join(', ')})` : '';
        triggerLoudAlarm(
          'attention',
          `Tick "Verify you are human" on /seats${seatLabel} — auto-checkout will resume immediately!`
        );
        addLog('warn', `Turnstile security check on /seats${seatLabel} — waiting for manual tick.`);
      } else if (message?.type === 'SPLIT_CONFIRM_REQUIRED' && message.payload) {
        const data = message.payload as { hold: ActiveHold; reason: string };
        setActiveHold(data.hold);
        setSplitConfirm(data);
        triggerLoudAlarm(
          'attention',
          `Split Seats Locked (${data.hold.seatIds.join(', ')}) — Confirm Payment?`
        );
        addLog('warn', `Split seats locked (${data.hold.seatIds.join(', ')}) — awaiting confirmation.`);
      } else if (message?.type === 'DOM_HUD_EVENT' && message.payload) {
        const ev = message.payload as { mode: 'api' | 'dom'; step: string; detail: string };
        addLog(ev.mode === 'dom' ? 'warn' : 'info', `[${ev.mode.toUpperCase()}] ${ev.step}: ${ev.detail}`);
      } else if (message?.type === 'PAYMENT_STATUS_UPDATE' && message.payload) {
        const update = message.payload as { status: string };
        setPaymentHandoff((prev) => (prev ? { ...prev, status: update.status } : prev));
        if (update.status === 'Settled') {
          dismissAlarm();
          playAlertChime('success');
          addLog('success', 'Payment settled! Tickets confirmed.');
        } else if (['Failed', 'Expired', 'Cancelled'].includes(update.status)) {
          reportError(
            `Payment ${update.status}`,
            `Payment status changed to ${update.status}. Release or retry if needed.`,
            { notify: false, chime: true }
          );
        }
      } else if (message?.type === 'RUNTIME_ERROR' && message.payload) {
        const err = message.payload as { title?: string; message?: string };
        reportError(
          err.title ?? 'Extension Error',
          err.message ?? 'An unexpected error occurred.',
          { notify: false, chime: true }
        );
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, [addLog, dismissAlarm, reportError, runFullSync, triggerLoudAlarm]);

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
    // Only auto-default to first available date if user hasn't picked a custom future date
    if (availableDates.length === 0) {
      if (prefs.showId) setPrefs((p) => ({ ...p, showId: '', manualSeatIds: [] }));
      return;
    }
    if (!prefs.date) {
      setPrefs((p) => ({ ...p, date: availableDates[0].date, showId: '', manualSeatIds: [] }));
    }
  }, [availableDates, prefs.date, prefs.showId]);

  const showsForDate = useMemo(() => {
    return showsForMovieAndBranch
      .filter(
        (s) =>
          (!prefs.date || s.date === prefs.date) &&
          matchesTimeWindow(s.time, prefs.timeWindow, prefs.timeRangeStart, prefs.timeRangeEnd) &&
          (prefs.preferredFormat === 'any' ||
            s.format.toUpperCase() === prefs.preferredFormat.toUpperCase()) &&
          (!prefs.hallFilter || s.hallId === prefs.hallFilter)
      )
      .sort((a, b) => a.time.localeCompare(b.time));
  }, [
    showsForMovieAndBranch,
    prefs.date,
    prefs.timeWindow,
    prefs.timeRangeStart,
    prefs.timeRangeEnd,
    prefs.preferredFormat,
    prefs.hallFilter,
  ]);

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

  const liveShowsOnSelectedDate = useMemo(() => {
    return showsForMovieAndBranch.filter(
      (s) => isShowBookable(s) && (!prefs.date || s.date === prefs.date)
    );
  }, [showsForMovieAndBranch, prefs.date]);

  const hallLiveStatsMap = useMemo(() => {
    const map = new Map<
      string,
      {
        countOnDate: number;
        formatsOnDate: string[];
        countAnyDate: number;
      }
    >();
    const ensure = (hId: string) => {
      let e = map.get(hId);
      if (!e) {
        e = { countOnDate: 0, formatsOnDate: [], countAnyDate: 0 };
        map.set(hId, e);
      }
      return e;
    };
    for (const s of showsForMovieAndBranch) {
      if (!s.hallId || !isShowBookable(s)) continue;
      ensure(s.hallId).countAnyDate += 1;
    }
    for (const s of liveShowsOnSelectedDate) {
      if (!s.hallId) continue;
      const e = ensure(s.hallId);
      e.countOnDate += 1;
      const fmt = s.format?.toUpperCase();
      if (fmt && !e.formatsOnDate.includes(fmt)) e.formatsOnDate.push(fmt);
    }
    return map;
  }, [showsForMovieAndBranch, liveShowsOnSelectedDate]);

  const hasLiveFilterMismatch = liveShowsOnSelectedDate.length > 0 && showsForDate.length === 0;

  const blueprintShow = useMemo(() => {
    if (selectedShow || hasLiveFilterMismatch) return null;
    if (prefs.hallFilter) {
      const sameHall = shows.find((s) => s.hallId === prefs.hallFilter);
      if (sameHall) return sameHall;
    }
    if (showsForMovieAndBranch.length > 0) return showsForMovieAndBranch[0];
    if (prefs.venueId) return shows.find((s) => s.venueId === prefs.venueId) ?? null;
    return null;
  }, [selectedShow, hasLiveFilterMismatch, prefs.hallFilter, shows, showsForMovieAndBranch, prefs.venueId]);

  const effectiveMapShow = selectedShow ?? blueprintShow;
  const isBlueprintMap = !selectedShow && Boolean(blueprintShow);

  const displaySeats = useMemo(() => {
    const raw = availability?.seats ?? [];
    if (!isBlueprintMap) return raw;
    return raw.map((s) => ({ ...s, status: 'Available' as const, onlineLocked: false }));
  }, [availability?.seats, isBlueprintMap]);

  const activeHall = useMemo(() => {
    const targetId = effectiveMapShow?.hallId || prefs.hallFilter;
    if (!targetId) return null;
    return halls.find((h) => h.id === targetId) ?? null;
  }, [halls, effectiveMapShow?.hallId, prefs.hallFilter]);

  useEffect(() => {
    const targetShowId = effectiveMapShow?.id ?? '';
    if (targetShowId) {
      void refreshAvailability(targetShowId);
    } else {
      setAvailability(null);
    }
  }, [effectiveMapShow?.id, refreshAvailability]);

  useEffect(() => {
    if (!selectedShow?.id) {
      setHoldPolicy(null);
      return;
    }
    let cancelled = false;
    void fetchHoldPolicy(selectedShow.id).then((res) => {
      if (!cancelled) setHoldPolicy(res);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedShow?.id]);

  useEffect(() => {
    if (!seatMapAutoRefresh || !effectiveMapShow?.id || isBlueprintMap || !showSeatMap) {
      return;
    }
    const id = window.setInterval(() => {
      void refreshAvailability(effectiveMapShow.id);
    }, 5_000);
    return () => window.clearInterval(id);
  }, [seatMapAutoRefresh, effectiveMapShow?.id, isBlueprintMap, showSeatMap, refreshAvailability]);

  const seatPreview = useMemo(() => {
    if (!availability || !selectedShow) return null;
    return selectOptimalSeats({
      seats: availability.seats,
      pricing: selectedShow.pricing,
      count: prefs.seatCount,
      category: prefs.category,
      zone: prefs.zone,
      manualSeatIds: prefs.manualSeatIds,
      secondarySeatIds: prefs.secondarySeatIds,
      fallbackToAnyCategory: prefs.fallbackToAnyCategory,
      allowNonContiguous: prefs.allowNonContiguous,
      allowSplitWithConfirm: !prefs.allowNonContiguous,
    });
  }, [
    availability,
    selectedShow,
    prefs.seatCount,
    prefs.category,
    prefs.zone,
    prefs.manualSeatIds,
    prefs.secondarySeatIds,
    prefs.fallbackToAnyCategory,
    prefs.allowNonContiguous,
  ]);

  const trimmedPhone = prefs.phone.trim();
  const phoneValid = trimmedPhone === '' || isValidBdPhone(trimmedPhone);
  const maxTotalPaisa = prefs.maxTotalBdt > 0 ? Math.round(prefs.maxTotalBdt * 100) : 0;
  const withinPriceCap = !maxTotalPaisa || !seatPreview || seatPreview.totalPaisa <= maxTotalPaisa;
  const hasBookableShowNow = Boolean(
    selectedShow &&
      isShowBookable(selectedShow) &&
      seatPreview &&
      seatPreview.seatIds.length > 0 &&
      withinPriceCap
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
      if (activeChoiceTab === 'primary') {
        const nextSec = (p.secondarySeatIds ?? []).filter((id) => id !== seatId);
        const exists = p.manualSeatIds.includes(seatId);
        const next = exists
          ? p.manualSeatIds.filter((id) => id !== seatId)
          : [...p.manualSeatIds, seatId].slice(0, MAX_SEATS_PER_BOOKING);
        return {
          ...p,
          manualSeatIds: next,
          secondarySeatIds: nextSec,
          seatCount: Math.max(1, next.length),
        };
      }
      const nextPri = p.manualSeatIds.filter((id) => id !== seatId);
      const curSec = p.secondarySeatIds ?? [];
      const exists = curSec.includes(seatId);
      const nextSec = exists
        ? curSec.filter((id) => id !== seatId)
        : [...curSec, seatId].slice(0, MAX_SEATS_PER_BOOKING);
      return {
        ...p,
        manualSeatIds: nextPri,
        secondarySeatIds: nextSec,
        seatCount: nextPri.length === 0 ? Math.max(1, nextSec.length) : p.seatCount,
      };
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
        reportError('Quick Login Failed', res.error ?? 'Quick login failed.');
      } else {
        setErrorAlert(null);
        addLog('info', 'Credentials filled — will auto-click Sign In once Turnstile passes.');
      }
    } catch (err) {
      reportError('Quick Login Failed', err instanceof Error ? err.message : 'Quick login failed.');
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
        setErrorAlert(null);
        setAuthState('unauthenticated');
        setAuthEmail(undefined);
        setShowQuickLogin(true);
        addLog('success', 'Logged out cleanly (session cookies cleared).');
      } else {
        reportError('Logout Failed', res.error ?? 'Logout failed.');
      }
    } catch (err) {
      reportError('Logout Failed', err instanceof Error ? err.message : 'Logout failed.');
    } finally {
      setLogoutBusy(false);
    }
  };

  const handleInstantBook = async () => {
    if (!phoneValid) {
      reportError('Invalid Phone Number', 'Enter a valid BD phone (01[3-9]XXXXXXXX) or leave blank.');
      return;
    }
    if (!selectedShow || !seatPreview) {
      reportError('Cannot Lock & Checkout', 'Select a valid showtime and available seats first.');
      return;
    }
    if (activeHold && Date.parse(activeHold.expiresAt) > nowMs) {
      reportError(
        'Active Hold Exists',
        `Seats ${activeHold.seatIds.join(', ')} are currently locked. Release them before locking new seats.`
      );
      return;
    }
    setErrorAlert(null);
    setBookingBusy(true);
    addLog(
      'info',
      `Locking ${seatPreview.seatIds.join(', ')} (${formatBdt(seatPreview.totalPaisa)}) with 5x conflict retry...`
    );
    try {
      const res = await triggerBooking({
        showId: selectedShow.id,
        seatIds: seatPreview.seatIds,
        secondarySeatIds: prefs.secondarySeatIds,
        phone: trimmedPhone,
        paymentMethod: prefs.paymentMethod,
        autoClickPay: prefs.autoClickPay,
        forceDomMode: Boolean(prefs.forceDomMode || holdPolicy?.turnstileRequired),
        maxTotalPaisa: maxTotalPaisa > 0 ? maxTotalPaisa : undefined,
        requireConfirmBeforeCheckout: Boolean(seatPreview.requiresConfirmation),
        retryOptions: {
          count: prefs.seatCount,
          category: prefs.category,
          zone: prefs.zone,
          fallbackToAnyCategory: prefs.fallbackToAnyCategory,
          allowNonContiguous: prefs.allowNonContiguous,
          pricing: selectedShow.pricing,
        },
      });
      if (res.ok && res.hold) {
        const holdWithPrice = { ...res.hold, totalPaisa: res.hold.totalPaisa || seatPreview.totalPaisa };
        setActiveHold(holdWithPrice);
        if (res.requiresConfirmation) {
          setSplitConfirm({ hold: holdWithPrice, reason: seatPreview.reason });
          triggerLoudAlarm(
            'attention',
            `Split Seats Locked (${holdWithPrice.seatIds.join(', ')}) — Confirm Payment?`
          );
          addLog('warn', `Split seats locked (${holdWithPrice.seatIds.join(', ')}) — confirm to proceed.`);
        } else {
          triggerLoudAlarm('success', `Seats Locked (${res.hold.seatIds.join(', ')}) — Complete Payment!`);
          addLog('success', `Seats locked! Teleported to /checkout (${res.hold.seatIds.join(', ')}).`);
        }
      } else if (res.ok && res.checkoutNavigated) {
        addLog(
          'warn',
          `DOM Fallback active: ${res.domFallbackReason ?? 'Opening seat map in browser tab...'}`
        );
      } else {
        reportError('Lock & Checkout Failed', res.error ?? 'Booking failed.');
      }
    } catch (err) {
      reportError('Lock & Checkout Error', err instanceof Error ? err.message : 'Booking failed.');
    } finally {
      setBookingBusy(false);
    }
  };

  const handleReleaseHold = async () => {
    if (!activeHold) return;
    addLog('info', `Releasing seats ${activeHold.seatIds.join(', ')}...`);
    try {
      const res = await triggerReleaseHold({
        showId: activeHold.showId,
        ticketId: activeHold.ticketId,
        seatIds: activeHold.seatIds,
      });
      if (res.ok) {
        setErrorAlert(null);
        addLog('success', 'Seats released back to public pool.');
        setActiveHold(null);
        setSplitConfirm(null);
        setPaymentHandoff(null);
        dismissAlarm();
        if (prefs.showId) void refreshAvailability(prefs.showId);
        void refreshOrders();
      } else {
        reportError('Release Hold Failed', res.error ?? 'Could not release seats.');
      }
    } catch (err) {
      reportError(
        'Release Hold Failed',
        err instanceof Error ? err.message : 'Could not release seats.'
      );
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
        setErrorAlert(null);
        addLog('success', 'Switched to Card — redirecting to SSLCommerz with seat hold intact!');
      } else {
        reportError('Switch to Card Failed', res.error ?? 'Could not switch to Card.');
      }
    } catch (err) {
      reportError(
        'Switch to Card Failed',
        err instanceof Error ? err.message : 'Could not switch to Card.'
      );
    } finally {
      setSwitchingToCard(false);
    }
  };

  const handleRelockNext = async () => {
    if (!activeHold || !selectedShow) {
      reportError('No Active Hold', 'Lock seats first before re-locking next best seats.');
      return;
    }
    setRelockingNext(true);
    try {
      const rejected = new Set(activeHold.seatIds.map((s) => s.toUpperCase()));
      const rel = await triggerReleaseHold({
        showId: activeHold.showId,
        ticketId: activeHold.ticketId,
        seatIds: activeHold.seatIds,
      });
      if (!rel.ok) {
        reportError('Release Failed', rel.error ?? 'Could not release old seats.');
        return;
      }
      addLog('warn', `Seat released (${activeHold.seatIds.join(', ')}) — finding next best...`);
      setActiveHold(null);
      setPaymentHandoff(null);
      void clearPaymentHandoff();

      const freshAvail = await fetchShowAvailability(selectedShow.id);
      setAvailability(freshAvail);
      const remaining = freshAvail.seats.filter((s) => !rejected.has(s.seatId.toUpperCase()));
      const nextPick = selectOptimalSeats({
        seats: remaining,
        pricing: selectedShow.pricing,
        count: prefs.seatCount,
        category: prefs.category,
        zone: prefs.zone,
        fallbackToAnyCategory: prefs.fallbackToAnyCategory,
        allowNonContiguous: prefs.allowNonContiguous,
        allowSplitWithConfirm: !prefs.allowNonContiguous,
      });
      if (!nextPick || nextPick.seatIds.length === 0) {
        reportError('No Alternative Seats', 'Released old seats, but no other matching seats are open.');
        return;
      }
      const res = await triggerBooking({
        showId: selectedShow.id,
        seatIds: nextPick.seatIds,
        phone: trimmedPhone,
        paymentMethod: prefs.paymentMethod,
        autoClickPay: prefs.autoClickPay,
        forceDomMode: Boolean(prefs.forceDomMode || holdPolicy?.turnstileRequired),
        maxTotalPaisa: maxTotalPaisa > 0 ? maxTotalPaisa : undefined,
        retryOptions: {
          count: prefs.seatCount,
          category: prefs.category,
          zone: prefs.zone,
          fallbackToAnyCategory: prefs.fallbackToAnyCategory,
          allowNonContiguous: prefs.allowNonContiguous,
          pricing: selectedShow.pricing,
        },
      });
      if (res.ok && res.hold) {
        setActiveHold({ ...res.hold, totalPaisa: res.hold.totalPaisa || nextPick.totalPaisa });
        addLog('success', `Re-locked next best seats: ${res.hold.seatIds.join(', ')}`);
      }
    } catch (err) {
      reportError('Re-Lock Failed', err instanceof Error ? err.message : 'Could not re-lock seats.');
    } finally {
      setRelockingNext(false);
    }
  };

  const handleBenchmarkLead = async () => {
    setBenchmarkingLead(true);
    try {
      const res = await benchmarkKiCholeLatency();
      setPrefs((p) => ({ ...p, preFireLeadMs: res.recommendedLeadMs }));
      setBenchmarkSummary(`Avg ${res.avgMs}ms (jitter ${res.jitterMs}ms) → ${res.recommendedLeadMs}ms`);
      addLog('success', `Benchmarked latency: ${res.avgMs}ms → set ${res.recommendedLeadMs}ms lead.`);
    } catch (err) {
      reportError('Benchmark Failed', err instanceof Error ? err.message : 'Latency check failed.');
    } finally {
      setBenchmarkingLead(false);
    }
  };

  const handleReadinessCheck = async () => {
    setReadinessBusy(true);
    // This click also unlocks Chrome's AudioContext so the loud alarm can ring later
    playAlertChime('success', false);
    try {
      const res = await runReadinessCheck();
      if (!res.ok || !res.report) {
        reportError('Readiness Check Failed', res.error ?? 'No response from background.');
        return;
      }
      const items = [...res.report.items];
      const pushItem = (id: string, label: string, ok: boolean, detail: string) =>
        items.push({ id, label, ok, detail });
      pushItem(
        'movie',
        'Target movie / keyword',
        Boolean(prefs.movieId || prefs.titleKeyword?.trim()),
        prefs.movieId || prefs.titleKeyword?.trim() ? 'Set' : 'Pick a movie or keyword'
      );
      pushItem('branch', 'Branch', Boolean(prefs.venueId), prefs.venueId ? 'Set' : 'Pick a branch');
      pushItem(
        'seats',
        'Seat count',
        prefs.seatCount >= 1 && prefs.seatCount <= MAX_SEATS_PER_BOOKING,
        `${prefs.seatCount} seat(s)`
      );
      pushItem(
        'phone',
        'Checkout phone',
        phoneValid && trimmedPhone !== '',
        trimmedPhone === '' ? 'Empty — add a phone for auto-fill' : phoneValid ? 'Valid' : 'Invalid BD number'
      );
      pushItem(
        'cap',
        'Max price cap',
        true,
        prefs.maxTotalBdt > 0 ? `৳${prefs.maxTotalBdt}` : 'No cap'
      );
      pushItem('audio', 'Alarm audio', true, 'Unlocked by this click');
      const report: ReadinessReport = { ok: items.every((i) => i.ok), items };
      setReadiness(report);
      if (!report.ok) {
        const failed = items.filter((i) => !i.ok).map((i) => i.label).join(', ');
        reportError('Not Ready for Drop', `Fix: ${failed}`, { notify: false });
      } else {
        setErrorAlert(null);
        addLog('success', 'Readiness check passed — ready for drop.');
      }
    } catch (err) {
      reportError('Readiness Check Failed', err instanceof Error ? err.message : 'Unknown error');
    } finally {
      setReadinessBusy(false);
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
      reportError('Invalid Phone Number', 'Enter 01[3-9]XXXXXXXX or leave blank.');
      return;
    }
    try {
      const res = await startSniper(prefs);
      if (res.ok) {
        setErrorAlert(null);
        setScheduledTargetMs(null);
        setSniperActive(true);
        addLog(
          'success',
          prefs.burstMode
            ? 'Burst Drop Watcher active (2s poll + Keep-Awake ON)!'
            : 'Upcoming Drop Watcher active (10s poll + Keep-Awake ON)!'
        );
      } else {
        reportError('Drop Watcher Failed', res.error ?? 'Failed to start Drop Watcher.');
      }
    } catch (err) {
      reportError(
        'Drop Watcher Failed',
        err instanceof Error ? err.message : 'Failed to start Drop Watcher.'
      );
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
      reportError('Schedule Missing', 'Pick a target date & time to arm Scheduled Drop.');
      return;
    }
    const targetMs = Date.parse(prefs.scheduledLaunchAt);
    const serverNow = getServerNowMs();
    if (Number.isNaN(targetMs) || targetMs <= serverNow + 3000) {
      reportError('Invalid Schedule Time', 'Scheduled launch time must be in the future (server time).');
      return;
    }
    const prewarmSec = prefs.prewarmSeconds || 30;
    const leadMs = Math.max(0, Math.min(3000, Math.round(prefs.preFireLeadMs ?? 350)));
    setPendingScheduleConfirm({ targetMs, prewarmSec, leadMs });
  };

  const executeConfirmedSchedule = async () => {
    if (!pendingScheduleConfirm) return;
    const { targetMs, prewarmSec, leadMs } = pendingScheduleConfirm;
    setPendingScheduleConfirm(null);
    try {
      const res = await scheduleDrop(targetMs, serverOffsetMs, prewarmSec, {
        ...prefs,
        preFireLeadMs: leadMs,
      });
      if (res.ok && res.targetEpochMs) {
        setErrorAlert(null);
        setSniperActive(false);
        setScheduledTargetMs(res.targetEpochMs);
        addLog(
          'success',
          `Scheduled ${selectedMovie?.title.en ?? 'movie'} at ${new Date(res.targetEpochMs).toLocaleTimeString()} server time (pre-warm -${prewarmSec}s · Keep-Awake ON).`
        );
      } else {
        reportError('Schedule Failed', res.error ?? 'Could not schedule drop.');
      }
    } catch (err) {
      reportError('Schedule Failed', err instanceof Error ? err.message : 'Could not schedule drop.');
    }
  };

  const handleConfirmOwnerReceipt = async () => {
    await confirmOwnerReceipt(undefined, paymentHandoff?.txnId);
    setPaymentHandoff((prev) => (prev ? { ...prev, status: 'Settled' } : prev));
    dismissAlarm();
    playAlertChime('success');
    addLog('success', 'Owner-verified receipt confirmed! Order marked Confirmed Paid.');
    await refreshOrders();
  };

  const backupBranchCandidates = useMemo(
    () => venues.filter((v) => v.id !== prefs.venueId),
    [venues, prefs.venueId]
  );

  const hallsForBranch = useMemo(() => {
    const branchHalls = halls.filter((h) => !prefs.venueId || h.venueId === prefs.venueId);
    if (liveShowsOnSelectedDate.length === 0) return branchHalls;
    return [...branchHalls].sort((a, b) => {
      const aActive = (hallLiveStatsMap.get(a.id)?.countOnDate ?? 0) > 0 ? 0 : 1;
      const bActive = (hallLiveStatsMap.get(b.id)?.countOnDate ?? 0) > 0 ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return (a.name?.en ?? a.id).localeCompare(b.name?.en ?? b.id, undefined, { numeric: true });
    });
  }, [halls, prefs.venueId, liveShowsOnSelectedDate.length, hallLiveStatsMap]);

  const activeLiveHalls = useMemo(() => {
    if (liveShowsOnSelectedDate.length === 0) return [];
    return hallsForBranch.filter((h) => (hallLiveStatsMap.get(h.id)?.countOnDate ?? 0) > 0);
  }, [liveShowsOnSelectedDate.length, hallsForBranch, hallLiveStatsMap]);
  const suggestedActiveHall = activeLiveHalls[0] ?? null;

  return (
    <div className="mx-auto flex min-h-screen max-w-md flex-col bg-zinc-950 text-zinc-100">
      {/* Split-Seat Confirmation Popup Modal (when requested N seats aren't together, e.g. 3 + 3 separated) */}
      {splitConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Split Seats Before Payment"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-sm space-y-3 rounded-2xl border-2 border-amber-400 bg-zinc-950 p-4 shadow-2xl">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
              <div>
                <h3 className="text-sm font-bold text-white">
                  Split Seats Locked — Proceed to Payment?
                </h3>
                <p className="mt-1 text-xs text-zinc-300">
                  Seats aren&apos;t side-by-side, so we locked them before anyone else could grab
                  them:
                </p>
              </div>
            </div>

            <div className="rounded-xl border border-zinc-800 bg-zinc-900/90 p-3 text-xs">
              <p className="font-mono font-bold text-amber-300">
                Seats: {splitConfirm.hold.seatIds.join(', ')}
              </p>
              <p className="mt-1 font-mono text-emerald-300">
                Total: {formatBdt(splitConfirm.hold.totalPaisa)} · Hold:{' '}
                {formatCountdown(Date.parse(splitConfirm.hold.expiresAt), nowMs)}
              </p>
              <p className="mt-1 text-[11px] text-zinc-400">{splitConfirm.reason}</p>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => void handleReleaseHold()}
                className="rounded-xl border border-rose-500/50 bg-rose-950/60 px-3 py-2.5 text-xs font-bold text-rose-200 hover:bg-rose-900/70"
              >
                Release Seats
              </button>
              <button
                type="button"
                onClick={() => {
                  const hold = splitConfirm.hold;
                  setSplitConfirm(null);
                  dismissAlarm();
                  void proceedToCheckout({
                    phone: trimmedPhone,
                    paymentMethod: prefs.paymentMethod,
                    autoClickPay: prefs.autoClickPay,
                  });
                  addLog(
                    'success',
                    `Confirmed split seats (${hold.seatIds.join(', ')}) — opening /checkout.`
                  );
                }}
                className="rounded-xl bg-amber-400 px-3 py-2.5 text-xs font-bold text-zinc-950 hover:bg-amber-300"
              >
                Proceed to Payment
              </button>
            </div>
          </div>
        </div>
      )}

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
            <span
              data-testid="server-clock-pill"
              title={
                serverClockSynced
                  ? `SC Server Clock (offset ${serverOffsetMs >= 0 ? '+' : ''}${serverOffsetMs}ms)`
                  : 'Local Clock'
              }
              className="rounded-lg border border-amber-400/35 bg-zinc-900 px-1.5 py-1 font-mono text-[9.5px] font-semibold text-amber-300"
            >
              {serverClockSynced ? 'SC' : 'LOC'}{' '}
              {new Date(nowMs).toLocaleTimeString('en-US', {
                hour12: false,
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
              })}
            </span>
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
        {/* Visible Sticky Error Banner (always visible when any error occurs) */}
        {errorAlert && (
          <div
            role="alert"
            className="mt-2.5 flex items-start justify-between gap-2 rounded-xl border border-rose-500/70 bg-rose-950/90 px-3 py-2 text-xs text-rose-100 shadow-lg shadow-rose-950/50"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div className="min-w-0">
                <p className="font-bold text-rose-200">
                  {errorAlert.title}{' '}
                  <span className="font-mono text-[10px] font-normal text-rose-400">
                    ({errorAlert.timestamp})
                  </span>
                </p>
                <p className="break-words text-[11px] text-rose-100/90">{errorAlert.message}</p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setErrorAlert(null)}
              aria-label="Dismiss error"
              className="shrink-0 rounded-md p-1 text-rose-300 hover:bg-rose-900/60 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}
      </header>

      {/* Top Notification Center (Triggered, Locked, Released, Re-Locked) */}
      {notifications.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          data-testid="top-notification-center"
          className="space-y-1.5 px-4 pt-2.5"
        >
          {notifications.map((n) => (
            <div
              key={n.id}
              className={`flex items-start justify-between gap-2 rounded-xl border px-3 py-2 text-[11px] shadow-md ${
                n.level === 'success'
                  ? 'border-emerald-500/45 bg-emerald-950/85 text-emerald-100'
                  : 'border-amber-400/45 bg-amber-950/85 text-amber-100'
              }`}
            >
              <div className="min-w-0 flex-1">
                <span className="mr-1.5 font-mono text-[9.5px] opacity-70">{n.time}</span>
                <span className="font-medium">{n.message}</span>
              </div>
              <button
                type="button"
                aria-label="Dismiss notification"
                onClick={() => setNotifications((prev) => prev.filter((x) => x.id !== n.id))}
                className="shrink-0 opacity-75 hover:opacity-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Schedule Confirmation Summary Modal */}
      {pendingScheduleConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          data-testid="schedule-confirm-modal"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
        >
          <div className="w-full max-w-sm space-y-3 rounded-2xl border border-amber-400/50 bg-zinc-950 p-4 shadow-2xl">
            <h3 className="text-sm font-bold text-white">Confirm Scheduled Drop</h3>
            <dl className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-900/70 p-2.5 text-[11px]">
              <div className="flex justify-between gap-2">
                <dt className="text-zinc-400">Movie:</dt>
                <dd className="truncate font-semibold text-white">
                  {selectedMovie?.title.en ?? (prefs.titleKeyword || 'Selected Movie')}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-zinc-400">Branch / Hall:</dt>
                <dd className="truncate font-semibold text-zinc-200">
                  {currentVenue?.shortCode ?? 'Branch'} ·{' '}
                  {activeHall?.name?.en ?? 'Any Hall'}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-zinc-400">Seats &amp; Format:</dt>
                <dd className="font-semibold text-amber-300">
                  {prefs.seatCount}x {prefs.category} · {prefs.preferredFormat.toUpperCase()}
                </dd>
              </div>
              <div className="flex justify-between gap-2">
                <dt className="text-zinc-400">Launch (SC Time):</dt>
                <dd className="font-mono text-sky-300">
                  {new Date(pendingScheduleConfirm.targetMs).toLocaleString()} (-
                  {pendingScheduleConfirm.leadMs}ms)
                </dd>
              </div>
            </dl>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setPendingScheduleConfirm(null)}
                className="rounded-xl border border-zinc-700 bg-zinc-900 py-2 text-xs font-semibold text-zinc-200 hover:bg-zinc-800"
              >
                Back
              </button>
              <button
                type="button"
                data-testid="confirm-schedule-btn"
                onClick={() => void executeConfirmedSchedule()}
                className="rounded-xl bg-amber-400 py-2 text-xs font-bold text-zinc-950 hover:bg-amber-300"
              >
                Confirm &amp; Arm
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Sequential 6-Step Flow */}
      <main className="flex-1 space-y-4 p-4 pb-28">
        {catalogError && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 p-3 text-xs text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
            <div>{catalogError}</div>
          </div>
        )}

        {/* STEP 1 — Branch & Movie */}
        <section
          data-step="1"
          className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
        >
          <div className="flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
              <MapPin className="h-3.5 w-3.5 text-rose-400" /> 1. Branch &amp; Movie
            </h2>
            <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] font-medium text-zinc-400">
              {shows.length} live shows
            </span>
          </div>

          {/* 1A. Primary Branch + Backup Branches (First!) */}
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
                  hallFilter: '',
                  showId: '',
                  manualSeatIds: [],
                  secondarySeatIds: [],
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

          {/* 1B. Movie (Grouped by selected branch!) */}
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
        </section>

        {/* STEP 2 — Date, Format & Showtime */}
        <section
          data-step="2"
          className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
        >
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            <Calendar className="h-3.5 w-3.5 text-amber-400" /> 2. Date, Format & Showtime
          </h2>

          {/* Date Pills + Custom Future Target Date (e.g. 5+ days from now) */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-zinc-300">Date</span>
              {prefs.date && (
                <button
                  type="button"
                  onClick={() =>
                    setPrefs((p) => ({ ...p, date: '', showId: '', manualSeatIds: [] }))
                  }
                  className="text-[10px] font-medium text-amber-400 hover:text-amber-300"
                >
                  Any Date
                </button>
              )}
            </div>
            {availableDates.length > 0 && (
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

            <div className="flex items-center gap-2 pt-0.5">
              <label htmlFor="custom-target-date" className="shrink-0 text-[10px] text-zinc-400">
                Future Date:
              </label>
              <input
                id="custom-target-date"
                type="date"
                value={prefs.date}
                onChange={(e) =>
                  setPrefs((p) => ({ ...p, date: e.target.value, showId: '', manualSeatIds: [] }))
                }
                className="min-w-0 flex-1 rounded-lg border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-100 outline-none focus:border-amber-400"
              />
            </div>

            {availableDates.length === 0 && otherBranchesForMovie.length > 0 && (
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
                          hallFilter: '',
                          showId: '',
                          manualSeatIds: [],
                          secondarySeatIds: [],
                        }))
                      }
                      className="rounded-md border border-amber-400/50 bg-amber-400/10 px-2 py-1 font-mono text-[10px] font-semibold text-amber-300 hover:bg-amber-400/20"
                    >
                      [{venue.shortCode}] ({count} shows)
                    </button>
                  ))}
                </div>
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
                onChange={(e) => {
                  const nextWindow = e.target.value as TimeWindow;
                  setPrefs((p) => ({
                    ...p,
                    timeWindow: nextWindow,
                    timeRangeStart: p.timeRangeStart || '14:00',
                    timeRangeEnd: p.timeRangeEnd || '21:00',
                    showId: '',
                    manualSeatIds: [],
                  }));
                }}
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="any">Any Time</option>
                <option value="morning">Morning (&lt;12 PM)</option>
                <option value="afternoon">Afternoon (12–5 PM)</option>
                <option value="evening">Evening (5 PM+)</option>
                <option value="custom">Custom Range (From – To)</option>
              </select>
            </div>
          </div>

          {prefs.timeWindow === 'custom' && (
            <div className="space-y-2 rounded-xl border border-amber-500/30 bg-zinc-950/70 p-2.5">
              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label htmlFor="time-range-start" className="text-[11px] font-medium text-zinc-300">
                    From Time
                  </label>
                  <input
                    id="time-range-start"
                    type="time"
                    value={prefs.timeRangeStart ?? ''}
                    onChange={(e) =>
                      setPrefs((p) => ({
                        ...p,
                        timeRangeStart: e.target.value,
                        showId: '',
                        manualSeatIds: [],
                      }))
                    }
                    className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-amber-400"
                  />
                </div>
                <div className="space-y-1">
                  <label htmlFor="time-range-end" className="text-[11px] font-medium text-zinc-300">
                    To Time
                  </label>
                  <input
                    id="time-range-end"
                    type="time"
                    value={prefs.timeRangeEnd ?? ''}
                    onChange={(e) =>
                      setPrefs((p) => ({
                        ...p,
                        timeRangeEnd: e.target.value,
                        showId: '',
                        manualSeatIds: [],
                      }))
                    }
                    className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-amber-400"
                  />
                </div>
              </div>
              <p className="text-[10px] text-amber-300/90">
                Active range:{' '}
                {prefs.timeRangeStart ? formatShowTime12h(prefs.timeRangeStart) : 'Any'} –{' '}
                {prefs.timeRangeEnd ? formatShowTime12h(prefs.timeRangeEnd) : 'Any'} ·{' '}
                {showsForDate.length} matching show(s)
              </p>
            </div>
          )}

          {/* Upcoming-release options: title keyword, date mode, ranked formats */}
          <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-2.5">
            <p className="text-[10px] font-semibold tracking-wide text-amber-300 uppercase">
              Upcoming Release Options
            </p>
            <div className="space-y-1">
              <label htmlFor="title-keyword" className="text-[11px] text-zinc-300">
                Title keyword (fallback if selected movie has no shows)
              </label>
              <input
                id="title-keyword"
                type="text"
                placeholder="e.g. Avengers, Dune"
                value={prefs.titleKeyword ?? ''}
                onChange={(e) => setPrefs((p) => ({ ...p, titleKeyword: e.target.value }))}
                className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor="date-mode" className="text-[11px] text-zinc-300">
                Date targeting
              </label>
              <select
                id="date-mode"
                value={prefs.dateMode ?? 'exact'}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    dateMode: e.target.value as 'exact' | 'any-open' | 'weekend',
                  }))
                }
                className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="exact">Exact selected date</option>
                <option value="any-open">Any open date</option>
                <option value="weekend">Weekend only (Fri/Sat)</option>
              </select>
            </div>
            <div className="space-y-1">
              <p className="text-[11px] text-zinc-300">
                Format priority (tap in order):{' '}
                <span className="font-mono text-amber-300">
                  {(prefs.formatPriority ?? []).length > 0
                    ? (prefs.formatPriority ?? []).join(' → ')
                    : 'none'}
                </span>
              </p>
              <div className="flex flex-wrap gap-1.5">
                {['IMAX', 'ATMOS', '3D', '2D'].map((f) => {
                  const idx = (prefs.formatPriority ?? []).indexOf(f);
                  return (
                    <button
                      key={f}
                      type="button"
                      aria-pressed={idx >= 0}
                      onClick={() =>
                        setPrefs((p) => {
                          const cur = p.formatPriority ?? [];
                          return {
                            ...p,
                            formatPriority: cur.includes(f)
                              ? cur.filter((x) => x !== f)
                              : [...cur, f],
                          };
                        })
                      }
                      className={`rounded-md border px-2 py-1 font-mono text-[10px] font-semibold ${
                        idx >= 0
                          ? 'border-amber-400 bg-amber-400/20 text-amber-200'
                          : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      {idx >= 0 ? `${idx + 1}. ` : ''}
                      {f}
                    </button>
                  );
                })}
                {(prefs.formatPriority ?? []).length > 0 && (
                  <button
                    type="button"
                    onClick={() => setPrefs((p) => ({ ...p, formatPriority: [] }))}
                    className="rounded-md px-2 py-1 text-[10px] text-zinc-500 hover:text-rose-300"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* Quick "Playing in:" Hall Pills on Live Dates */}
          {activeLiveHalls.length > 0 && (
            <div
              data-testid="active-halls-pills"
              className="flex flex-wrap items-center gap-1 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-2.5 py-1.5"
            >
              <span className="text-[10px] font-semibold text-zinc-400">Playing in:</span>
              <button
                type="button"
                onClick={() =>
                  setPrefs((p) => ({ ...p, hallFilter: '', showId: '', manualSeatIds: [] }))
                }
                className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                  !prefs.hallFilter
                    ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                    : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                }`}
              >
                All ({liveShowsOnSelectedDate.length})
              </button>
              {activeLiveHalls.map((h) => {
                const st = hallLiveStatsMap.get(h.id);
                const active = prefs.hallFilter === h.id;
                return (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() =>
                      setPrefs((p) => ({ ...p, hallFilter: h.id, showId: '', manualSeatIds: [] }))
                    }
                    className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold transition ${
                      active
                        ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                        : 'border-emerald-500/35 bg-emerald-950/30 text-emerald-200 hover:border-amber-400'
                    }`}
                  >
                    {h.name?.en ?? h.id}
                    {st?.formatsOnDate.length ? ` · ${st.formatsOnDate.join('/')}` : ''} (
                    {st?.countOnDate ?? 0})
                  </button>
                );
              })}
            </div>
          )}

          {/* Hall Filter + Showtime Dropdown */}
          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-1 space-y-1">
              <label htmlFor="hall-filter-select" className="text-xs font-medium text-zinc-300">
                Hall ({hallsForBranch.length})
              </label>
              <select
                id="hall-filter-select"
                value={prefs.hallFilter}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    hallFilter: e.target.value,
                    showId: '',
                    manualSeatIds: [],
                  }))
                }
                className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-2 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
              >
                <option value="">Any Hall</option>
                {hallsForBranch.map((h) => {
                  const st = hallLiveStatsMap.get(h.id);
                  const statusTag =
                    liveShowsOnSelectedDate.length > 0
                      ? st && st.countOnDate > 0
                        ? ` · ${st.formatsOnDate.join('/')} (${st.countOnDate})`
                        : ' · 0 shows'
                      : st && st.countAnyDate > 0
                        ? ' · Playing'
                        : '';
                  return (
                    <option key={h.id} value={h.id}>
                      {(h.name?.en ?? h.id.slice(0, 8)) + statusTag}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="col-span-2 space-y-1">
              <div className="flex items-center justify-between gap-1.5">
                <label
                  htmlFor="showtime-select"
                  className="flex items-center gap-1.5 text-xs font-medium text-zinc-300"
                >
                  <Clock className="h-3.5 w-3.5 text-amber-400" /> Showtime
                </label>
                {holdPolicy && (
                  <span
                    data-testid="hold-policy-badge"
                    className={`rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-bold ${
                      holdPolicy.turnstileRequired
                        ? 'border-amber-400/50 bg-amber-400/15 text-amber-200'
                        : 'border-emerald-500/40 bg-emerald-500/15 text-emerald-200'
                    }`}
                  >
                    {holdPolicy.turnstileRequired ? '🛡️ Turnstile' : '⚡ Instant API'}
                  </span>
                )}
              </div>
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
          </div>

          {hasLiveFilterMismatch && (
            <div
              data-testid="hall-mismatch-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/45 bg-amber-950/30 px-2.5 py-2 text-[11px] text-amber-200"
            >
              <span>Selected hall/filters have 0 shows on this date.</span>
              {suggestedActiveHall && (
                <button
                  type="button"
                  data-testid="switch-active-hall-btn"
                  onClick={() =>
                    setPrefs((p) => ({
                      ...p,
                      hallFilter: suggestedActiveHall.id,
                      preferredFormat: 'any',
                      timeWindow: 'any',
                      showId: '',
                    }))
                  }
                  className="rounded-lg bg-amber-400 px-2 py-1 text-[10px] font-bold text-zinc-950 hover:bg-amber-300"
                >
                  Switch to {suggestedActiveHall.name?.en ?? 'Active Hall'}
                </button>
              )}
            </div>
          )}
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

          {showSeatMap && effectiveMapShow && (
            <MiniSeatMap
              seats={displaySeats}
              pricing={effectiveMapShow.pricing}
              selectedCategory={prefs.category}
              manualSeatIds={prefs.manualSeatIds}
              secondarySeatIds={prefs.secondarySeatIds ?? []}
              activeChoiceTab={activeChoiceTab}
              onChangeChoiceTab={setActiveChoiceTab}
              seatCount={prefs.seatCount}
              autoPreviewSeatIds={seatPreview?.seatIds ?? []}
              onToggleSeat={handleToggleManualSeat}
              onClearManual={() =>
                setPrefs((p) => ({ ...p, manualSeatIds: [], secondarySeatIds: [], seatCount: 1 }))
              }
              onRefresh={() => void refreshAvailability(effectiveMapShow.id)}
              autoRefresh={seatMapAutoRefresh}
              onToggleAutoRefresh={setSeatMapAutoRefresh}
              loading={loadingSeats}
              orientation={availability?.orientation}
              aisleLayout={availability?.aisleLayout}
              sectionBands={availability?.sectionBands}
              hallTier={activeHall?.tier ?? activeHall?.hallType}
              isBlueprintMode={isBlueprintMap}
              blueprintHallLabel={activeHall?.name?.en}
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
            <label className="flex items-center justify-between rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-300">
              <span>Allow Split Seats without confirmation popup</span>
              <input
                id="allow-split-seats"
                type="checkbox"
                checked={prefs.allowNonContiguous}
                onChange={(e) =>
                  setPrefs((p) => ({ ...p, allowNonContiguous: e.target.checked }))
                }
                className="h-3.5 w-3.5 accent-amber-400"
              />
            </label>
            <label className="flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-[11px] text-amber-200">
              <span>Force DOM Mode (auto-falls back on API fail anyway)</span>
              <input
                id="force-dom-mode"
                type="checkbox"
                checked={Boolean(prefs.forceDomMode)}
                onChange={(e) =>
                  setPrefs((p) => ({ ...p, forceDomMode: e.target.checked }))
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

          <div className="grid grid-cols-3 gap-2">
            <div className="col-span-2 space-y-1">
              <label htmlFor="checkout-phone" className="text-xs font-medium text-zinc-300">
                SMS Phone <span className="text-[10px] text-zinc-500">(Optional)</span>
              </label>
              <input
                id="checkout-phone"
                type="tel"
                placeholder="017XXXXXXXX"
                value={prefs.phone}
                onChange={(e) => setPrefs((p) => ({ ...p, phone: e.target.value }))}
                className={`w-full rounded-xl border bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none transition ${
                  trimmedPhone && !phoneValid
                    ? 'border-rose-500 focus:ring-2 focus:ring-rose-500/20'
                    : 'border-zinc-700/80 focus:border-amber-400'
                }`}
              />
            </div>

            <div className="col-span-1 space-y-1">
              <label htmlFor="max-total-bdt" className="text-xs font-medium text-zinc-300">
                Max Total ৳
              </label>
              <input
                id="max-total-bdt"
                type="number"
                min={0}
                step={100}
                placeholder="0=any"
                value={prefs.maxTotalBdt}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    maxTotalBdt: Math.max(0, Number.parseInt(e.target.value || '0', 10)),
                  }))
                }
                className={`w-full rounded-xl border bg-zinc-950 px-2.5 py-2 font-mono text-xs text-zinc-100 outline-none ${
                  !withinPriceCap
                    ? 'border-rose-500 text-rose-300'
                    : 'border-zinc-700/80 focus:border-amber-400'
                }`}
              />
            </div>
          </div>

          {!withinPriceCap && seatPreview && (
            <p className="text-[11px] text-rose-400">
              Total ({formatBdt(seatPreview.totalPaisa)}) exceeds Max Total ৳{prefs.maxTotalBdt}.
            </p>
          )}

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

        {/* STEP 5 — Payment Handoff (Auto-Scrolls on Arrival) */}
        <div ref={paymentSectionRef} data-step="5" className="space-y-3">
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
              handoff={(() => {
                const holdShowId = paymentHandoff.showId ?? activeHold?.showId;
                const matchedShow =
                  (holdShowId ? shows.find((s) => s.id === holdShowId) : null) ?? selectedShow;
                const matchedMovie = matchedShow
                  ? movies.find((m) => m.id === matchedShow.movieId)
                  : selectedMovie;
                const matchedVenue = matchedShow
                  ? venues.find((v) => v.id === matchedShow.venueId)
                  : venues.find((v) => v.id === prefs.venueId);
                const matchedHall = matchedShow
                  ? halls.find((h) => h.id === matchedShow.hallId)
                  : null;
                const actualSeatIds = paymentHandoff.seatIds?.length
                  ? paymentHandoff.seatIds
                  : activeHold?.seatIds;
                const fallbackChanges: string[] = [...(paymentHandoff.fallbackChanges ?? [])];

                if (prefs.venueId && matchedShow && matchedShow.venueId !== prefs.venueId) {
                  const prefVenue = venues.find((v) => v.id === prefs.venueId);
                  fallbackChanges.push(
                    `Branch: ${prefVenue?.shortCode ?? prefVenue?.name?.en ?? 'Preferred'} → ${
                      matchedVenue?.name?.en ?? matchedVenue?.shortCode ?? 'Other'
                    }`
                  );
                }
                if (prefs.hallFilter && matchedShow && matchedShow.hallId !== prefs.hallFilter) {
                  const prefHall = halls.find((h) => h.id === prefs.hallFilter);
                  // Only flag hall mismatch if prefHall belongs to the same preferred venue
                  if (!prefHall || !prefs.venueId || prefHall.venueId === prefs.venueId) {
                    fallbackChanges.push(
                      `Hall: ${prefHall?.name?.en ?? 'Preferred'} → ${matchedHall?.name?.en ?? 'Other Hall'}`
                    );
                  }
                }
                if (prefs.manualSeatIds.length > 0 && actualSeatIds && actualSeatIds.length > 0) {
                  const prefSet = new Set(prefs.manualSeatIds.map((s) => s.toUpperCase()));
                  const sameSeats =
                    actualSeatIds.length === prefSet.size &&
                    actualSeatIds.every((s) => prefSet.has(s.toUpperCase()));
                  if (!sameSeats) {
                    fallbackChanges.push(
                      `Seats: ${prefs.manualSeatIds.join(', ')} → ${actualSeatIds.join(', ')}`
                    );
                  }
                }
                if (prefs.date && matchedShow && matchedShow.date !== prefs.date) {
                  fallbackChanges.push(`Date: ${prefs.date} → ${matchedShow.date}`);
                }

                return {
                  ...paymentHandoff,
                  seatIds: actualSeatIds,
                  amountPaisa: paymentHandoff.amountPaisa || activeHold?.totalPaisa || undefined,
                  seatCategory:
                    paymentHandoff.seatCategory ??
                    (prefs.category && prefs.category !== 'any' ? prefs.category : undefined),
                  movieTitle:
                    paymentHandoff.movieTitle ??
                    matchedMovie?.title?.en ??
                    matchedMovie?.title?.bn,
                  venueName:
                    matchedVenue?.name?.en ??
                    matchedVenue?.shortCode ??
                    paymentHandoff.venueName,
                  hallName:
                    matchedHall?.name?.en ?? matchedHall?.name?.bn ?? paymentHandoff.hallName,
                  format: paymentHandoff.format ?? matchedShow?.format,
                  showDate: paymentHandoff.showDate ?? matchedShow?.date ?? prefs.date,
                  showTime: paymentHandoff.showTime ?? matchedShow?.time,
                  fallbackChanges: fallbackChanges.length > 0 ? fallbackChanges : undefined,
                };
              })()}
              nowMs={nowMs}
              switchingToCard={switchingToCard}
              relocking={relockingNext}
              onFocusTab={() => void focusTab(paymentHandoff.tabId, paymentHandoff.url)}
              onSwitchToCard={() => void handleSwitchQrToCard()}
              onRelockNext={() => void handleRelockNext()}
              onConfirmOwnerReceipt={() => void handleConfirmOwnerReceipt()}
              onDismiss={() => {
                setPaymentHandoff(null);
                void clearPaymentHandoff();
              }}
            />
          ) : (
            <section className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 p-3 text-center">
              <p className="text-[11px] font-medium text-zinc-400">
                5. Payment QR / Link will appear right here once seats lock &amp; checkout initiates.
              </p>
            </section>
          )}
        </div>

        {/* Pre-Confirm Summary — right before Step 6 Auto-Book Mode */}
        {(() => {
          const summaryVenue =
            venues.find((v) => v.id === (selectedShow?.venueId ?? prefs.venueId)) ?? null;
          const summaryHall = selectedShow
            ? halls.find((h) => h.id === selectedShow.hallId) ?? null
            : null;
          const summarySeats =
            seatPreview?.seatIds && seatPreview.seatIds.length > 0
              ? seatPreview.seatIds
              : prefs.manualSeatIds;
          const summaryTitle =
            selectedMovie?.title?.en ??
            selectedMovie?.title?.bn ??
            (prefs.titleKeyword ? `Keyword: ${prefs.titleKeyword}` : 'Not selected');

          return (
            <section
              data-testid="pre-confirm-summary"
              className="space-y-2.5 rounded-2xl border border-amber-400/40 bg-zinc-900/85 p-3.5 shadow-md"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-xs font-bold tracking-wide text-amber-300 uppercase">
                  <Ticket className="h-4 w-4 text-amber-400" /> Review Before Start
                </h2>
                <span className="rounded-full border border-zinc-700 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] font-semibold text-zinc-300">
                  {prefs.paymentMethod === 'sslcommerz-banglaqr' ? 'Bangla QR' : 'Card / SSLCommerz'}
                </span>
              </div>

              <div className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-950/80 p-3 text-xs">
                <div className="flex items-start justify-between gap-2">
                  <span className="text-zinc-400">Movie</span>
                  <span className="text-right text-sm font-bold text-white">{summaryTitle}</span>
                </div>
                <div className="flex items-start justify-between gap-2">
                  <span className="text-zinc-400">Branch</span>
                  <span className="text-right font-medium text-zinc-100">
                    {summaryVenue?.name?.en ?? summaryVenue?.shortCode ?? 'Any Branch'}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-2">
                  <span className="text-zinc-400">Show</span>
                  <span className="text-right font-mono text-zinc-200">
                    {selectedShow
                      ? `${selectedShow.date} · ${formatShowTime12h(selectedShow.time)}${
                          summaryHall?.name?.en ? ` · ${summaryHall.name.en}` : ''
                        } · ${selectedShow.format}`
                      : `${prefs.date || 'Next available'} · ${prefs.timeWindow.toUpperCase()}`}
                  </span>
                </div>
                <div className="flex items-start justify-between gap-2">
                  <span className="text-zinc-400">Phone</span>
                  <span className="font-mono text-zinc-200">{trimmedPhone || 'Not set'}</span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2">
                  <div className="space-y-1">
                    <p className="font-mono text-[11px] font-semibold uppercase text-amber-300">
                      Seats ({prefs.seatCount} × {prefs.category === 'any' ? 'Any' : prefs.category} ·{' '}
                      {prefs.zone})
                    </p>
                    {summarySeats.length > 0 ? (
                      <div className="flex flex-wrap gap-1.5">
                        {summarySeats.map((seat) => (
                          <span
                            key={seat}
                            className="rounded-md border border-amber-400/50 bg-amber-400/15 px-2 py-0.5 font-mono text-sm font-extrabold text-amber-100"
                          >
                            {seat}
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="text-xs text-zinc-400">Auto-select best seats on drop</p>
                    )}
                  </div>

                  <div className="text-right">
                    <p className="font-mono text-[10px] uppercase text-zinc-400">Est. Total</p>
                    <p className="font-mono text-lg font-extrabold text-amber-300">
                      {seatPreview?.totalPaisa ? formatBdt(seatPreview.totalPaisa) : 'TBD'}
                    </p>
                  </div>
                </div>
              </div>
            </section>
          );
        })()}

        {/* STEP 6 (At Bottom, right above CTA) — Auto-Book Mode: Start Now vs Schedule Later */}
        <section
          data-step="6"
          className="space-y-3 rounded-2xl border border-amber-500/30 bg-zinc-900/60 p-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-amber-300 uppercase">
              <Timer className="h-3.5 w-3.5 text-amber-400" /> 6. Auto-Book Mode
            </h2>
            <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-semibold text-rose-300">
              <Flame className="h-3 w-3" /> 5x 409 Retry
            </span>
          </div>

          <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-2.5">
            <button
              type="button"
              onClick={() => void handleReadinessCheck()}
              disabled={readinessBusy}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-900/50 disabled:opacity-50"
            >
              {readinessBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5" />
              )}
              Check Readiness
            </button>
            {readiness && (
              <ul className="space-y-1 text-[11px]">
                {readiness.items.map((it) => (
                  <li key={it.id} className={it.ok ? 'text-emerald-300' : 'text-rose-300'}>
                    {it.ok ? '✓' : '✗'} {it.label}: <span className="text-zinc-300">{it.detail}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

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

              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="pre-fire-lead-input" className="text-[11px] font-medium text-zinc-300">
                    Server-Time Pre-Fire Lead (ms)
                  </label>
                  <div className="flex items-center gap-1">
                    <input
                      id="pre-fire-lead-input"
                      data-testid="pre-fire-lead-input"
                      type="number"
                      min={0}
                      max={3000}
                      step={50}
                      disabled={Boolean(scheduledTargetMs)}
                      value={prefs.preFireLeadMs ?? 350}
                      onChange={(e) =>
                        setPrefs((p) => ({
                          ...p,
                          preFireLeadMs: Math.max(0, Math.min(3000, Number(e.target.value) || 0)),
                        }))
                      }
                      className="w-16 rounded-lg border border-sky-500/40 bg-zinc-950 px-1.5 py-1 font-mono text-[11px] text-sky-200 outline-none focus:border-amber-400"
                    />
                    <button
                      type="button"
                      data-testid="benchmark-lead-btn"
                      disabled={benchmarkingLead || Boolean(scheduledTargetMs)}
                      onClick={() => void handleBenchmarkLead()}
                      className="rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-2 py-1 font-mono text-[10px] font-semibold text-emerald-200 hover:bg-emerald-900/50 disabled:opacity-50"
                    >
                      {benchmarkingLead ? '...' : 'Measure'}
                    </button>
                  </div>
                </div>
                {benchmarkSummary && (
                  <p data-testid="benchmark-summary" className="font-mono text-[9.5px] text-emerald-300">
                    {benchmarkSummary}
                  </p>
                )}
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

        {/* Collapsible Activity & Redacted Persistent Audit History (FR-10) */}
        <section className="rounded-2xl border border-zinc-800/90 bg-zinc-900/40">
          <div className="flex items-center justify-between px-3.5 py-2.5">
            <button
              type="button"
              onClick={() => {
                setShowLogs((v) => !v);
                void refreshOrders();
              }}
              className="flex flex-1 items-center justify-between text-xs font-medium text-zinc-300"
            >
              <span className="flex items-center gap-1.5">
                <Terminal className="h-3.5 w-3.5 text-zinc-400" /> Redacted Audit &amp; Log (
                {auditHistory.length + logs.length})
              </span>
              {showLogs ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
            </button>
            {auditHistory.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  void clearAuditHistory().then(() => setAuditHistory([]));
                }}
                title="Clear persisted audit history"
                className="ml-2 text-[10px] text-zinc-500 hover:text-rose-400"
              >
                Clear
              </button>
            )}
          </div>
          {showLogs && (
            <div className="max-h-48 space-y-1 overflow-y-auto border-t border-zinc-800/80 px-3 py-2 font-mono text-[10px]">
              {auditHistory.length === 0 && logs.length === 0 ? (
                <p className="text-zinc-500">No audit events yet.</p>
              ) : (
                <>
                  {auditHistory.map((a) => (
                    <div key={a.id} className="flex gap-2">
                      <span className="shrink-0 text-zinc-500">
                        {new Date(a.timestamp).toLocaleTimeString('en-US', { hour12: false })}
                      </span>
                      <span className="shrink-0 text-amber-400/80">[{a.action}]</span>
                      <span
                        className={
                          a.level === 'error'
                            ? 'text-rose-400'
                            : a.level === 'success'
                              ? 'text-emerald-400'
                              : a.level === 'warn'
                                ? 'text-amber-300'
                                : 'text-zinc-300'
                        }
                      >
                        {a.message}
                      </span>
                    </div>
                  ))}
                  {logs.map((entry) => (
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
                  ))}
                </>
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
              disabled={bookingBusy}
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
