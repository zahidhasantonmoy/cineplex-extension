import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Armchair,
  ArrowUpRight,
  Calendar,
  CheckCircle2,
  Clock,
  CreditCard,
  Film,
  LayoutDashboard,
  LogOut,
  MapPin,
  QrCode,
  RefreshCw,
  Rocket,
  Settings as SettingsIcon,
  ShieldCheck,
  Sparkles,
  Ticket,
  Timer,
  AlertTriangle,
} from 'lucide-react';
import { SettingsPage, useSettings } from '@/modules/settings';
import { AuditLogPanel, TasksPanel, useTasks } from '@/modules/tasks';
import { ApiClientError, apiFetch } from '@/shared/api-client/client';
import { ErrorCenter } from '@/shared/components/ErrorCenter';
import { NotificationCenter } from '@/shared/components/NotificationCenter';
import type {
  AppErrorEvent,
  AppNotificationEvent,
  AuthSessionState,
  AvailabilityResponse,
  BookingTask,
  Hall,
  HallSeatMap,
  Movie,
  PaymentMethod,
  ReadinessReport,
  SeatZone,
  ShowFormat,
  Showtime,
  TimeWindow,
  Venue,
} from '@/shared/types';
import {
  formatBdt,
  formatDateLabel,
  formatShowTime12h,
  isShowBookable,
  matchesTimeWindow,
} from '@/shared/utils/formatters';
import { MiniSeatMap } from '../../components/MiniSeatMap';
import { DualPaymentDeck } from '../../components/DualPaymentDeck';
import {
  ScheduleConfirmModal,
  type ScheduleSummaryData,
} from '../../components/ScheduleConfirmModal';

interface DashboardPageProps {
  initialTab?: 'dashboard' | 'settings';
  username?: string;
  onLogout: () => Promise<void>;
  onSessionExpired: () => void;
  onNavigate: (path: string) => void;
}

function toDatetimeLocalValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function DashboardPage({
  initialTab = 'dashboard',
  username,
  onLogout,
  onSessionExpired,
  onNavigate,
}: DashboardPageProps) {
  const [activeTab, setActiveTab] = useState<'dashboard' | 'settings'>(initialTab);
  const [errors, setErrors] = useState<AppErrorEvent[]>([]);
  const [notifications, setNotifications] = useState<AppNotificationEvent[]>([]);

  const pushNotification = useCallback((note: AppNotificationEvent) => {
    setNotifications((prev) => [note, ...prev.filter((n) => n.id !== note.id)].slice(0, 5));
    window.setTimeout(() => {
      setNotifications((prev) => prev.filter((n) => n.id !== note.id));
    }, 9000);
  }, []);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  const switchTab = useCallback(
    (tab: 'dashboard' | 'settings') => {
      setActiveTab(tab);
      onNavigate(tab === 'settings' ? '/settings' : '/');
    },
    [onNavigate]
  );

  const pushError = useCallback((errEv: AppErrorEvent) => {
    setErrors((prev) => [errEv, ...prev].slice(0, 10));
  }, []);

  const reportClientError = useCallback(
    (source: string, err: unknown) => {
      if (err instanceof ApiClientError) {
        if (err.code === 'APP_LOGIN_REQUIRED' || err.status === 401) {
          onSessionExpired();
          return;
        }
        pushError({
          id: crypto.randomUUID(),
          source,
          code: err.code,
          error: err.message,
          detail: err.detail,
          timestamp: new Date().toISOString(),
        });
      } else {
        const msg = err instanceof Error ? err.message : 'Unexpected error';
        pushError({
          id: crypto.randomUUID(),
          source,
          code: 'CLIENT_ERROR',
          error: msg,
          detail: msg,
          timestamp: new Date().toISOString(),
        });
      }
    },
    [onSessionExpired, pushError]
  );

  const {
    settings,
    setSettings,
    savingAuth,
    startingBrowserLogin,
    savingDefaults,
    testingTelegram,
    message: settingsMsg,
    saveSessionToken,
    saveBackupSession,
    startBrowserLogin,
    saveDefaults,
    testTelegram,
  } = useSettings(pushError);

  const handleAuthUpdated = useCallback(
    (auth: AuthSessionState) => {
      setSettings((prev) => (prev ? { ...prev, auth } : prev));
    },
    [setSettings]
  );

  const {
    tasks,
    logs,
    activeHandoff,
    activeBackupHandoff,
    activeBackupReason,
    setActiveHandoff,
    setActiveBackupHandoff,
    createTask,
    runTaskNow,
    toggleTaskStatus,
    releaseHold,
    switchToCard,
    deleteTask,
  } = useTasks(handleAuthUpdated, pushError, pushNotification);

  // Live Catalog
  const [venues, setVenues] = useState<Venue[]>([]);
  const [halls, setHalls] = useState<Hall[]>([]);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<Showtime[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const autoSyncSec = settings?.defaults.autoSyncSec ?? 10;
  const [syncCountdown, setSyncCountdown] = useState(autoSyncSec);
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [serverClockSynced, setServerClockSynced] = useState(false);
  const [clockNowMs, setClockNowMs] = useState(() => Date.now());

  // Draft Booking / Task Form State
  const defaultsAppliedRef = useRef(false);
  const unlistedModeRef = useRef(false);
  const [unlistedMode, setUnlistedMode] = useState(false);
  const [label, setLabel] = useState('');
  const [venueId, setVenueId] = useState('');
  const [backupVenueIds, setBackupVenueIds] = useState<string[]>([]);
  const [movieId, setMovieId] = useState('');
  const [titleKeyword, setTitleKeyword] = useState('');
  const [dateMode, setDateMode] = useState<'exact' | 'any-open' | 'weekend'>('exact');
  const [date, setDate] = useState('');
  const [preferredFormat, setPreferredFormat] = useState<ShowFormat>('any');
  const [formatPriority, setFormatPriority] = useState<string[]>(['IMAX', 'ATMOS', '3D', '2D']);
  const [hallFilter, setHallFilter] = useState('');
  const [timeWindow, setTimeWindow] = useState<TimeWindow>('any');
  const [timeRangeStart, setTimeRangeStart] = useState('14:00');
  const [timeRangeEnd, setTimeRangeEnd] = useState('21:00');
  const [showId, setShowId] = useState('');
  const [seatCount, setSeatCount] = useState(2);
  const [zone, setZone] = useState<SeatZone>('middle');
  const [category, setCategory] = useState('any');
  const [allowNonContiguous, setAllowNonContiguous] = useState(false);
  const [fallbackToAnyCategory, setFallbackToAnyCategory] = useState(true);
  const [cascadeFallback, setCascadeFallback] = useState(true);
  const [maxTotalBdt, setMaxTotalBdt] = useState(0);
  const [phone, setPhone] = useState(() => {
    try {
      return localStorage.getItem('sc_webapp_saved_phone') ?? '';
    } catch {
      return '';
    }
  });
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('sslcommerz-banglaqr');
  const [launchMode, setLaunchMode] = useState<'now' | 'schedule'>('now');
  const [scheduledAtLocal, setScheduledAtLocal] = useState('');
  const [preFireLeadMs, setPreFireLeadMs] = useState(350);
  const [benchmarkingLead, setBenchmarkingLead] = useState(false);
  const [benchmarkSummary, setBenchmarkSummary] = useState<string | null>(null);
  const [submittingTask, setSubmittingTask] = useState(false);
  const [pendingScheduleSummary, setPendingScheduleSummary] =
    useState<ScheduleSummaryData | null>(null);

  // Live Seat Map & Hall Seat Map (for hall-derived seat types)
  const [availability, setAvailability] = useState<AvailabilityResponse | null>(null);
  const [seatsLoading, setSeatsLoading] = useState(false);
  const [seatMapAutoRefresh, setSeatMapAutoRefresh] = useState(false);
  const [manualSeatIds, setManualSeatIds] = useState<string[]>([]);
  const [secondarySeatIds, setSecondarySeatIds] = useState<string[]>([]);
  const [activeChoiceTab, setActiveChoiceTab] = useState<'primary' | 'secondary'>('primary');
  const [useBackupDualFire, setUseBackupDualFire] = useState(false);
  const [backupFireDelayMs, setBackupFireDelayMs] = useState(150);
  const [hallSeatMap, setHallSeatMap] = useState<HallSeatMap | null>(null);
  const [readiness, setReadiness] = useState<ReadinessReport | null>(null);
  const [readinessBusy, setReadinessBusy] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState<'primary' | 'backup' | null>(null);
  const [releasingAccount, setReleasingAccount] = useState<'primary' | 'backup' | 'all' | null>(null);
  const [relockingNext, setRelockingNext] = useState(false);
  const [formBanner, setFormBanner] = useState<{
    type: 'ok' | 'err';
    text: string;
    taskId?: string;
  } | null>(null);

  useEffect(() => {
    if (!settings?.defaults || defaultsAppliedRef.current) return;
    defaultsAppliedRef.current = true;
    const d = settings.defaults;
    if (d.venueId) setVenueId(d.venueId);
    if (d.backupVenueIds.length) setBackupVenueIds(d.backupVenueIds);
    if (d.phone) {
      setPhone(d.phone);
      try {
        localStorage.setItem('sc_webapp_saved_phone', d.phone);
      } catch {
        // ignore
      }
    }
    setPaymentMethod(d.paymentMethod);
    setSeatCount(d.seatCount);
    setZone(d.zone);
    setCascadeFallback(d.cascadeFallback);
    setFallbackToAnyCategory(d.fallbackToAnyCategory);
    setSyncCountdown(d.autoSyncSec);
  }, [settings?.defaults]);

  const loadCatalog = useCallback(
    async (silent = false) => {
      if (!silent) setCatalogLoading(true);
      try {
        const reqStart = Date.now();
        const data = await apiFetch<{
          venues: Venue[];
          halls: Hall[];
          movies: Movie[];
          shows: Showtime[];
          clock?: { serverNowMs: number; kiCholeNowMs: number; offsetMs: number; synced: boolean };
        }>('/api/catalog/bootstrap');
        const reqEnd = Date.now();
        if (data.clock) {
          const clientMid = Math.round((reqStart + reqEnd) / 2);
          setServerOffsetMs(data.clock.kiCholeNowMs - clientMid);
          setServerClockSynced(data.clock.synced);
        }
        setVenues(data.venues);
        setHalls(data.halls);
        setMovies(data.movies);
        setShows(data.shows);

        setVenueId((curr) =>
          curr && data.venues.some((v) => v.id === curr)
            ? curr
            : (data.venues.find((v) => v.shortCode === 'BSC')?.id ?? data.venues[0]?.id ?? '')
        );
        setMovieId((curr) => {
          if (unlistedModeRef.current) return '';
          return curr && data.movies.some((m) => m.id === curr) ? curr : (data.movies[0]?.id ?? '');
        });
        setSyncCountdown(autoSyncSec);
      } catch (err) {
        if (!silent) reportClientError('catalog', err);
      } finally {
        if (!silent) setCatalogLoading(false);
      }
    },
    [autoSyncSec, reportClientError]
  );

  useEffect(() => {
    void loadCatalog(false);
    const tick = setInterval(() => setClockNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [loadCatalog]);

  // Live Auto-Sync
  useEffect(() => {
    if (!autoSyncEnabled) return;
    const id = setInterval(() => {
      setSyncCountdown((prev) => {
        if (prev <= 1) {
          void loadCatalog(true);
          return autoSyncSec;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [autoSyncEnabled, autoSyncSec, loadCatalog]);

  // Movie grouping
  const { playingHereMovies, playingElsewhereMovies, upcomingMovies, showCountHere } =
    useMemo(() => {
      const countHere = new Map<string, number>();
      const countAny = new Map<string, number>();
      for (const s of shows) {
        countAny.set(s.movieId, (countAny.get(s.movieId) ?? 0) + 1);
        if (!venueId || s.venueId === venueId) {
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
    }, [movies, shows, venueId]);

  const currentVenue = useMemo(
    () => venues.find((v) => v.id === venueId) ?? null,
    [venues, venueId]
  );
  const selectedMovie = useMemo(
    () => movies.find((m) => m.id === movieId) ?? null,
    [movies, movieId]
  );

  const otherBranchesForMovie = useMemo(() => {
    if (!movieId) return [] as Array<{ venue: Venue; count: number }>;
    const counts = new Map<string, number>();
    for (const s of shows) {
      if (s.movieId === movieId && s.venueId !== venueId) {
        counts.set(s.venueId, (counts.get(s.venueId) ?? 0) + 1);
      }
    }
    return venues
      .filter((v) => (counts.get(v.id) ?? 0) > 0)
      .map((venue) => ({ venue, count: counts.get(venue.id) ?? 0 }));
  }, [shows, venues, movieId, venueId]);

  const showsForMovieAndBranch = useMemo(
    () =>
      shows.filter(
        (s) => (!movieId || s.movieId === movieId) && (!venueId || s.venueId === venueId)
      ),
    [shows, movieId, venueId]
  );

  // Strictly true when an unlisted movie (movieId === '') or upcoming movie (no shows yet) is selected
  const isUpcomingMovieSelected = useMemo(() => {
    if (!movieId) return true;
    if (!selectedMovie) return false;
    return (
      Boolean(selectedMovie.isUpcoming && !selectedMovie.isNowShowing) ||
      (showsForMovieAndBranch.length === 0 && otherBranchesForMovie.length === 0)
    );
  }, [movieId, selectedMovie, showsForMovieAndBranch.length, otherBranchesForMovie.length]);

  const availableDates = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of showsForMovieAndBranch) {
      map.set(s.date, (map.get(s.date) ?? 0) + (isShowBookable(s) ? 1 : 0));
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([d, bookable]) => ({ date: d, bookable }));
  }, [showsForMovieAndBranch]);

  // True when user picks a Future Date (e.g. Day 4+) not yet open in Star Cineplex's 3-day window
  const isFutureUnopenedDate = useMemo(
    () => Boolean(date && !availableDates.some((d) => d.date === date)),
    [date, availableDates]
  );

  const showFutureDropOptions = isUpcomingMovieSelected || isFutureUnopenedDate;

  // Auto-switch launch mode to 'schedule' for upcoming/unlisted OR Day 4+ future date
  useEffect(() => {
    if (showFutureDropOptions) {
      setLaunchMode('schedule');
      if (isUpcomingMovieSelected) {
        setDateMode((prev) => (prev === 'exact' && !date ? 'any-open' : prev));
      }
    }
  }, [showFutureDropOptions, isUpcomingMovieSelected, date]);

  // Only auto-default to first available date when date is completely empty (NEVER overwrite a Day 4+ future date!)
  useEffect(() => {
    if (availableDates.length > 0 && !date && !isUpcomingMovieSelected) {
      setDate(availableDates[0].date);
      setShowId('');
    }
  }, [availableDates, date, isUpcomingMovieSelected]);

  const hallNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of halls) map.set(h.id, h.name?.en ?? h.id);
    return map;
  }, [halls]);

  // Live bookable shows for the selected movie + branch on the chosen date (empty on Future/Upcoming dates)
  const liveShowsOnSelectedDate = useMemo(() => {
    if (isUpcomingMovieSelected) return [];
    return showsForMovieAndBranch.filter(
      (s) => isShowBookable(s) && (!date || s.date === date)
    );
  }, [isUpcomingMovieSelected, showsForMovieAndBranch, date]);

  // Per-hall live stats (on chosen date AND across any open date for Future/Upcoming hints)
  const hallLiveStatsMap = useMemo(() => {
    const map = new Map<
      string,
      {
        countOnDate: number;
        formatsOnDate: string[];
        countAnyDate: number;
        formatsAnyDate: string[];
      }
    >();
    const ensure = (hId: string) => {
      let entry = map.get(hId);
      if (!entry) {
        entry = { countOnDate: 0, formatsOnDate: [], countAnyDate: 0, formatsAnyDate: [] };
        map.set(hId, entry);
      }
      return entry;
    };
    for (const s of showsForMovieAndBranch) {
      if (!s.hallId || !isShowBookable(s)) continue;
      const e = ensure(s.hallId);
      e.countAnyDate += 1;
      const fmt = s.format?.toUpperCase();
      if (fmt && !e.formatsAnyDate.includes(fmt)) e.formatsAnyDate.push(fmt);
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

  const hallsForBranch = useMemo(() => {
    const branchHalls = halls.filter((h) => !venueId || h.venueId === venueId);
    if (liveShowsOnSelectedDate.length === 0) return branchHalls;
    return [...branchHalls].sort((a, b) => {
      const aActive = (hallLiveStatsMap.get(a.id)?.countOnDate ?? 0) > 0 ? 0 : 1;
      const bActive = (hallLiveStatsMap.get(b.id)?.countOnDate ?? 0) > 0 ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      return (a.name?.en ?? a.id).localeCompare(b.name?.en ?? b.id, undefined, { numeric: true });
    });
  }, [halls, venueId, liveShowsOnSelectedDate.length, hallLiveStatsMap]);

  const activeLiveHalls = useMemo(() => {
    if (liveShowsOnSelectedDate.length === 0) return [];
    return hallsForBranch.filter((h) => (hallLiveStatsMap.get(h.id)?.countOnDate ?? 0) > 0);
  }, [liveShowsOnSelectedDate.length, hallsForBranch, hallLiveStatsMap]);

  // Real supported cinema formats per Hall derived from live shows
  const hallFormatsMap = useMemo(() => {
    const map = new Map<string, string[]>();
    const temp = new Map<string, Set<string>>();
    for (const s of shows) {
      if (!s.hallId || !s.format) continue;
      const set = temp.get(s.hallId) ?? new Set<string>();
      set.add(s.format.toUpperCase());
      temp.set(s.hallId, set);
    }
    for (const [hId, set] of temp.entries()) {
      map.set(hId, Array.from(set).sort());
    }
    return map;
  }, [shows]);

  // Formats actually available for the current Hall + Movie + Branch + Date context
  const availableFormats = useMemo(() => {
    const set = new Set<string>();
    const livePool = liveShowsOnSelectedDate.length > 0 ? liveShowsOnSelectedDate : showsForMovieAndBranch;
    if (hallFilter) {
      for (const s of livePool) {
        if (s.hallId === hallFilter && s.format) {
          set.add(s.format.toUpperCase());
        }
      }
      if (set.size === 0) {
        for (const f of hallFormatsMap.get(hallFilter) ?? []) {
          set.add(f);
        }
      }
    } else {
      for (const s of livePool) {
        if (s.format) set.add(s.format.toUpperCase());
      }
      if (set.size === 0 && selectedMovie?.formats?.length) {
        for (const f of selectedMovie.formats) {
          set.add(f.toUpperCase());
        }
      }
    }
    const list = Array.from(set).sort();
    return list.length > 0 ? list : ['2D'];
  }, [hallFilter, liveShowsOnSelectedDate, showsForMovieAndBranch, hallFormatsMap, selectedMovie?.formats]);

  // Auto-reset preferredFormat if the newly selected hall/movie does not support it (e.g. 3D in a 2D-only hall)
  useEffect(() => {
    if (
      preferredFormat !== 'any' &&
      !availableFormats.includes(preferredFormat.toUpperCase())
    ) {
      setPreferredFormat('any');
      setShowId('');
    }
  }, [availableFormats, preferredFormat]);

  const showsForDate = useMemo(
    () =>
      showsForMovieAndBranch
        .filter(
          (s) =>
            isShowBookable(s) &&
            (!date || s.date === date) &&
            matchesTimeWindow(s.time, timeWindow, timeRangeStart, timeRangeEnd) &&
            (preferredFormat === 'any' ||
              s.format.toUpperCase() === preferredFormat.toUpperCase()) &&
            (!hallFilter.trim() ||
              s.hallId === hallFilter ||
              (hallNameMap.get(s.hallId) ?? '')
                .toLowerCase()
                .includes(hallFilter.trim().toLowerCase()))
        )
        .sort((a, b) => a.time.localeCompare(b.time)),
    [
      showsForMovieAndBranch,
      date,
      timeWindow,
      timeRangeStart,
      timeRangeEnd,
      preferredFormat,
      hallFilter,
      hallNameMap,
    ]
  );

  useEffect(() => {
    if (showsForDate.length === 0) {
      setShowId('');
      return;
    }
    if (!showsForDate.some((s) => s.id === showId)) {
      const firstBookable = showsForDate.find((s) => isShowBookable(s)) ?? showsForDate[0];
      setShowId(firstBookable.id);
      setManualSeatIds([]);
    }
  }, [showsForDate, showId]);

  const selectedShow = useMemo(
    () => showsForDate.find((s) => s.id === showId),
    [showsForDate, showId]
  );

  // True when the movie DOES have live shows on the chosen date, but current Hall/Format/Time filters exclude all of them
  const hasLiveFilterMismatch = liveShowsOnSelectedDate.length > 0 && showsForDate.length === 0;
  const suggestedActiveHall = activeLiveHalls[0] ?? null;

  // When a future date or upcoming movie has no live show yet, use a reference live show from the exact same Hall (or Branch) as a 1:1 Hall Blueprint!
  const blueprintShow = useMemo(() => {
    if (selectedShow || hasLiveFilterMismatch) return null;
    if (hallFilter) {
      const sameHall = shows.find((s) => s.hallId === hallFilter);
      if (sameHall) return sameHall;
    }
    if (showsForMovieAndBranch.length > 0) {
      return showsForMovieAndBranch[0];
    }
    if (venueId) {
      return shows.find((s) => s.venueId === venueId) ?? null;
    }
    return null;
  }, [selectedShow, hasLiveFilterMismatch, hallFilter, shows, showsForMovieAndBranch, venueId]);

  const effectiveMapShow = selectedShow ?? blueprintShow;
  const isBlueprintMap = !selectedShow && Boolean(blueprintShow);

  const displaySeats = useMemo(() => {
    const raw = availability?.seats ?? [];
    if (!isBlueprintMap) return raw;
    return raw.map((s) => ({
      ...s,
      status: 'Available' as const,
      onlineLocked: false,
    }));
  }, [availability?.seats, isBlueprintMap]);

  const activeHall = useMemo(() => {
    const targetHallId = effectiveMapShow?.hallId || hallFilter;
    if (!targetHallId) return null;
    return halls.find((h) => h.id === targetHallId) ?? null;
  }, [halls, effectiveMapShow?.hallId, hallFilter]);

  useEffect(() => {
    const seatMapId = activeHall?.seatMapId;
    if (!seatMapId) {
      setHallSeatMap(null);
      return;
    }
    let cancelled = false;
    void apiFetch<HallSeatMap>(`/api/catalog/seat-maps/${seatMapId}`)
      .then((res) => {
        if (!cancelled) setHallSeatMap(res);
      })
      .catch(() => {
        if (!cancelled) setHallSeatMap(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeHall?.seatMapId]);

  // Dynamic Seat Type options derived from Selected Show pricing, Selected Hall's seat-map sections, OR running movie's live shows!
  const seatCategoryOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; price?: number }>();
    const fallbackShowPricing =
      selectedShow?.pricing ??
      showsForMovieAndBranch.find((s) => (!hallFilter || s.hallId === hallFilter) && s.pricing?.length)
        ?.pricing ??
      [];
    for (const p of fallbackShowPricing) {
      const key = p.category.toLowerCase();
      map.set(key, {
        value: p.category,
        label: p.category
          .split(/[-_\s]+/)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(' '),
        price: p.price,
      });
    }
    for (const sec of hallSeatMap?.sections ?? []) {
      const key = sec.category.toLowerCase();
      if (!map.has(key)) {
        map.set(key, {
          value: sec.category,
          label: sec.name || sec.category,
          price: sec.price,
        });
      }
    }
    return Array.from(map.values());
  }, [selectedShow?.pricing, showsForMovieAndBranch, hallFilter, hallSeatMap]);

  // Live Total Price Estimate for Payment section & Schedule Confirmation Modal
  const priceEstimate = useMemo(() => {
    const priceByCat = new Map<string, number>();
    for (const opt of seatCategoryOptions) {
      if (opt.price && opt.price > 0) {
        priceByCat.set(opt.value.toLowerCase(), opt.price);
      }
    }

    if (manualSeatIds.length > 0 && availability?.seats?.length) {
      let sum = 0;
      let pricedCount = 0;
      for (const id of manualSeatIds) {
        const seat = availability.seats.find((s) => s.seatId === id);
        const p = seat ? priceByCat.get(seat.category.toLowerCase()) : undefined;
        if (p) {
          sum += p;
          pricedCount += 1;
        }
      }
      if (pricedCount > 0) {
        return {
          display: formatBdt(sum),
          subtext: `${manualSeatIds.length} manual seat(s): ${manualSeatIds.join(', ')}`,
          minPaisa: sum,
          maxPaisa: sum,
        };
      }
    }

    if (category !== 'any') {
      const unit = priceByCat.get(category.toLowerCase());
      if (unit) {
        const total = unit * seatCount;
        const opt = seatCategoryOptions.find((o) => o.value.toLowerCase() === category.toLowerCase());
        return {
          display: formatBdt(total),
          subtext: `${seatCount} × ${formatBdt(unit)} (${opt?.label ?? category})`,
          minPaisa: total,
          maxPaisa: total,
        };
      }
    }

    const prices = Array.from(priceByCat.values()).sort((a, b) => a - b);
    if (prices.length > 0) {
      const minTotal = prices[0] * seatCount;
      const maxTotal = prices[prices.length - 1] * seatCount;
      return {
        display:
          minTotal === maxTotal
            ? formatBdt(minTotal)
            : `${formatBdt(minTotal)} – ${formatBdt(maxTotal)}`,
        subtext: `${seatCount} seat(s) · based on current hall pricing`,
        minPaisa: minTotal,
        maxPaisa: maxTotal,
      };
    }

    return {
      display: 'TBD at release',
      subtext: `${seatCount} seat(s) · price confirmed when show opens`,
      minPaisa: 0,
      maxPaisa: 0,
    };
  }, [seatCategoryOptions, manualSeatIds, availability?.seats, category, seatCount]);

  const loadAvailability = useCallback(
    async (targetShowId: string) => {
      if (!targetShowId) {
        setAvailability(null);
        return;
      }
      setSeatsLoading(true);
      try {
        const res = await apiFetch<AvailabilityResponse>(
          `/api/catalog/shows/${targetShowId}/availability`
        );
        setAvailability(res);
      } catch (err) {
        setAvailability(null);
        reportClientError('availability', err);
      } finally {
        setSeatsLoading(false);
      }
    },
    [reportClientError]
  );

  useEffect(() => {
    void loadAvailability(effectiveMapShow?.id ?? '');
  }, [effectiveMapShow?.id, loadAvailability]);

  useEffect(() => {
    if (!seatMapAutoRefresh || !effectiveMapShow?.id || isBlueprintMap || activeTab !== 'dashboard') {
      return;
    }
    const id = window.setInterval(() => {
      void loadAvailability(effectiveMapShow.id);
    }, 5_000);
    return () => window.clearInterval(id);
  }, [seatMapAutoRefresh, effectiveMapShow?.id, isBlueprintMap, activeTab, loadAvailability]);

  const handlePhoneChange = (nextPhone: string) => {
    setPhone(nextPhone);
    try {
      localStorage.setItem('sc_webapp_saved_phone', nextPhone);
    } catch {
      // ignore
    }
  };

  const persistPhoneToServer = (val: string) => {
    const trimmed = val.trim();
    if (trimmed && /^01[3-9]\d{8}$/.test(trimmed) && trimmed !== settings?.defaults.phone) {
      void saveDefaults({ phone: trimmed });
    }
  };

  const handleRunReadiness = async () => {
    setReadinessBusy(true);
    try {
      const rep = await apiFetch<ReadinessReport>('/api/readiness');
      setReadiness(rep);
    } catch (err) {
      reportClientError('readiness', err);
    } finally {
      setReadinessBusy(false);
    }
  };

  const handleBenchmarkLead = async () => {
    setBenchmarkingLead(true);
    try {
      const res = await apiFetch<{
        avgMs: number;
        jitterMs: number;
        recommendedLeadMs: number;
      }>('/api/system/benchmark', { method: 'POST', body: '{}' });
      setPreFireLeadMs(res.recommendedLeadMs);
      setBenchmarkSummary(
        `Measured avg ${res.avgMs}ms (jitter ${res.jitterMs}ms) → applied ${res.recommendedLeadMs}ms lead`
      );
    } catch (err) {
      reportClientError('benchmark', err);
    } finally {
      setBenchmarkingLead(false);
    }
  };

  const handleSwitchHandoffToCard = async (taskId: string, account?: 'primary' | 'backup') => {
    setSwitchingAccount(account ?? 'primary');
    try {
      await switchToCard(taskId, account);
      setFormBanner({
        type: 'ok',
        text: 'Switched Bangla QR → SSLCommerz Card Link (seat hold kept)!',
        taskId,
      });
    } catch (err) {
      reportClientError('switch-to-card', err);
    } finally {
      setSwitchingAccount(null);
    }
  };

  const handleReleaseHandoff = async (taskId: string, account?: 'primary' | 'backup') => {
    setReleasingAccount(account ?? 'all');
    try {
      await releaseHold(taskId, account);
    } catch (err) {
      reportClientError('release-hold', err);
    } finally {
      setReleasingAccount(null);
    }
  };

  const handleRelockNext = async (taskId: string) => {
    setRelockingNext(true);
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${taskId}/relock-next`, {
        method: 'POST',
      });
      if (res.task.handoff) {
        setActiveHandoff(res.task.handoff);
      }
      setFormBanner({
        type: 'ok',
        text: `Released old seats & locked next best: ${res.task.handoff?.seatIds?.join(', ') ?? ''}`,
        taskId,
      });
    } catch (err) {
      reportClientError('relock-next', err);
    } finally {
      setRelockingNext(false);
    }
  };

  const duplicateScheduledTask = useMemo(() => {
    if (launchMode !== 'schedule' || !movieId || !venueId) return null;
    return (
      tasks.find(
        (t) =>
          (t.status === 'scheduled' || t.status === 'running') &&
          t.movieId === movieId &&
          t.venueId === venueId &&
          (!date || !t.date || t.date === date)
      ) ?? null
    );
  }, [launchMode, tasks, movieId, venueId, date]);

  const setSchedulePreset = (preset: '10m' | '30m' | '1h' | 'tomorrow10am') => {
    const d = new Date();
    if (preset === '10m') d.setMinutes(d.getMinutes() + 10);
    else if (preset === '30m') d.setMinutes(d.getMinutes() + 30);
    else if (preset === '1h') d.setHours(d.getHours() + 1);
    else {
      d.setDate(d.getDate() + 1);
      d.setHours(10, 0, 0, 0);
    }
    setScheduledAtLocal(toDatetimeLocalValue(d));
  };

  const executeCreateTask = async (runImmediately: boolean) => {
    setFormBanner(null);
    if (!movieId && !titleKeyword.trim()) {
      reportClientError(
        'create-task',
        new Error('Enter a Title Keyword when using "Not Listed Yet (Use Title Keyword Only)".')
      );
      return;
    }
    setSubmittingTask(true);
    try {
      const movieTitle =
        selectedMovie?.title?.en ?? (titleKeyword.trim() || 'Unlisted Movie');
      const taskLabel = label.trim() || `${movieTitle} (${date || dateMode})`;
      const scheduledIso = scheduledAtLocal ? new Date(scheduledAtLocal).toISOString() : '';

      persistPhoneToServer(phone);
      const { task, telegramWarning } = await createTask({
        label: taskLabel,
        venueId,
        backupVenueIds: showFutureDropOptions ? backupVenueIds : [],
        movieId,
        titleKeyword: isUpcomingMovieSelected ? titleKeyword : '',
        date,
        dateMode: showFutureDropOptions ? dateMode : 'exact',
        timeWindow,
        timeRangeStart,
        timeRangeEnd,
        preferredFormat,
        formatPriority: showFutureDropOptions ? formatPriority : undefined,
        hallFilter,
        category,
        seatCount,
        zone,
        manualSeatIds: manualSeatIds.length > 0 ? manualSeatIds : undefined,
        secondarySeatIds: secondarySeatIds.length > 0 ? secondarySeatIds : undefined,
        useBackupDualFire,
        backupFireDelayMs,
        allowNonContiguous,
        fallbackToAnyCategory,
        cascadeFallback,
        maxTotalPaisa: maxTotalBdt > 0 ? Math.round(maxTotalBdt * 100) : 0,
        phone,
        paymentMethod,
        status: runImmediately ? 'running' : 'scheduled',
        scheduledAt: runImmediately ? new Date().toISOString() : scheduledIso,
        preFireLeadMs: runImmediately ? 0 : preFireLeadMs,
      });

      if (runImmediately) {
        await runTaskNow(task.id);
        setFormBanner({
          type: 'ok',
          text: `Task "${task.label}" executed!`,
          taskId: task.id,
        });
      } else {
        setFormBanner({
          type: 'ok',
          text: telegramWarning
            ? `Task "${task.label}" scheduled for ${new Date(scheduledIso).toLocaleString()}. (${telegramWarning})`
            : `Task "${task.label}" scheduled for ${new Date(scheduledIso).toLocaleString()} & Telegram notified!`,
          taskId: task.id,
        });
      }
      setPendingScheduleSummary(null);
      setLabel('');
    } catch (err) {
      reportClientError('create-task', err);
    } finally {
      setSubmittingTask(false);
    }
  };

  const handleSubmitTask = async () => {
    setFormBanner(null);
    const runImmediately = launchMode === 'now';

    if (runImmediately) {
      await executeCreateTask(true);
      return;
    }

    const parsed = scheduledAtLocal ? Date.parse(scheduledAtLocal) : Number.NaN;
    if (!scheduledAtLocal || Number.isNaN(parsed) || parsed <= Date.now() + 15_000) {
      pushError({
        id: crypto.randomUUID(),
        source: 'schedule',
        code: 'INVALID_SCHEDULE_TIME',
        error: 'Future schedule time required',
        detail:
          'Pick a "Start At" date & time at least 1 minute in the future, or switch to Book Now.',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const movieTitle = selectedMovie?.title?.en ?? 'Movie';
    const taskLabel = label.trim() || `${movieTitle} (${date || dateMode})`;
    const slotLabel =
      timeWindow === 'custom'
        ? `${formatShowTime12h(timeRangeStart)} – ${formatShowTime12h(timeRangeEnd)}`
        : timeWindow === 'any'
          ? 'Any Time'
          : timeWindow.charAt(0).toUpperCase() + timeWindow.slice(1);

    setPendingScheduleSummary({
      taskLabel,
      movieTitle,
      branchName: currentVenue
        ? `${currentVenue.name?.en ?? currentVenue.shortCode} (${currentVenue.shortCode})`
        : 'Selected Branch',
      hallName: activeHall
        ? `${activeHall.name?.en ?? activeHall.id}${activeHall.tier ? ` · ${activeHall.tier}` : ''}`
        : 'Any Hall',
      dateLabel: date ? formatDateLabel(date) : isUpcomingMovieSelected ? dateMode : 'Any Open Date',
      formatLabel:
        preferredFormat === 'any'
          ? `Any (${availableFormats.join('/')})`
          : preferredFormat.toUpperCase(),
      timeSlotLabel: slotLabel,
      seatCount,
      seatTypeLabel:
        category === 'any'
          ? `Any Seat Type${activeHall?.tier ? ` (${activeHall.tier})` : ''}`
          : (seatCategoryOptions.find((o) => o.value === category)?.label ?? category),
      zone,
      manualSeatIds,
      priceDisplay: priceEstimate.display,
      priceSubtext: priceEstimate.subtext,
      maxTotalBdt,
      paymentMethod,
      phone,
      scheduledAtIso: new Date(parsed).toISOString(),
      duplicateWarning: duplicateScheduledTask
        ? `"${duplicateScheduledTask.label}" is already ${duplicateScheduledTask.status} for this movie & branch.`
        : undefined,
    });
  };

  // Summary counts for header strip
  const taskStats = useMemo(
    () => ({
      scheduled: tasks.filter((t) => t.status === 'scheduled').length,
      held: tasks.filter((t) => t.status === 'held').length,
      completed: tasks.filter((t) => t.status === 'completed').length,
    }),
    [tasks]
  );

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Sticky Header */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={() => switchTab('dashboard')}
              className="flex items-center gap-2.5 text-left"
            >
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-amber-400/15 text-amber-400 ring-1 ring-amber-400/30">
                <Ticket className="h-5 w-5" />
              </div>
              <div>
                <h1 className="text-sm font-bold tracking-tight text-white">
                  Star Cineplex Auto-Booker
                </h1>
                <p className="font-mono text-[10px] text-zinc-400">
                  VPS Command Center {username ? `· @${username}` : ''}
                </p>
              </div>
            </button>

            <nav
              aria-label="Main navigation"
              className="flex items-center gap-1 rounded-xl border border-zinc-800 bg-zinc-900 p-1"
            >
              <button
                type="button"
                onClick={() => switchTab('dashboard')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  activeTab === 'dashboard'
                    ? 'bg-amber-400 text-zinc-950 shadow-sm'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <LayoutDashboard className="h-3.5 w-3.5" />
                Dashboard
              </button>
              <button
                type="button"
                onClick={() => switchTab('settings')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  activeTab === 'settings'
                    ? 'bg-amber-400 text-zinc-950 shadow-sm'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <SettingsIcon className="h-3.5 w-3.5" />
                Settings
              </button>
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Live Synced Server Time */}
            <div
              data-testid="server-clock-pill"
              title={
                serverClockSynced
                  ? `Synced with Star Cineplex / Ki Chole HTTP Date header (offset ${serverOffsetMs >= 0 ? '+' : ''}${serverOffsetMs}ms)`
                  : 'VPS Server Time'
              }
              className="inline-flex items-center gap-1.5 rounded-full border border-amber-400/35 bg-zinc-900 px-2.5 py-1 font-mono text-[10px] font-semibold text-amber-300"
            >
              <Clock className="h-3 w-3 text-amber-400" />
              <span>
                {serverClockSynced ? 'SC' : 'SRV'}{' '}
                {new Date(clockNowMs + serverOffsetMs).toLocaleTimeString('en-US', {
                  hour12: true,
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </span>
            </div>

            <button
              type="button"
              onClick={() => switchTab('settings')}
              className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold transition ${
                settings?.auth.authenticated
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-300 hover:bg-amber-500/25'
              }`}
            >
              {settings?.auth.authenticated ? 'SC Auth: Active' : 'SC Auth: Needed'}
            </button>
            <button
              type="button"
              onClick={() => switchTab('settings')}
              className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold transition ${
                settings?.telegramConfigured
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300 hover:bg-rose-500/25'
              }`}
            >
              {settings?.telegramConfigured ? 'TG: .env ON' : 'TG: Setup Needed'}
            </button>
            <button
              type="button"
              onClick={() => setAutoSyncEnabled((v) => !v)}
              title="Toggle live catalog auto-sync"
              className={`rounded-xl border px-2.5 py-1.5 font-mono text-[10px] font-semibold transition ${
                autoSyncEnabled
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-400'
              }`}
            >
              {autoSyncEnabled ? `LIVE ${syncCountdown}s` : 'SYNC PAUSED'}
            </button>
            <button
              type="button"
              onClick={() => void loadCatalog(false)}
              disabled={catalogLoading}
              className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-amber-400 hover:text-amber-300"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
              Sync
            </button>
            <button
              type="button"
              onClick={() => void onLogout()}
              title="Sign out of Web UI"
              aria-label="Sign out of Web UI"
              className="inline-flex items-center gap-1 rounded-xl border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-semibold text-zinc-400 transition hover:border-rose-400 hover:text-rose-300"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Top Live Notification Center (Triggered, Booked, Released, Dual-Fire) */}
      <NotificationCenter
        notifications={notifications}
        onDismiss={(id) => setNotifications((prev) => prev.filter((n) => n.id !== id))}
        onClearAll={() => setNotifications([])}
        onOpenTask={(tid) => onNavigate(`/tasks/${tid}`)}
      />

      {/* Guided Error Center */}
      <ErrorCenter
        errors={errors}
        onDismiss={(id) => setErrors((prev) => prev.filter((e) => e.id !== id))}
        onClearAll={() => setErrors([])}
        onOpenSettings={() => switchTab('settings')}
      />

      {activeTab === 'settings' ? (
        <SettingsPage
          settings={settings}
          venues={venues}
          savingAuth={savingAuth}
          startingBrowserLogin={startingBrowserLogin}
          savingDefaults={savingDefaults}
          testingTelegram={testingTelegram}
          onSaveSession={saveSessionToken}
          onSaveBackupSession={saveBackupSession}
          onBrowserLogin={startBrowserLogin}
          onSaveDefaults={saveDefaults}
          onTestTelegram={testTelegram}
        />
      ) : (
        <main className="mx-auto max-w-7xl space-y-4 p-4">
          {/* Full-Width Side-by-Side Dual Payment Deck when BOTH Primary & Backup holds are active */}
          {activeHandoff && activeBackupHandoff && (
            <DualPaymentDeck
              primaryHandoff={activeHandoff}
              backupHandoff={activeBackupHandoff}
              backupStatusReason={activeBackupReason}
              releasingAccount={releasingAccount}
              switchingAccount={switchingAccount}
              relocking={relockingNext}
              onSwitchToCard={handleSwitchHandoffToCard}
              onRelockNext={handleRelockNext}
              onReleaseHold={handleReleaseHandoff}
            />
          )}

          {/* Quick Status Strip + Check Readiness */}
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="grid w-full grid-cols-3 gap-2 sm:max-w-lg">
              <div className="min-w-0 rounded-xl border border-sky-500/25 bg-zinc-900/70 px-2.5 py-2 sm:px-3">
                <p className="truncate font-mono text-[9px] text-sky-300 uppercase sm:text-[10px]">
                  Scheduled
                </p>
                <p className="font-mono text-base font-bold text-white">{taskStats.scheduled}</p>
              </div>
              <div className="min-w-0 rounded-xl border border-amber-400/25 bg-zinc-900/70 px-2.5 py-2 sm:px-3">
                <p className="truncate font-mono text-[9px] text-amber-300 uppercase sm:text-[10px]">
                  Pay Ready
                </p>
                <p className="font-mono text-base font-bold text-white">{taskStats.held}</p>
              </div>
              <div className="min-w-0 rounded-xl border border-emerald-500/25 bg-zinc-900/70 px-2.5 py-2 sm:px-3">
                <p className="truncate font-mono text-[9px] text-emerald-300 uppercase sm:text-[10px]">
                  Successful
                </p>
                <p className="font-mono text-base font-bold text-white">{taskStats.completed}</p>
              </div>
            </div>

            <button
              type="button"
              disabled={readinessBusy}
              onClick={() => void handleRunReadiness()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-950/35 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-900/45 disabled:opacity-50 sm:w-auto"
            >
              <ShieldCheck className="h-4 w-4 text-emerald-400" />
              {readinessBusy ? 'Checking Readiness...' : 'Check Readiness'}
            </button>
          </div>

          {readiness && (
            <section className="animate-card-in space-y-2 rounded-2xl border border-zinc-800 bg-zinc-900/80 p-3.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-zinc-100">
                  Pre-Drop Readiness Report{' '}
                  {readiness.apiLatencyMs !== undefined ? `(${readiness.apiLatencyMs}ms)` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setReadiness(null)}
                  className="text-[11px] text-zinc-400 hover:text-white"
                >
                  Dismiss
                </button>
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {readiness.items.map((it) => (
                  <div
                    key={it.id}
                    className={`rounded-xl border px-2.5 py-2 text-[11px] ${
                      it.ok
                        ? 'border-emerald-500/30 bg-emerald-950/20 text-emerald-200'
                        : 'border-amber-500/35 bg-amber-950/20 text-amber-200'
                    }`}
                  >
                    <p className="font-semibold">
                      {it.ok ? '✓' : '⚠'} {it.label}
                    </p>
                    <p className="mt-0.5 text-[10px] text-zinc-300">{it.detail}</p>
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* LEFT COLUMN: Progressive 4-Step Booking Builder */}
            <div className="space-y-4 lg:col-span-7">
              {(formBanner || settingsMsg) && (
                <div
                  className={`animate-toast-in flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 text-xs ${
                    formBanner?.type === 'err' || settingsMsg?.type === 'err'
                      ? 'border-rose-500/40 bg-rose-950/40 text-rose-200'
                      : 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
                    <span>{formBanner?.text ?? settingsMsg?.text}</span>
                  </div>
                  {formBanner?.taskId && (
                    <button
                      type="button"
                      onClick={() => onNavigate(`/tasks/${formBanner.taskId}`)}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1 font-semibold text-emerald-200 transition hover:bg-emerald-500/30"
                    >
                      Open Task Page
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}

              {/* STEP 1 — Branch & Movie */}
              <section className="animate-step-in space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/75 p-4 shadow-sm transition hover:border-zinc-700/80">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-amber-400/15 font-mono text-[11px] font-bold text-amber-400">
                      1
                    </span>
                    <MapPin className="h-4 w-4 text-amber-400" />
                    <h2 className="text-xs font-bold tracking-wide text-zinc-100 uppercase">
                      Select Branch &amp; Movie
                    </h2>
                  </div>
                  <span className="rounded-full bg-zinc-800/90 px-2 py-0.5 font-mono text-[10px] text-zinc-400">
                    {shows.length} live shows
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label
                      htmlFor="branch-select"
                      className="flex items-center gap-1 text-xs font-medium text-zinc-300"
                    >
                      <MapPin className="h-3 w-3 text-amber-400" /> Branch
                    </label>
                    <select
                      id="branch-select"
                      value={venueId}
                      onChange={(e) => {
                        setVenueId(e.target.value);
                        setHallFilter('');
                        setShowId('');
                        setManualSeatIds([]);
                      }}
                      className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400"
                    >
                      {venues.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name?.en} ({v.shortCode})
                        </option>
                      ))}
                    </select>
                  </div>

                  {venueId && (
                    <div className="animate-card-in space-y-1">
                      <label
                        htmlFor="movie-select"
                        className="flex items-center gap-1 text-xs font-medium text-zinc-300"
                      >
                        <Film className="h-3 w-3 text-amber-400" /> Movie
                      </label>
                      <select
                        id="movie-select"
                        value={movieId}
                        onChange={(e) => {
                          const val = e.target.value;
                          const isUnlisted = val === '';
                          unlistedModeRef.current = isUnlisted;
                          setUnlistedMode(isUnlisted);
                          setMovieId(val);
                          setDate('');
                          setShowId('');
                          setManualSeatIds([]);
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400"
                      >
                        {movies.length === 0 && <option value="">Loading movies...</option>}
                        <option value="">Not Listed Yet (Use Title Keyword Only)</option>
                        {playingHereMovies.length > 0 && (
                          <optgroup
                            label={`Now Showing at ${currentVenue?.shortCode ?? 'Branch'} (${playingHereMovies.length})`}
                          >
                            {playingHereMovies.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.title?.en}
                                {m.formats?.length ? ` (${m.formats.join('/')})` : ''} ·{' '}
                                {showCountHere.get(m.id) ?? 0} shows
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {playingElsewhereMovies.length > 0 && (
                          <optgroup
                            label={`Other Branches (${playingElsewhereMovies.length})`}
                          >
                            {playingElsewhereMovies.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.title?.en} · other branches
                              </option>
                            ))}
                          </optgroup>
                        )}
                        {upcomingMovies.length > 0 && (
                          <optgroup label={`Upcoming / Coming Soon (${upcomingMovies.length})`}>
                            {upcomingMovies.map((m) => (
                              <option key={m.id} value={m.id}>
                                [Upcoming] {m.title?.en}
                              </option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </div>
                  )}
                </div>

                {selectedMovie && (
                  <div className="animate-card-in flex items-center gap-3 rounded-xl border border-zinc-800/80 bg-zinc-950/75 p-2.5">
                    {selectedMovie.posterUrl && (
                      <img
                        src={selectedMovie.posterUrl}
                        alt={selectedMovie.title?.en ?? 'Poster'}
                        className="h-12 w-9 shrink-0 rounded-lg object-cover ring-1 ring-zinc-700"
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <p className="truncate text-xs font-bold text-white">
                          {selectedMovie.title?.en}
                        </p>
                        {isUpcomingMovieSelected && (
                          <span className="rounded-full border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 font-mono text-[9px] font-bold text-amber-300 uppercase">
                            Upcoming
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-[11px] text-zinc-400">
                        {[
                          selectedMovie.duration ? `${selectedMovie.duration}m` : null,
                          selectedMovie.language?.toUpperCase(),
                          selectedMovie.certificate,
                        ]
                          .filter(Boolean)
                          .join(' · ') || 'Star Cineplex'}
                      </p>
                    </div>
                  </div>
                )}

                {showsForMovieAndBranch.length === 0 && otherBranchesForMovie.length > 0 && (
                  <div className="animate-card-in space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5">
                    <p className="text-[11px] font-semibold text-amber-200">
                      Not playing at {currentVenue?.shortCode ?? 'this branch'} — switch branch:
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {otherBranchesForMovie.map(({ venue, count }) => (
                        <button
                          key={venue.id}
                          type="button"
                          onClick={() => {
                            setVenueId(venue.id);
                            setShowId('');
                          }}
                          className="rounded-lg border border-amber-400/40 bg-zinc-950 px-2.5 py-1 text-[10px] font-semibold text-amber-300 transition hover:bg-amber-400 hover:text-zinc-950"
                        >
                          {venue.shortCode} ({count} shows)
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </section>

              {/* STEP 2 — Date, Format & Showtime (Progressive: appears once movie selected or unlisted mode) */}
              {(selectedMovie || unlistedMode) && (
                <section className="animate-step-in space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/75 p-4 shadow-sm transition hover:border-zinc-700/80">
                  <div className="flex items-center gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-amber-400/15 font-mono text-[11px] font-bold text-amber-400">
                      2
                    </span>
                    <Calendar className="h-4 w-4 text-amber-400" />
                    <h2 className="text-xs font-bold tracking-wide text-zinc-100 uppercase">
                      {isUpcomingMovieSelected
                        ? 'Upcoming Release Targeting'
                        : 'Date, Format & Showtime'}
                    </h2>
                  </div>

                  {/* Date Pills (Now Showing) + Custom Date */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-zinc-300">Date</span>
                      {date && (
                        <button
                          type="button"
                          onClick={() => {
                            setDate('');
                            setShowId('');
                          }}
                          className="text-[10px] font-semibold text-amber-400 hover:text-amber-300"
                        >
                          Clear / Any Date
                        </button>
                      )}
                    </div>

                    {availableDates.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {availableDates.map(({ date: d, bookable }) => (
                          <button
                            key={d}
                            type="button"
                            onClick={() => {
                              setDate(d);
                              setShowId('');
                            }}
                            className={`rounded-xl border px-3 py-1.5 text-[11px] font-semibold transition ${
                              date === d
                                ? 'border-amber-400 bg-amber-400/15 text-amber-300 shadow-sm'
                                : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                            }`}
                          >
                            {formatDateLabel(d)} <span className="opacity-65">({bookable})</span>
                          </button>
                        ))}
                      </div>
                    )}

                    <div className="flex items-center gap-2 pt-0.5">
                      <label
                        htmlFor="future-date-input"
                        className="shrink-0 text-[11px] text-zinc-400"
                      >
                        Future Date (Day 4+):
                      </label>
                      <input
                        id="future-date-input"
                        type="date"
                        value={date}
                        onChange={(e) => {
                          setDate(e.target.value);
                          setShowId('');
                          setManualSeatIds([]);
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      />
                    </div>

                    {isFutureUnopenedDate && !isUpcomingMovieSelected && (
                      <div className="animate-card-in rounded-xl border border-sky-500/35 bg-sky-950/25 px-3 py-2 text-[11px] text-sky-200">
                        <strong>Future Date ({formatDateLabel(date)})</strong> is beyond the current
                        3-day open window — Hall, Format &amp; Seat Type are loaded from this
                        movie&apos;s live halls so you can schedule the drop now.
                      </div>
                    )}
                  </div>

                  {/* Quick "Playing in:" Hall Pills on Live Dates */}
                  {activeLiveHalls.length > 0 && (
                    <div
                      data-testid="active-halls-pills"
                      className="flex flex-wrap items-center gap-1.5 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-2.5 py-2"
                    >
                      <span className="text-[10px] font-semibold text-zinc-400">
                        Playing in:
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setHallFilter('');
                          setShowId('');
                        }}
                        className={`rounded-lg border px-2 py-0.5 text-[10px] font-semibold transition ${
                          !hallFilter
                            ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                            : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                        }`}
                      >
                        All ({liveShowsOnSelectedDate.length})
                      </button>
                      {activeLiveHalls.map((h) => {
                        const st = hallLiveStatsMap.get(h.id);
                        const active = hallFilter === h.id;
                        return (
                          <button
                            key={h.id}
                            type="button"
                            onClick={() => {
                              setHallFilter(h.id);
                              setShowId('');
                            }}
                            className={`rounded-lg border px-2 py-0.5 text-[10px] font-semibold transition ${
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

                  {/* Hall (FIRST) → Hall-Dependent Format → Time Slot */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div className="space-y-1">
                      <label
                        htmlFor="hall-filter-select"
                        className="text-xs font-medium text-zinc-300"
                      >
                        Hall ({hallsForBranch.length})
                      </label>
                      <select
                        id="hall-filter-select"
                        value={hallFilter}
                        onChange={(e) => {
                          setHallFilter(e.target.value);
                          setShowId('');
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      >
                        <option value="">Any Hall</option>
                        {hallsForBranch.map((h) => {
                          const st = hallLiveStatsMap.get(h.id);
                          const hFormats = hallFormatsMap.get(h.id);
                          const fmtTag =
                            liveShowsOnSelectedDate.length > 0 && st?.formatsOnDate.length
                              ? st.formatsOnDate.join('/')
                              : hFormats?.length
                                ? hFormats.join('/')
                                : '';
                          const statusTag =
                            liveShowsOnSelectedDate.length > 0
                              ? st && st.countOnDate > 0
                                ? ` · ${st.countOnDate} show${st.countOnDate > 1 ? 's' : ''}`
                                : ` · 0 shows${date ? ` on ${formatDateLabel(date)}` : ''}`
                              : st && st.countAnyDate > 0
                                ? ' · Currently playing'
                                : '';
                          return (
                            <option key={h.id} value={h.id}>
                              {h.name?.en ?? h.id}
                              {h.tier || h.hallType ? ` · ${h.tier ?? h.hallType}` : ''}
                              {fmtTag ? ` (${fmtTag})` : ''}
                              {statusTag}
                            </option>
                          );
                        })}
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="format-select" className="text-xs font-medium text-zinc-300">
                        Format
                      </label>
                      <select
                        id="format-select"
                        value={preferredFormat}
                        onChange={(e) => {
                          setPreferredFormat(e.target.value as ShowFormat);
                          setShowId('');
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      >
                        <option value="any">
                          Any Format ({availableFormats.join(' / ')})
                        </option>
                        {availableFormats.map((fmt) => (
                          <option key={fmt} value={fmt}>
                            {fmt}
                          </option>
                        ))}
                      </select>
                      {hallFilter && availableFormats.length === 1 && (
                        <p className="font-mono text-[10px] text-amber-300/90">
                          {activeHall?.name?.en ?? 'Selected hall'} runs {availableFormats[0]} only
                        </p>
                      )}
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="time-window-select"
                        className="text-xs font-medium text-zinc-300"
                      >
                        Time Slot
                      </label>
                      <select
                        id="time-window-select"
                        value={timeWindow}
                        onChange={(e) => {
                          setTimeWindow(e.target.value as TimeWindow);
                          setShowId('');
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      >
                        <option value="any">Any Time</option>
                        <option value="morning">Morning (&lt;12 PM)</option>
                        <option value="afternoon">Afternoon (12–5 PM)</option>
                        <option value="evening">Evening (5 PM+)</option>
                        <option value="custom">Custom Range</option>
                      </select>
                    </div>
                  </div>

                  {timeWindow === 'custom' && (
                    <div className="animate-card-in grid grid-cols-2 gap-2.5 rounded-xl border border-amber-500/35 bg-zinc-950/75 p-3">
                      <div className="space-y-1">
                        <label
                          htmlFor="time-range-start"
                          className="text-[11px] font-medium text-zinc-300"
                        >
                          From Time
                        </label>
                        <input
                          id="time-range-start"
                          type="time"
                          value={timeRangeStart}
                          onChange={(e) => {
                            setTimeRangeStart(e.target.value);
                            setShowId('');
                          }}
                          className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-amber-400"
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          htmlFor="time-range-end"
                          className="text-[11px] font-medium text-zinc-300"
                        >
                          To Time
                        </label>
                        <input
                          id="time-range-end"
                          type="time"
                          value={timeRangeEnd}
                          onChange={(e) => {
                            setTimeRangeEnd(e.target.value);
                            setShowId('');
                          }}
                          className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 font-mono text-xs text-zinc-100 outline-none focus:border-amber-400"
                        />
                      </div>
                    </div>
                  )}

                  {/* CONDITIONAL: Upcoming / Day 4+ Future Drop Options */}
                  {showFutureDropOptions ? (
                    <div className="animate-card-in space-y-3 rounded-xl border border-amber-400/35 bg-amber-950/15 p-3">
                      <p className="text-[10px] font-bold tracking-wide text-amber-300 uppercase">
                        {isUpcomingMovieSelected
                          ? 'Upcoming Drop Options'
                          : 'Future Date (Day 4+) Schedule Options'}
                      </p>

                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        {isUpcomingMovieSelected && (
                          <div className="space-y-1">
                            <label
                              htmlFor="title-keyword-input"
                              className="text-[11px] text-zinc-300"
                            >
                              Title Keyword Fallback
                            </label>
                            <input
                              id="title-keyword-input"
                              type="text"
                              placeholder="e.g. Avengers, Dune"
                              value={titleKeyword}
                              onChange={(e) => setTitleKeyword(e.target.value)}
                              className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                            />
                          </div>
                        )}
                        <div className="space-y-1">
                          <label htmlFor="date-mode-select" className="text-[11px] text-zinc-300">
                            Date Targeting
                          </label>
                          <select
                            id="date-mode-select"
                            value={dateMode}
                            onChange={(e) =>
                              setDateMode(e.target.value as 'exact' | 'any-open' | 'weekend')
                            }
                            className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                          >
                            <option value="exact">Exact Selected Date</option>
                            <option value="any-open">Any Open Date</option>
                            <option value="weekend">Weekend (Fri / Sat)</option>
                          </select>
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <p className="text-[11px] text-zinc-300">
                          Format Priority:{' '}
                          <span className="font-mono text-amber-300">
                            {formatPriority.length ? formatPriority.join(' → ') : 'Any'}
                          </span>
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {['IMAX', 'ATMOS', '3D', '2D'].map((f) => {
                            const idx = formatPriority.indexOf(f);
                            return (
                              <button
                                key={f}
                                type="button"
                                onClick={() =>
                                  setFormatPriority((prev) =>
                                    prev.includes(f) ? prev.filter((x) => x !== f) : [...prev, f]
                                  )
                                }
                                className={`rounded-lg border px-2.5 py-1 font-mono text-[10px] font-semibold transition ${
                                  idx >= 0
                                    ? 'border-amber-400 bg-amber-400/20 text-amber-200'
                                    : 'border-zinc-700 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
                                }`}
                              >
                                {idx >= 0 ? `${idx + 1}. ` : ''}
                                {f}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <p className="text-[11px] text-zinc-300">Backup Branches</p>
                        <div className="flex flex-wrap gap-1.5">
                          {venues
                            .filter((v) => v.id !== venueId)
                            .map((v) => {
                              const active = backupVenueIds.includes(v.id);
                              return (
                                <button
                                  key={v.id}
                                  type="button"
                                  onClick={() =>
                                    setBackupVenueIds((prev) =>
                                      prev.includes(v.id)
                                        ? prev.filter((x) => x !== v.id)
                                        : [...prev, v.id]
                                    )
                                  }
                                  className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
                                    active
                                      ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                                      : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200'
                                  }`}
                                >
                                  {v.shortCode}
                                </button>
                              );
                            })}
                        </div>
                      </div>
                    </div>
                  ) : (
                    /* Now Showing: Showtime Selector */
                    <div className="space-y-1">
                      <label
                        htmlFor="showtime-select"
                        className="flex items-center gap-1 text-xs font-medium text-zinc-300"
                      >
                        <Clock className="h-3 w-3 text-amber-400" /> Choose Showtime (
                        {showsForDate.length} bookable)
                      </label>
                      <select
                        id="showtime-select"
                        value={showId}
                        onChange={(e) => {
                          setShowId(e.target.value);
                          setManualSeatIds([]);
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      >
                        {showsForDate.length === 0 ? (
                          <option value="">No shows match current filters</option>
                        ) : (
                          showsForDate.map((s) => (
                            <option key={s.id} value={s.id}>
                              {formatShowTime12h(s.time)} · {s.format} ·{' '}
                              {hallNameMap.get(s.hallId) ?? 'Hall'} · {s.availableSeats}/
                              {s.totalSeats} seats
                            </option>
                          ))
                        )}
                      </select>
                      {hasLiveFilterMismatch && (
                        <div
                          data-testid="hall-mismatch-banner"
                          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/45 bg-amber-950/30 px-3 py-2 text-[11px] text-amber-200"
                        >
                          <span>
                            {hallFilter
                              ? `${hallNameMap.get(hallFilter) ?? 'Selected hall'} has 0 shows${
                                  date ? ` on ${formatDateLabel(date)}` : ''
                                } for this movie.`
                              : 'No shows match the selected format/time filters.'}
                          </span>
                          {suggestedActiveHall && (
                            <button
                              type="button"
                              data-testid="switch-active-hall-btn"
                              onClick={() => {
                                setHallFilter(suggestedActiveHall.id);
                                setPreferredFormat('any');
                                setTimeWindow('any');
                                setShowId('');
                              }}
                              className="rounded-lg bg-amber-400 px-2.5 py-1 text-[10px] font-bold text-zinc-950 transition hover:bg-amber-300"
                            >
                              Switch to {suggestedActiveHall.name?.en ?? 'Active Hall'} (
                              {hallLiveStatsMap.get(suggestedActiveHall.id)?.formatsOnDate.join('/') ||
                                'Live'}{' '}
                              · {hallLiveStatsMap.get(suggestedActiveHall.id)?.countOnDate ?? 1})
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* STEP 3 — Seat Type & Preferences + LIVE SEAT MAP DIRECTLY BELOW */}
              {(selectedMovie || unlistedMode) && (
                <section className="animate-step-in space-y-3.5 rounded-2xl border border-zinc-800/90 bg-zinc-900/75 p-4 shadow-sm transition hover:border-zinc-700/80">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-amber-400/15 font-mono text-[11px] font-bold text-amber-400">
                        3
                      </span>
                      <Armchair className="h-4 w-4 text-amber-400" />
                      <h2 className="text-xs font-bold tracking-wide text-zinc-100 uppercase">
                        Seat Type, Count &amp; Live Seat Map
                      </h2>
                    </div>
                    {(manualSeatIds.length > 0 || secondarySeatIds.length > 0) && (
                      <button
                        type="button"
                        onClick={() => {
                          setManualSeatIds([]);
                          setSecondarySeatIds([]);
                          setSeatCount(1);
                        }}
                        className="text-[10px] font-semibold text-amber-400 hover:text-amber-300"
                      >
                        Clear Picks ({manualSeatIds.length + secondarySeatIds.length})
                      </button>
                    )}
                  </div>

                  {/* Seat Controls FIRST */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div className="space-y-1">
                      <label
                        htmlFor="category-select"
                        className="text-xs font-medium text-zinc-300"
                      >
                        Seat Type / Category
                      </label>
                      <select
                        id="category-select"
                        value={category}
                        onChange={(e) => setCategory(e.target.value)}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      >
                        <option value="any">
                          Any Seat Type
                          {activeHall?.tier ? ` (${activeHall.tier} Hall)` : ''}
                        </option>
                        {seatCategoryOptions.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                            {opt.price ? ` (${formatBdt(opt.price)})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="seat-count-input"
                        className="text-xs font-medium text-zinc-300"
                      >
                        Seat Count
                      </label>
                      <input
                        id="seat-count-input"
                        type="number"
                        min={1}
                        max={10}
                        value={seatCount}
                        onChange={(e) =>
                          setSeatCount(Math.max(1, Math.min(10, Number(e.target.value) || 1)))
                        }
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      />
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="zone-select" className="text-xs font-medium text-zinc-300">
                        Zone
                      </label>
                      <select
                        id="zone-select"
                        value={zone}
                        onChange={(e) => setZone(e.target.value as SeatZone)}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      >
                        <option value="middle">Middle</option>
                        <option value="back">Back</option>
                        <option value="front">Front</option>
                        <option value="any">Any Zone</option>
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800/80 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-300">
                    <div className="flex flex-wrap items-center gap-3">
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={cascadeFallback}
                          onChange={(e) => setCascadeFallback(e.target.checked)}
                          className="accent-amber-400"
                        />
                        Cascade fallback
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={fallbackToAnyCategory}
                          onChange={(e) => setFallbackToAnyCategory(e.target.checked)}
                          className="accent-amber-400"
                        />
                        Any category
                      </label>
                      <label className="flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          checked={allowNonContiguous}
                          onChange={(e) => setAllowNonContiguous(e.target.checked)}
                          className="accent-amber-400"
                        />
                        Split seats
                      </label>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <label htmlFor="max-budget-input" className="text-[11px] text-zinc-400">
                        Max ৳:
                      </label>
                      <input
                        id="max-budget-input"
                        type="number"
                        min={0}
                        placeholder="0"
                        value={maxTotalBdt}
                        onChange={(e) => setMaxTotalBdt(Math.max(0, Number(e.target.value) || 0))}
                        className="w-24 rounded-lg border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      />
                    </div>
                  </div>

                  {/* LIVE SEAT MAP OR FUTURE-DATE HALL BLUEPRINT DIRECTLY BELOW SEAT TYPE CONTROLS */}
                  {effectiveMapShow ? (
                    <div className="animate-card-in pt-1">
                      <MiniSeatMap
                        seats={displaySeats}
                        loading={seatsLoading}
                        selectedSeatIds={manualSeatIds}
                        secondarySeatIds={secondarySeatIds}
                        activeChoiceTab={activeChoiceTab}
                        onChangeChoiceTab={setActiveChoiceTab}
                        seatCount={seatCount}
                        onRefresh={() => void loadAvailability(effectiveMapShow.id)}
                        autoRefresh={seatMapAutoRefresh}
                        onToggleAutoRefresh={setSeatMapAutoRefresh}
                        hasBackupAccount={Boolean(settings?.backupAuth?.authenticated)}
                        useBackupDualFire={useBackupDualFire}
                        onToggleBackupDualFire={setUseBackupDualFire}
                        backupFireDelayMs={backupFireDelayMs}
                        onChangeBackupFireDelayMs={setBackupFireDelayMs}
                        onOpenSettings={() => switchTab('settings')}
                        orientation={availability?.orientation}
                        aisleLayout={availability?.aisleLayout}
                        sectionBands={availability?.sectionBands}
                        pricing={effectiveMapShow.pricing}
                        hallTier={activeHall?.tier ?? activeHall?.hallType}
                        activeCategory={category}
                        isBlueprintMode={isBlueprintMap}
                        blueprintHallLabel={
                          activeHall
                            ? `${activeHall.name?.en ?? activeHall.id}${hallFilter ? '' : ' (pick a specific Hall in Step 2 for exact match)'}`
                            : undefined
                        }
                        onToggleSeat={(id) => {
                          if (activeChoiceTab === 'primary') {
                            setSecondarySeatIds((sec) => sec.filter((s) => s !== id));
                            setManualSeatIds((prev) => {
                              const next = prev.includes(id)
                                ? prev.filter((s) => s !== id)
                                : [...prev, id].slice(0, 10);
                              setSeatCount(Math.max(1, next.length));
                              return next;
                            });
                          } else {
                            setManualSeatIds((pri) => pri.filter((s) => s !== id));
                            setSecondarySeatIds((prev) => {
                              const next = prev.includes(id)
                                ? prev.filter((s) => s !== id)
                                : [...prev, id].slice(0, 10);
                              if (manualSeatIds.length === 0) {
                                setSeatCount(Math.max(1, next.length));
                              }
                              return next;
                            });
                          }
                        }}
                      />
                    </div>
                  ) : hasLiveFilterMismatch ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/25 px-3 py-4 text-[11px] text-amber-200">
                      <span>
                        Selected Hall/Filters have 0 live shows on this date — pick an active hall
                        above to load its live seat map.
                      </span>
                      {suggestedActiveHall && (
                        <button
                          type="button"
                          onClick={() => {
                            setHallFilter(suggestedActiveHall.id);
                            setPreferredFormat('any');
                            setTimeWindow('any');
                            setShowId('');
                          }}
                          className="rounded-lg bg-amber-400 px-2.5 py-1 text-[10px] font-bold text-zinc-950 transition hover:bg-amber-300"
                        >
                          Show {suggestedActiveHall.name?.en ?? 'Active Hall'} Seat Map
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 px-3 py-4 text-center text-[11px] text-zinc-400">
                      Pick a Branch &amp; Hall in Steps 1–2 to load the Hall Blueprint seat map for
                      this future date.
                    </div>
                  )}
                </section>
              )}

              {/* STEP 4 — Payment & Launch Mode */}
              {(selectedMovie || unlistedMode) && (
                <section className="animate-step-in space-y-3.5 rounded-2xl border border-amber-400/25 bg-zinc-900/75 p-4 shadow-sm">
                  <div className="flex items-center gap-2">
                    <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-amber-400/15 font-mono text-[11px] font-bold text-amber-400">
                      4
                    </span>
                    <Timer className="h-4 w-4 text-amber-400" />
                    <h2 className="text-xs font-bold tracking-wide text-zinc-100 uppercase">
                      Payment Output &amp; Launch
                    </h2>
                  </div>

                  {/* Payment Method Cards */}
                  <div className="grid grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setPaymentMethod('sslcommerz-banglaqr')}
                      className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                        paymentMethod === 'sslcommerz-banglaqr'
                          ? 'border-amber-400 bg-amber-400/15 text-white shadow-sm'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                      }`}
                    >
                      <QrCode
                        className={`h-4 w-4 shrink-0 ${
                          paymentMethod === 'sslcommerz-banglaqr'
                            ? 'text-amber-400'
                            : 'text-zinc-500'
                        }`}
                      />
                      <div>
                        <p className="text-xs font-bold">Bangla QR</p>
                        <p className="text-[10px] text-zinc-400">bKash / Nagad QR Image</p>
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setPaymentMethod('sslcommerz')}
                      className={`flex items-center gap-2.5 rounded-xl border p-3 text-left transition ${
                        paymentMethod === 'sslcommerz'
                          ? 'border-amber-400 bg-amber-400/15 text-white shadow-sm'
                          : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                      }`}
                    >
                      <CreditCard
                        className={`h-4 w-4 shrink-0 ${
                          paymentMethod === 'sslcommerz' ? 'text-amber-400' : 'text-zinc-500'
                        }`}
                      />
                      <div>
                        <p className="text-xs font-bold">SSLCommerz Link</p>
                        <p className="text-[10px] text-zinc-400">Cards, MFS &amp; Direct Link</p>
                      </div>
                    </button>
                  </div>

                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label htmlFor="phone-input" className="text-xs font-medium text-zinc-300">
                        BD Phone (optional)
                      </label>
                      <input
                        id="phone-input"
                        type="tel"
                        placeholder="017XXXXXXXX (auto-saved)"
                        value={phone}
                        onChange={(e) => handlePhoneChange(e.target.value)}
                        onBlur={(e) => persistPhoneToServer(e.target.value)}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      />
                    </div>

                    <div className="space-y-1">
                      <label
                        htmlFor="task-label-input"
                        className="text-xs font-medium text-zinc-300"
                      >
                        Task Name (optional)
                      </label>
                      <input
                        id="task-label-input"
                        type="text"
                        placeholder="e.g. Friday Evening IMAX"
                        value={label}
                        onChange={(e) => setLabel(e.target.value)}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      />
                    </div>
                  </div>

                  {/* Launch Mode Segmented Toggle */}
                  <div className="grid grid-cols-2 gap-1 rounded-xl border border-zinc-800 bg-zinc-950 p-1">
                    <button
                      type="button"
                      onClick={() => setLaunchMode('now')}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold transition ${
                        launchMode === 'now'
                          ? 'bg-amber-400 text-zinc-950 shadow'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <Rocket className="h-3.5 w-3.5" />
                      Book Now (Instant)
                    </button>
                    <button
                      type="button"
                      onClick={() => setLaunchMode('schedule')}
                      className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold transition ${
                        launchMode === 'schedule'
                          ? 'bg-amber-400 text-zinc-950 shadow'
                          : 'text-zinc-400 hover:text-zinc-200'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Schedule for Later
                    </button>
                  </div>

                  {launchMode === 'schedule' && (
                    <div className="animate-card-in space-y-2 rounded-xl border border-sky-500/30 bg-sky-950/15 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label
                          htmlFor="schedule-time-input"
                          className="text-xs font-semibold text-sky-200"
                        >
                          Start At (T-5m Telegram Pre-Alert)
                        </label>
                        <div className="flex flex-wrap gap-1">
                          {(
                            [
                              ['10m', '+10m'],
                              ['30m', '+30m'],
                              ['1h', '+1h'],
                              ['tomorrow10am', 'Tmrw 10AM'],
                            ] as const
                          ).map(([id, text]) => (
                            <button
                              key={id}
                              type="button"
                              onClick={() => setSchedulePreset(id)}
                              className="rounded-md border border-sky-500/35 bg-zinc-950 px-2 py-0.5 font-mono text-[10px] font-semibold text-sky-300 transition hover:bg-sky-500/20"
                            >
                              {text}
                            </button>
                          ))}
                        </div>
                      </div>
                      <input
                        id="schedule-time-input"
                        type="datetime-local"
                        value={scheduledAtLocal}
                        onChange={(e) => setScheduledAtLocal(e.target.value)}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                      />

                      <div className="space-y-1 pt-1 text-[11px]">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <label
                            htmlFor="pre-fire-lead-input"
                            className="font-medium text-sky-200"
                          >
                            Server-Time Pre-Fire Lead (ms)
                          </label>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <input
                              id="pre-fire-lead-input"
                              data-testid="pre-fire-lead-input"
                              type="number"
                              min={0}
                              max={3000}
                              step={50}
                              value={preFireLeadMs}
                              onChange={(e) =>
                                setPreFireLeadMs(
                                  Math.max(0, Math.min(3000, Number(e.target.value) || 0))
                                )
                              }
                              className="w-20 rounded-lg border border-sky-500/40 bg-zinc-950 px-2 py-1 font-mono text-xs text-sky-200 outline-none focus:border-amber-400"
                            />
                            <button
                              type="button"
                              data-testid="benchmark-lead-btn"
                              disabled={benchmarkingLead}
                              onClick={() => void handleBenchmarkLead()}
                              className="rounded-lg border border-emerald-500/40 bg-emerald-950/40 px-2 py-1 font-mono text-[10px] font-semibold text-emerald-200 transition hover:bg-emerald-900/50 disabled:opacity-50"
                            >
                              {benchmarkingLead ? 'Measuring...' : 'Measure & Apply'}
                            </button>
                          </div>
                        </div>
                        {benchmarkSummary && (
                          <p
                            data-testid="benchmark-summary"
                            className="font-mono text-[10px] text-emerald-300"
                          >
                            {benchmarkSummary}
                          </p>
                        )}
                      </div>
                      {duplicateScheduledTask && (
                        <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-950/30 px-2.5 py-2 text-[11px] text-amber-200">
                          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-400" />
                          <span>
                            <strong>Duplicate task warning:</strong> &ldquo;
                            {duplicateScheduledTask.label}&rdquo; is already {duplicateScheduledTask.status}{' '}
                            for this movie &amp; branch.
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Live Payment Total Price Bar */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-400/35 bg-amber-400/10 px-3.5 py-2.5">
                    <div>
                      <p className="font-mono text-[10px] font-bold tracking-wide text-amber-300 uppercase">
                        Estimated Total Price
                      </p>
                      <p className="text-[11px] text-zinc-300">{priceEstimate.subtext}</p>
                    </div>
                    <div className="text-right">
                      <p
                        data-testid="payment-total-price"
                        className="font-mono text-base font-extrabold text-amber-300"
                      >
                        {priceEstimate.display}
                      </p>
                      {maxTotalBdt > 0 && priceEstimate.minPaisa > maxTotalBdt * 100 && (
                        <p className="font-mono text-[10px] font-semibold text-rose-300">
                          Above Max ৳{maxTotalBdt} cap!
                        </p>
                      )}
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={submittingTask}
                    onClick={() => void handleSubmitTask()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-amber-400 to-amber-500 px-4 py-3 text-xs font-extrabold text-zinc-950 shadow-lg shadow-amber-500/20 transition hover:from-amber-300 hover:to-amber-400 disabled:opacity-50"
                  >
                    {launchMode === 'now' ? (
                      <>
                        <Rocket className="h-4 w-4" />
                        {submittingTask ? 'Locking Seats...' : 'Book Now & Generate Payment'}
                      </>
                    ) : (
                      <>
                        <Sparkles className="h-4 w-4" />
                        {submittingTask ? 'Scheduling Task...' : 'Create Scheduled Task'}
                      </>
                    )}
                  </button>
                </section>
              )}
            </div>

            {/* RIGHT COLUMN: Single Active Payment Card, Status-Tabbed Tasks & Live Logs */}
            <div className="space-y-4 lg:col-span-5">
              {(activeHandoff || activeBackupHandoff) && !(activeHandoff && activeBackupHandoff) && (
                <div className="animate-card-in space-y-2">
                  <DualPaymentDeck
                    primaryHandoff={activeHandoff ?? undefined}
                    backupHandoff={activeBackupHandoff ?? undefined}
                    backupStatusReason={activeBackupReason}
                    releasingAccount={releasingAccount}
                    switchingAccount={switchingAccount}
                    relocking={relockingNext}
                    onSwitchToCard={handleSwitchHandoffToCard}
                    onRelockNext={handleRelockNext}
                    onReleaseHold={handleReleaseHandoff}
                    onDismiss={() => {
                      setActiveHandoff(null);
                      setActiveBackupHandoff(null);
                    }}
                  />
                  {(activeHandoff?.taskId ?? activeBackupHandoff?.taskId) && (
                    <button
                      type="button"
                      onClick={() =>
                        onNavigate(`/tasks/${activeHandoff?.taskId ?? activeBackupHandoff?.taskId}`)
                      }
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-amber-400/35 bg-zinc-900 px-3 py-2 text-xs font-semibold text-amber-300 transition hover:bg-amber-400/15"
                    >
                      Open Dedicated Task Page
                      <ArrowUpRight className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              )}

              <TasksPanel
                tasks={tasks}
                venues={venues}
                halls={halls}
                onRunNow={async (id) => {
                  try {
                    await runTaskNow(id);
                  } catch (err) {
                    reportClientError('run-task', err);
                  }
                }}
                onToggleStatus={async (id, next) => {
                  try {
                    await toggleTaskStatus(id, next);
                  } catch (err) {
                    reportClientError('toggle-task', err);
                  }
                }}
                onDelete={async (id) => {
                  try {
                    await deleteTask(id);
                  } catch (err) {
                    reportClientError('delete-task', err);
                  }
                }}
                onSelectHandoff={(h) => setActiveHandoff(h)}
                onOpenTaskPage={(id) => onNavigate(`/tasks/${id}`)}
              />

              <AuditLogPanel logs={logs} />
            </div>
          </div>
        </main>
      )}
      {/* Schedule Confirmation Summary Modal */}
      <ScheduleConfirmModal
        summary={pendingScheduleSummary}
        submitting={submittingTask}
        onCancel={() => setPendingScheduleSummary(null)}
        onConfirm={() => void executeCreateTask(false)}
      />
    </div>
  );
}
