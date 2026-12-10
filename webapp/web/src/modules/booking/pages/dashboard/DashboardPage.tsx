import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Armchair,
  Calendar,
  Clock,
  Film,
  LayoutDashboard,
  LogOut,
  MapPin,
  RefreshCw,
  Rocket,
  Settings as SettingsIcon,
  Sparkles,
  Ticket,
} from 'lucide-react';
import { SettingsPage, useSettings } from '@/modules/settings';
import { AuditLogPanel, TasksPanel, useTasks } from '@/modules/tasks';
import { ApiClientError, apiFetch } from '@/shared/api-client/client';
import { ErrorCenter } from '@/shared/components/ErrorCenter';
import type {
  AppErrorEvent,
  AuthSessionState,
  AvailabilityResponse,
  Hall,
  Movie,
  PaymentMethod,
  Seat,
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
  username?: string;
  onLogout: () => Promise<void>;
  onSessionExpired: () => void;
}

export function DashboardPage({ username, onLogout, onSessionExpired }: DashboardPageProps) {
  const [activeTab, setActiveTab] = useState<'dashboard' | 'settings'>('dashboard');
  const [errors, setErrors] = useState<AppErrorEvent[]>([]);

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
  const [formatPriorityText, setFormatPriorityText] = useState('IMAX, ATMOS, 3D, 2D');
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
  const [scheduledAtLocal, setScheduledAtLocal] = useState('');

  // Live Seat Map
  const [seats, setSeats] = useState<Seat[]>([]);
  const [seatsLoading, setSeatsLoading] = useState(false);
  const [manualSeatIds, setManualSeatIds] = useState<string[]>([]);
  const [formBanner, setFormBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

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

  // Live Auto-Sync every N seconds (like the extension)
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

  // Movie grouping: Now Showing at selected branch vs Other Branches vs Upcoming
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

  const currentVenue = useMemo(() => venues.find((v) => v.id === venueId) ?? null, [venues, venueId]);
  const selectedMovie = useMemo(() => movies.find((m) => m.id === movieId) ?? null, [movies, movieId]);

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
    () => shows.filter((s) => (!movieId || s.movieId === movieId) && (!venueId || s.venueId === venueId)),
    [shows, movieId, venueId]
  );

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
    if (availableDates.length > 0 && !date) {
      setDate(availableDates[0].date);
      setShowId('');
    }
  }, [availableDates, date]);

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
              (hallNameMap.get(s.hallId) ?? '').toLowerCase().includes(hallFilter.trim().toLowerCase()))
        )
        .sort((a, b) => a.time.localeCompare(b.time)),
    [showsForMovieAndBranch, date, timeWindow, timeRangeStart, timeRangeEnd, preferredFormat, hallFilter, hallNameMap]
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

  const selectedShow = useMemo(() => showsForDate.find((s) => s.id === showId), [showsForDate, showId]);

  useEffect(() => {
    if (!showId) {
      setSeats([]);
      return;
    }
    let cancelled = false;
    setSeatsLoading(true);
    void apiFetch<AvailabilityResponse>(`/api/catalog/shows/${showId}/availability`)
      .then((res) => {
        if (!cancelled) setSeats(res.seats);
      })
      .catch((err) => {
        if (!cancelled) {
          setSeats([]);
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

  const isUpcomingOrElsewhere =
    Boolean(selectedMovie?.isUpcoming && !selectedMovie?.isNowShowing) ||
    showsForMovieAndBranch.length === 0;

  const handleCreateTask = async (runImmediately: boolean) => {
    setFormBanner(null);
    try {
      const movieTitle = selectedMovie?.title?.en ?? 'Movie';
      const taskLabel = label.trim() || `${movieTitle} (${date || dateMode})`;
      const scheduledIso = scheduledAtLocal ? new Date(scheduledAtLocal).toISOString() : '';
      const formatPriority = formatPriorityText
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      const { task, telegramWarning } = await createTask({
        label: taskLabel,
        venueId,
        backupVenueIds,
        movieId,
        titleKeyword,
        date,
        dateMode,
        timeWindow,
        timeRangeStart,
        timeRangeEnd,
        preferredFormat,
        formatPriority,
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
        setFormBanner({ type: 'ok', text: `Task "${task.label}" executed!` });
      } else {
        setFormBanner({
          type: 'ok',
          text: telegramWarning
            ? `Task "${task.label}" scheduled. (${telegramWarning})`
            : `Task "${task.label}" scheduled & Telegram notified!`,
        });
      }
      setLabel('');
    } catch (err) {
      reportClientError('create-task', err);
    }
  };

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Header */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-4">
            <div className="flex items-center gap-2.5">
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
            </div>

            {/* Navigation Tabs */}
            <nav aria-label="Main navigation" className="flex items-center gap-1 rounded-xl border border-zinc-800 bg-zinc-900 p-1">
              <button
                type="button"
                onClick={() => setActiveTab('dashboard')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  activeTab === 'dashboard'
                    ? 'bg-amber-400 text-zinc-950'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <LayoutDashboard className="h-3.5 w-3.5" />
                Dashboard
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                  activeTab === 'settings'
                    ? 'bg-amber-400 text-zinc-950'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                <SettingsIcon className="h-3.5 w-3.5" />
                Settings
              </button>
            </nav>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold ${
                settings?.auth.authenticated
                  ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                  : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
              }`}
            >
              {settings?.auth.authenticated ? 'SC Auth: Active' : 'SC Auth: Needed'}
            </span>
            <span
              className={`rounded-full border px-2.5 py-1 font-mono text-[10px] font-semibold ${
                settings?.telegramConfigured
                  ? 'border-sky-500/40 bg-sky-500/15 text-sky-300'
                  : 'border-rose-500/40 bg-rose-500/15 text-rose-300'
              }`}
            >
              {settings?.telegramConfigured ? 'TG: .env ON' : 'TG: .env Missing'}
            </span>
            <button
              type="button"
              onClick={() => setAutoSyncEnabled((v) => !v)}
              title="Toggle 10s live auto-sync"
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
              className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:border-amber-400 hover:text-amber-300"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${catalogLoading ? 'animate-spin' : ''}`} />
              Sync
            </button>
            <button
              type="button"
              onClick={() => void onLogout()}
              title="Sign out of Web UI"
              className="inline-flex items-center gap-1 rounded-xl border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-semibold text-zinc-400 hover:border-rose-400 hover:text-rose-300"
            >
              <LogOut className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </header>

      {/* Global Error Center — shows every error & why it happened */}
      <ErrorCenter
        errors={errors}
        onDismiss={(id) => setErrors((prev) => prev.filter((e) => e.id !== id))}
        onClearAll={() => setErrors([])}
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
        <main className="mx-auto grid max-w-7xl grid-cols-1 gap-4 p-4 lg:grid-cols-12">
          {/* Left Column: Booking & Task Configurator */}
          <div className="space-y-4 lg:col-span-6">
            {(formBanner || settingsMsg) && (
              <div
                className={`rounded-xl border px-3 py-2 text-xs ${
                  formBanner?.type === 'err' || settingsMsg?.type === 'err'
                    ? 'border-rose-500/40 bg-rose-950/40 text-rose-200'
                    : 'border-emerald-500/40 bg-emerald-950/40 text-emerald-200'
                }`}
              >
                {formBanner?.text ?? settingsMsg?.text}
              </div>
            )}

            {/* STEP 1 — Branch & Movie (Extension Parity) */}
            <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
              <div className="flex items-center gap-2">
                <MapPin className="h-4 w-4 text-amber-400" />
                <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
                  1. Branch &amp; Movie
                </h2>
              </div>

              <div className="space-y-2.5">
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
                    }}
                    className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                  >
                    {venues.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name?.en} ({v.shortCode})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="movie-select" className="flex items-center gap-1 text-xs font-medium text-zinc-300">
                    <Film className="h-3 w-3 text-amber-400" /> Movie
                  </label>
                  <select
                    id="movie-select"
                    value={movieId}
                    onChange={(e) => {
                      setMovieId(e.target.value);
                      setShowId('');
                    }}
                    className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                  >
                    {movies.length === 0 && <option value="">Loading movies...</option>}
                    {playingHereMovies.length > 0 && (
                      <optgroup
                        label={`Now Showing at ${currentVenue?.shortCode ?? 'Selected Branch'} (${playingHereMovies.length})`}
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
                        label={`Now Showing at Other Branches (${playingElsewhereMovies.length})`}
                      >
                        {playingElsewhereMovies.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.title?.en}
                            {m.formats?.length ? ` (${m.formats.join('/')})` : ''} · other branches
                          </option>
                        ))}
                      </optgroup>
                    )}
                    {upcomingMovies.length > 0 && (
                      <optgroup label={`Upcoming / No Shows Yet (${upcomingMovies.length})`}>
                        {upcomingMovies.map((m) => (
                          <option key={m.id} value={m.id}>
                            [Upcoming] {m.title?.en}
                            {m.formats?.length ? ` (${m.formats.join('/')})` : ''}
                          </option>
                        ))}
                      </optgroup>
                    )}
                  </select>
                </div>
              </div>

              {selectedMovie && (
                <div className="flex items-center gap-2.5 rounded-xl border border-zinc-800/80 bg-zinc-950/70 p-2">
                  {selectedMovie.posterUrl && (
                    <img
                      src={selectedMovie.posterUrl}
                      alt={selectedMovie.title?.en ?? 'Poster'}
                      className="h-12 w-9 shrink-0 rounded-md object-cover ring-1 ring-zinc-700"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-semibold text-white">
                      {selectedMovie.title?.en}
                    </p>
                    <p className="mt-0.5 text-[11px] text-zinc-400">
                      {[
                        selectedMovie.isUpcoming && !selectedMovie.isNowShowing ? 'Upcoming' : null,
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
                <div className="space-y-1.5 rounded-xl border border-amber-500/30 bg-amber-500/10 p-2.5">
                  <p className="text-[11px] font-semibold text-amber-200">
                    Not playing at {currentVenue?.shortCode ?? 'this branch'} — switch to another branch:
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
                        className="rounded-lg border border-amber-400/40 bg-zinc-950 px-2 py-1 text-[10px] font-semibold text-amber-300 hover:bg-amber-400 hover:text-zinc-950"
                      >
                        {venue.shortCode} ({count} shows)
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>

            {/* STEP 2 — Date, Format & Showtime + Custom Range + Upcoming Options */}
            <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
              <div className="flex items-center gap-2">
                <Calendar className="h-4 w-4 text-amber-400" />
                <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
                  2. Date, Format &amp; Showtime
                </h2>
              </div>

              {/* Date Pills + Future Date Picker */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-300">Date</span>
                  {date && (
                    <button
                      type="button"
                      onClick={() => {
                        setDate('');
                        setShowId('');
                      }}
                      className="text-[10px] font-medium text-amber-400 hover:text-amber-300"
                    >
                      Any Date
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
                        className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition ${
                          date === d
                            ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                            : 'border-zinc-800 bg-zinc-950 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200'
                        }`}
                      >
                        {formatDateLabel(d)} <span className="opacity-65">({bookable})</span>
                      </button>
                    ))}
                  </div>
                )}
                <div className="flex items-center gap-2 pt-0.5">
                  <label htmlFor="future-date-input" className="shrink-0 text-[10px] text-zinc-400">
                    Future Date:
                  </label>
                  <input
                    id="future-date-input"
                    type="date"
                    value={date}
                    onChange={(e) => {
                      setDate(e.target.value);
                      setShowId('');
                    }}
                    className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-100 outline-none focus:border-amber-400"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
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
                    <option value="custom">Custom Range (From – To)</option>
                  </select>
                </div>
              </div>

              {timeWindow === 'custom' && (
                <div className="space-y-2 rounded-xl border border-amber-500/35 bg-zinc-950/75 p-3">
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <label htmlFor="time-range-start" className="text-[11px] font-medium text-zinc-300">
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
                      <label htmlFor="time-range-end" className="text-[11px] font-medium text-zinc-300">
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
                  <p className="text-[10px] text-amber-300/90">
                    Active range: {timeRangeStart ? formatShowTime12h(timeRangeStart) : 'Any'} –{' '}
                    {timeRangeEnd ? formatShowTime12h(timeRangeEnd) : 'Any'} · {showsForDate.length}{' '}
                    matching show(s)
                  </p>
                </div>
              )}

              {/* Upcoming & Fallback Options */}
              <div
                className={`space-y-2 rounded-xl border p-2.5 ${
                  isUpcomingOrElsewhere
                    ? 'border-amber-400/40 bg-amber-950/15'
                    : 'border-zinc-800 bg-zinc-950/60'
                }`}
              >
                <p className="text-[10px] font-semibold tracking-wide text-amber-300 uppercase">
                  Upcoming &amp; Fallback Options {isUpcomingOrElsewhere ? '(Active)' : ''}
                </p>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label htmlFor="title-keyword-input" className="text-[11px] text-zinc-300">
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

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <div className="space-y-1">
                    <label htmlFor="format-priority-input" className="text-[11px] text-zinc-300">
                      Format Priority (ranked)
                    </label>
                    <input
                      id="format-priority-input"
                      type="text"
                      value={formatPriorityText}
                      onChange={(e) => setFormatPriorityText(e.target.value)}
                      className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor="hall-filter-select" className="text-[11px] text-zinc-300">
                      Hall ({hallsForBranch.length} in branch)
                    </label>
                    <select
                      id="hall-filter-select"
                      value={hallFilter}
                      onChange={(e) => {
                        setHallFilter(e.target.value);
                        setShowId('');
                      }}
                      className="w-full rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-amber-400"
                    >
                      <option value="">Any Hall</option>
                      {hallsForBranch.map((h) => (
                        <option key={h.id} value={h.id}>
                          {h.name?.en ?? h.id}
                          {h.hallType ? ` (${h.hallType})` : ''}
                          {h.totalSeats ? ` · ${h.totalSeats} seats` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="space-y-1">
                  <p className="text-[11px] text-zinc-300">Backup Branches (Fallback Order)</p>
                  <div className="flex flex-wrap gap-1">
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
                            className={`rounded-md border px-2 py-0.5 text-[10px] font-semibold ${
                              active
                                ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                                : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                            }`}
                          >
                            {v.shortCode}
                          </button>
                        );
                      })}
                  </div>
                </div>
              </div>

              <div className="space-y-1">
                <label htmlFor="showtime-select" className="flex items-center gap-1 text-xs font-medium text-zinc-300">
                  <Clock className="h-3 w-3 text-amber-400" /> Matching Showtime Preview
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
                    <option value="">No shows match current slot</option>
                  ) : (
                    showsForDate.map((s) => (
                      <option key={s.id} value={s.id}>
                        {formatShowTime12h(s.time)} · {s.format} · {hallNameMap.get(s.hallId) ?? 'Hall'} ·{' '}
                        {s.availableSeats}/{s.totalSeats} seats
                      </option>
                    ))
                  )}
                </select>
              </div>
            </section>

            {/* STEP 3 — Seats, Schedule & Create Task */}
            <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
              <div className="flex items-center gap-2">
                <Armchair className="h-4 w-4 text-amber-400" />
                <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
                  3. Seat Preferences &amp; Task Schedule
                </h2>
              </div>

              <div className="grid grid-cols-3 gap-2.5">
                <div className="space-y-1">
                  <label htmlFor="seat-count-input" className="text-xs font-medium text-zinc-300">
                    Seats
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
                    <option value="any">Any</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="category-select" className="text-xs font-medium text-zinc-300">
                    Category
                  </label>
                  <select
                    id="category-select"
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                  >
                    <option value="any">Any Category</option>
                    {(selectedShow?.pricing ?? []).map((p) => (
                      <option key={p.category} value={p.category}>
                        {p.category} ({formatBdt(p.price)})
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label htmlFor="payment-method-select" className="text-xs font-medium text-zinc-300">
                    Payment Output
                  </label>
                  <select
                    id="payment-method-select"
                    value={paymentMethod}
                    onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
                    className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                  >
                    <option value="sslcommerz-banglaqr">Bangla QR (bKash / Nagad)</option>
                    <option value="sslcommerz">SSLCommerz Payment Link</option>
                  </select>
                </div>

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
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <div className="space-y-1">
                  <label htmlFor="task-label-input" className="text-xs font-medium text-zinc-300">
                    Task Name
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

                <div className="space-y-1">
                  <label htmlFor="schedule-time-input" className="text-xs font-medium text-zinc-300">
                    Start At (T-5m Telegram Alert)
                  </label>
                  <input
                    id="schedule-time-input"
                    type="datetime-local"
                    value={scheduledAtLocal}
                    onChange={(e) => setScheduledAtLocal(e.target.value)}
                    className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
                  />
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2 text-[11px] text-zinc-300">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={cascadeFallback}
                    onChange={(e) => setCascadeFallback(e.target.checked)}
                    className="accent-amber-400"
                  />
                  Cascade fallback
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={fallbackToAnyCategory}
                    onChange={(e) => setFallbackToAnyCategory(e.target.checked)}
                    className="accent-amber-400"
                  />
                  Any category
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={allowNonContiguous}
                    onChange={(e) => setAllowNonContiguous(e.target.checked)}
                    className="accent-amber-400"
                  />
                  Split seats
                </label>
              </div>

              <div className="flex items-center gap-2">
                <label htmlFor="max-budget-input" className="text-[11px] text-zinc-400">
                  Max Total ৳ (0 = no cap):
                </label>
                <input
                  id="max-budget-input"
                  type="number"
                  min={0}
                  value={maxTotalBdt}
                  onChange={(e) => setMaxTotalBdt(Math.max(0, Number(e.target.value) || 0))}
                  className="w-28 rounded-lg border border-zinc-700/80 bg-zinc-950 px-2.5 py-1 text-xs text-zinc-100 outline-none focus:border-amber-400"
                />
              </div>

              <div className="grid grid-cols-2 gap-2.5 pt-1">
                <button
                  type="button"
                  onClick={() => void handleCreateTask(false)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2.5 text-xs font-bold text-zinc-950 transition hover:bg-amber-300"
                >
                  <Sparkles className="h-4 w-4" />
                  Create Scheduled Task
                </button>
                <button
                  type="button"
                  onClick={() => void handleCreateTask(true)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-400/50 bg-amber-500/15 px-3 py-2.5 text-xs font-bold text-amber-300 transition hover:bg-amber-500/25"
                >
                  <Rocket className="h-4 w-4" />
                  Create &amp; Run Now
                </button>
              </div>
            </section>
          </div>

          {/* Right Column: Payment QR/Link, Seat Map, Tasks, Logs */}
          <div className="space-y-4 lg:col-span-6">
            {activeHandoff && (
              <PaymentHandoffCard
                handoff={activeHandoff}
                onReleaseHold={async (id) => {
                  try {
                    await releaseHold(id);
                  } catch (err) {
                    reportClientError('release-hold', err);
                  }
                }}
                onDismiss={() => setActiveHandoff(null)}
              />
            )}

            <MiniSeatMap
              seats={seats}
              loading={seatsLoading}
              selectedSeatIds={manualSeatIds}
              onToggleSeat={(id) =>
                setManualSeatIds((prev) =>
                  prev.includes(id) ? prev.filter((s) => s !== id) : [...prev, id]
                )
              }
            />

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
            />

            <AuditLogPanel logs={logs} />
          </div>
        </main>
      )}
    </div>
  );
}
