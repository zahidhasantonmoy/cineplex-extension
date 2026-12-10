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
import type {
  AppErrorEvent,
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
import { PaymentHandoffCard } from '../../components/PaymentHandoffCard';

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
    setActiveHandoff,
    createTask,
    runTaskNow,
    toggleTaskStatus,
    releaseHold,
    deleteTask,
  } = useTasks(handleAuthUpdated, pushError);

  // Live Catalog
  const [venues, setVenues] = useState<Venue[]>([]);
  const [halls, setHalls] = useState<Hall[]>([]);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<Showtime[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const autoSyncSec = settings?.defaults.autoSyncSec ?? 10;
  const [syncCountdown, setSyncCountdown] = useState(autoSyncSec);

  // Draft Booking / Task Form State
  const defaultsAppliedRef = useRef(false);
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
  const [phone, setPhone] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('sslcommerz-banglaqr');
  const [launchMode, setLaunchMode] = useState<'now' | 'schedule'>('now');
  const [scheduledAtLocal, setScheduledAtLocal] = useState('');
  const [submittingTask, setSubmittingTask] = useState(false);

  // Live Seat Map & Hall Seat Map (for hall-derived seat types)
  const [availability, setAvailability] = useState<AvailabilityResponse | null>(null);
  const [seatsLoading, setSeatsLoading] = useState(false);
  const [manualSeatIds, setManualSeatIds] = useState<string[]>([]);
  const [hallSeatMap, setHallSeatMap] = useState<HallSeatMap | null>(null);
  const [readiness, setReadiness] = useState<ReadinessReport | null>(null);
  const [readinessBusy, setReadinessBusy] = useState(false);
  const [switchingToCard, setSwitchingToCard] = useState(false);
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
    if (d.phone) setPhone(d.phone);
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
        const data = await apiFetch<{
          venues: Venue[];
          halls: Hall[];
          movies: Movie[];
          shows: Showtime[];
        }>('/api/catalog/bootstrap');
        setVenues(data.venues);
        setHalls(data.halls);
        setMovies(data.movies);
        setShows(data.shows);

        setVenueId((curr) =>
          curr && data.venues.some((v) => v.id === curr)
            ? curr
            : (data.venues.find((v) => v.shortCode === 'BSC')?.id ?? data.venues[0]?.id ?? '')
        );
        setMovieId((curr) =>
          curr && data.movies.some((m) => m.id === curr) ? curr : (data.movies[0]?.id ?? '')
        );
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

  // Strictly true ONLY when an upcoming movie (no shows yet) is selected
  const isUpcomingMovieSelected = useMemo(() => {
    if (!selectedMovie) return false;
    return (
      Boolean(selectedMovie.isUpcoming && !selectedMovie.isNowShowing) ||
      (showsForMovieAndBranch.length === 0 && otherBranchesForMovie.length === 0)
    );
  }, [selectedMovie, showsForMovieAndBranch.length, otherBranchesForMovie.length]);

  // Auto-switch launch mode to 'schedule' when user selects an upcoming movie
  useEffect(() => {
    if (isUpcomingMovieSelected) {
      setLaunchMode('schedule');
    }
  }, [isUpcomingMovieSelected]);

  const availableDates = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of showsForMovieAndBranch) {
      map.set(s.date, (map.get(s.date) ?? 0) + (isShowBookable(s) ? 1 : 0));
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([d, bookable]) => ({ date: d, bookable }));
  }, [showsForMovieAndBranch]);

  useEffect(() => {
    if (availableDates.length > 0 && (!date || !availableDates.some((d) => d.date === date))) {
      if (!isUpcomingMovieSelected) {
        setDate(availableDates[0].date);
        setShowId('');
      }
    }
  }, [availableDates, date, isUpcomingMovieSelected]);

  const hallNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of halls) map.set(h.id, h.name?.en ?? h.id);
    return map;
  }, [halls]);

  const hallsForBranch = useMemo(
    () => halls.filter((h) => !venueId || h.venueId === venueId),
    [halls, venueId]
  );

  const showsForDate = useMemo(
    () =>
      showsForMovieAndBranch
        .filter(
          (s) =>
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

  const activeHall = useMemo(() => {
    const targetHallId = selectedShow?.hallId || hallFilter;
    if (!targetHallId) return null;
    return halls.find((h) => h.id === targetHallId) ?? null;
  }, [halls, selectedShow?.hallId, hallFilter]);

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

  // Dynamic Seat Type options derived from Selected Show pricing OR Selected Hall's seat-map sections
  const seatCategoryOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; price?: number }>();
    for (const p of selectedShow?.pricing ?? []) {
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
  }, [selectedShow?.pricing, hallSeatMap]);

  useEffect(() => {
    if (!showId) {
      setAvailability(null);
      return;
    }
    let cancelled = false;
    setSeatsLoading(true);
    void apiFetch<AvailabilityResponse>(`/api/catalog/shows/${showId}/availability`)
      .then((res) => {
        if (!cancelled) setAvailability(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setAvailability(null);
          reportClientError('availability', err);
        }
      })
      .finally(() => {
        if (!cancelled) setSeatsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [showId, reportClientError]);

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

  const handleSwitchHandoffToCard = async (taskId: string) => {
    setSwitchingToCard(true);
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${taskId}/switch-to-card`, {
        method: 'POST',
      });
      if (res.task.handoff) {
        setActiveHandoff(res.task.handoff);
      }
      setFormBanner({
        type: 'ok',
        text: 'Switched Bangla QR → SSLCommerz Card Link (seat hold kept)!',
        taskId,
      });
    } catch (err) {
      reportClientError('switch-to-card', err);
    } finally {
      setSwitchingToCard(false);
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

  const handleSubmitTask = async () => {
    setFormBanner(null);
    const runImmediately = launchMode === 'now';

    if (!runImmediately) {
      const parsed = scheduledAtLocal ? Date.parse(scheduledAtLocal) : Number.NaN;
      if (!scheduledAtLocal || Number.isNaN(parsed) || parsed <= Date.now() + 15_000) {
        pushError({
          id: crypto.randomUUID(),
          source: 'schedule',
          code: 'INVALID_SCHEDULE_TIME',
          error: 'Future schedule time required',
          detail: 'Pick a "Start At" date & time at least 1 minute in the future, or switch to Book Now.',
          timestamp: new Date().toISOString(),
        });
        return;
      }
    }

    setSubmittingTask(true);
    try {
      const movieTitle = selectedMovie?.title?.en ?? 'Movie';
      const taskLabel = label.trim() || `${movieTitle} (${date || dateMode})`;
      const scheduledIso = scheduledAtLocal ? new Date(scheduledAtLocal).toISOString() : '';

      const { task, telegramWarning } = await createTask({
        label: taskLabel,
        venueId,
        backupVenueIds: isUpcomingMovieSelected ? backupVenueIds : [],
        movieId,
        titleKeyword: isUpcomingMovieSelected ? titleKeyword : '',
        date,
        dateMode: isUpcomingMovieSelected ? dateMode : 'exact',
        timeWindow,
        timeRangeStart,
        timeRangeEnd,
        preferredFormat,
        formatPriority: isUpcomingMovieSelected ? formatPriority : undefined,
        hallFilter,
        category,
        seatCount,
        zone,
        manualSeatIds: manualSeatIds.length > 0 ? manualSeatIds : undefined,
        allowNonContiguous,
        fallbackToAnyCategory,
        cascadeFallback,
        maxTotalPaisa: maxTotalBdt > 0 ? Math.round(maxTotalBdt * 100) : 0,
        phone,
        paymentMethod,
        status: runImmediately ? 'paused' : 'scheduled',
        scheduledAt: runImmediately ? new Date().toISOString() : scheduledIso,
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
      setLabel('');
    } catch (err) {
      reportClientError('create-task', err);
    } finally {
      setSubmittingTask(false);
    }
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
          onBrowserLogin={startBrowserLogin}
          onSaveDefaults={saveDefaults}
          onTestTelegram={testTelegram}
        />
      ) : (
        <main className="mx-auto max-w-7xl space-y-4 p-4">
          {/* Quick Status Strip + Check Readiness */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="grid flex-1 grid-cols-3 gap-2.5 sm:max-w-lg">
              <div className="rounded-xl border border-sky-500/25 bg-zinc-900/70 px-3 py-2">
                <p className="font-mono text-[10px] text-sky-300 uppercase">Scheduled</p>
                <p className="font-mono text-base font-bold text-white">{taskStats.scheduled}</p>
              </div>
              <div className="rounded-xl border border-amber-400/25 bg-zinc-900/70 px-3 py-2">
                <p className="font-mono text-[10px] text-amber-300 uppercase">Pay Ready</p>
                <p className="font-mono text-base font-bold text-white">{taskStats.held}</p>
              </div>
              <div className="rounded-xl border border-emerald-500/25 bg-zinc-900/70 px-3 py-2">
                <p className="font-mono text-[10px] text-emerald-300 uppercase">Successful</p>
                <p className="font-mono text-base font-bold text-white">{taskStats.completed}</p>
              </div>
            </div>

            <button
              type="button"
              disabled={readinessBusy}
              onClick={() => void handleRunReadiness()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-950/35 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-900/45 disabled:opacity-50"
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
                    <label htmlFor="branch-select" className="text-xs font-medium text-zinc-300">
                      Branch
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
                          setMovieId(e.target.value);
                          setDate('');
                          setShowId('');
                          setManualSeatIds([]);
                        }}
                        className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400"
                      >
                        {movies.length === 0 && <option value="">Loading movies...</option>}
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

              {/* STEP 2 — Date, Format & Showtime (Progressive: appears once movie selected) */}
              {selectedMovie && (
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

                    {isUpcomingMovieSelected && (
                      <div className="flex items-center gap-2 pt-0.5">
                        <label
                          htmlFor="future-date-input"
                          className="shrink-0 text-[11px] text-zinc-400"
                        >
                          Target Release Date:
                        </label>
                        <input
                          id="future-date-input"
                          type="date"
                          value={date}
                          onChange={(e) => {
                            setDate(e.target.value);
                            setShowId('');
                          }}
                          className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                        />
                      </div>
                    )}
                  </div>

                  {/* Format, Time Slot & Hall */}
                  <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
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
                        <option value="any">Any Format</option>
                        <option value="3D">3D</option>
                        <option value="2D">2D</option>
                      </select>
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
                        {hallsForBranch.map((h) => (
                          <option key={h.id} value={h.id}>
                            {h.name?.en ?? h.id}
                            {h.tier || h.hallType ? ` · ${h.tier ?? h.hallType}` : ''}
                            {h.capacity || h.totalSeats ? ` (${h.capacity ?? h.totalSeats} seats)` : ''}
                          </option>
                        ))}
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

                  {/* CONDITIONAL: Upcoming-Only Options (HIDDEN for Now Showing movies!) */}
                  {isUpcomingMovieSelected ? (
                    <div className="animate-card-in space-y-3 rounded-xl border border-amber-400/35 bg-amber-950/15 p-3">
                      <p className="text-[10px] font-bold tracking-wide text-amber-300 uppercase">
                        Upcoming Drop Options
                      </p>

                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
                        {showsForDate.length} available)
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
                    </div>
                  )}
                </section>
              )}

              {/* STEP 3 — Seat Type & Preferences + LIVE SEAT MAP DIRECTLY BELOW */}
              {selectedMovie && (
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
                    {manualSeatIds.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setManualSeatIds([])}
                        className="text-[10px] font-semibold text-amber-400 hover:text-amber-300"
                      >
                        Clear Manual ({manualSeatIds.length})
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

                  {/* LIVE SEAT MAP DIRECTLY BELOW SEAT TYPE CONTROLS */}
                  {!isUpcomingMovieSelected && selectedShow && (
                    <div className="animate-card-in pt-1">
                      <MiniSeatMap
                        seats={availability?.seats ?? []}
                        loading={seatsLoading}
                        selectedSeatIds={manualSeatIds}
                        orientation={availability?.orientation}
                        aisleLayout={availability?.aisleLayout}
                        sectionBands={availability?.sectionBands}
                        pricing={selectedShow.pricing}
                        hallTier={activeHall?.tier ?? activeHall?.hallType}
                        activeCategory={category}
                        onToggleSeat={(id) =>
                          setManualSeatIds((prev) =>
                            prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]
                          )
                        }
                      />
                    </div>
                  )}
                </section>
              )}

              {/* STEP 4 — Payment & Launch Mode */}
              {selectedMovie && (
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
                        placeholder="017XXXXXXXX"
                        value={phone}
                        onChange={(e) => setPhone(e.target.value)}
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

            {/* RIGHT COLUMN: Active Payment Card, Status-Tabbed Tasks & Live Logs */}
            <div className="space-y-4 lg:col-span-5">
              {activeHandoff && (
                <div className="animate-card-in space-y-2">
                  <PaymentHandoffCard
                    handoff={activeHandoff}
                    switchingToCard={switchingToCard}
                    onSwitchToCard={handleSwitchHandoffToCard}
                    onReleaseHold={async (id) => {
                      try {
                        await releaseHold(id);
                      } catch (err) {
                        reportClientError('release-hold', err);
                      }
                    }}
                    onDismiss={() => setActiveHandoff(null)}
                  />
                  {activeHandoff.taskId && (
                    <button
                      type="button"
                      onClick={() => onNavigate(`/tasks/${activeHandoff.taskId}`)}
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
    </div>
  );
}
