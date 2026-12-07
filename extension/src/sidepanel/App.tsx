import { useCallback, useEffect, useMemo, useState } from 'react';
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
  Film,
  Loader2,
  MapPin,
  QrCode,
  Radar,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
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
  type Venue,
} from '../lib/types';
import { formatBdt, isValidBdPhone, isWithinBudget } from '../lib/validators';
import {
  checkAuthStatus,
  getSniperStatus,
  isExtensionContext,
  loadSavedPreferences,
  openLoginTab,
  savePreferences,
  startSniper,
  stopSniper,
  triggerBooking,
  triggerReleaseHold,
} from './chromeBridge';
import { MiniSeatMap } from './components/MiniSeatMap';

const DEFAULT_PREFS: BookingPreferences = {
  venueId: '',
  movieId: '',
  date: '',
  showId: '',
  category: 'any',
  seatCount: 2,
  zone: 'middle',
  manualSeatIds: [],
  phone: '',
  paymentMethod: 'sslcommerz-banglaqr',
  maxBudgetBdt: 2000,
  autoClickPay: false,
  sniperIntervalSec: 15,
};

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((Date.parse(expiresAtIso) - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function App() {
  const [venues, setVenues] = useState<Venue[]>([]);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [shows, setShows] = useState<Showtime[]>([]);
  const [horizonDays, setHorizonDays] = useState<number>(2);
  const [availability, setAvailability] = useState<AvailabilityResponse | null>(null);

  const [prefs, setPrefs] = useState<BookingPreferences>(DEFAULT_PREFS);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [loadingSeats, setLoadingSeats] = useState(false);
  const [catalogError, setCatalogError] = useState<string | null>(null);

  const [authState, setAuthState] = useState<'checking' | 'authenticated' | 'unauthenticated'>('checking');
  const [sniperActive, setSniperActive] = useState(false);
  const [bookingBusy, setBookingBusy] = useState(false);
  const [activeHold, setActiveHold] = useState<ActiveHold | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [showSeatMap, setShowSeatMap] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<ActivityLogEntry[]>([]);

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

  // Tick countdown clock when a hold is active
  useEffect(() => {
    if (!activeHold) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [activeHold]);

  // Persist user preferences cleanly
  useEffect(() => {
    void savePreferences(prefs);
  }, [prefs]);

  const refreshAuth = useCallback(async () => {
    setAuthState('checking');
    const res = await checkAuthStatus();
    setAuthState(res.authenticated ? 'authenticated' : 'unauthenticated');
  }, []);

  const loadLiveCatalog = useCallback(async () => {
    setLoadingCatalog(true);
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

      const saved = await loadSavedPreferences();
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

      addLog('success', `Synced live catalog: ${vList.length} branches, ${mList.length} movies, ${sList.length} shows.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load live Star Cineplex catalog.';
      setCatalogError(msg);
      addLog('error', msg);
    } finally {
      setLoadingCatalog(false);
    }
  }, [addLog]);

  useEffect(() => {
    void loadLiveCatalog();
    void refreshAuth();
    void getSniperStatus().then((s) => setSniperActive(Boolean(s.active)));
  }, [loadLiveCatalog, refreshAuth]);

  // Group venues by city for clean optgroups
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

  const selectedMovie = useMemo(
    () => movies.find((m) => m.id === prefs.movieId) ?? null,
    [movies, prefs.movieId]
  );

  // Filter shows by chosen movie & branch
  const showsForMovieAndBranch = useMemo(() => {
    return shows.filter(
      (s) =>
        (!prefs.movieId || s.movieId === prefs.movieId) &&
        (!prefs.venueId || s.venueId === prefs.venueId)
    );
  }, [shows, prefs.movieId, prefs.venueId]);

  // Available dates for the selected movie + branch
  const availableDates = useMemo(() => {
    const counts = new Map<string, number>();
    for (const s of showsForMovieAndBranch) {
      counts.set(s.date, (counts.get(s.date) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, count]) => ({ date, count }));
  }, [showsForMovieAndBranch]);

  // Auto-select first valid date when availableDates change
  useEffect(() => {
    if (availableDates.length === 0) {
      if (prefs.date) setPrefs((p) => ({ ...p, date: '', showId: '', manualSeatIds: [] }));
      return;
    }
    if (!availableDates.some((d) => d.date === prefs.date)) {
      setPrefs((p) => ({ ...p, date: availableDates[0].date, showId: '', manualSeatIds: [] }));
    }
  }, [availableDates, prefs.date]);

  // Shows for selected date
  const showsForDate = useMemo(() => {
    return showsForMovieAndBranch
      .filter((s) => s.date === prefs.date)
      .sort((a, b) => a.time.localeCompare(b.time));
  }, [showsForMovieAndBranch, prefs.date]);

  // Auto-select first bookable showtime when date changes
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

  // Fetch live seat availability whenever selectedShow changes
  const refreshAvailability = useCallback(
    async (showId: string) => {
      if (!showId) {
        setAvailability(null);
        return;
      }
      setLoadingSeats(true);
      try {
        const data = await fetchShowAvailability(showId);
        setAvailability(data);
        addLog(
          'info',
          `Live seat map loaded: ${data.availableSeats}/${data.totalSeats} seats open.`
        );
      } catch (err) {
        setAvailability(null);
        addLog('warn', err instanceof Error ? err.message : 'Failed to load seat map.');
      } finally {
        setLoadingSeats(false);
      }
    },
    [addLog]
  );

  useEffect(() => {
    if (prefs.showId) {
      void refreshAvailability(prefs.showId);
    } else {
      setAvailability(null);
    }
  }, [prefs.showId, refreshAvailability]);

  // Compute real-time optimal seat preview
  const seatPreview = useMemo(() => {
    if (!availability || !selectedShow) return null;
    return selectOptimalSeats({
      seats: availability.seats,
      pricing: selectedShow.pricing,
      count: prefs.seatCount,
      category: prefs.category,
      zone: prefs.zone,
      manualSeatIds: prefs.manualSeatIds,
    });
  }, [availability, selectedShow, prefs.seatCount, prefs.category, prefs.zone, prefs.manualSeatIds]);

  const phoneValid = isValidBdPhone(prefs.phone);
  const maxBudgetPaisa = Math.round(prefs.maxBudgetBdt * 100);
  const withinBudget = seatPreview ? isWithinBudget(seatPreview.totalPaisa, maxBudgetPaisa) : true;
  const canBookNow = Boolean(
    selectedShow &&
      isShowBookable(selectedShow) &&
      seatPreview &&
      seatPreview.seatIds.length > 0 &&
      phoneValid &&
      withinBudget &&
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

  const handleInstantBook = async () => {
    if (!selectedShow || !seatPreview) return;
    setBookingBusy(true);
    addLog('info', `Locking ${seatPreview.seatIds.join(', ')} (${formatBdt(seatPreview.totalPaisa)})...`);
    try {
      const res = await triggerBooking({
        showId: selectedShow.id,
        seatIds: seatPreview.seatIds,
        phone: prefs.phone.trim(),
        paymentMethod: prefs.paymentMethod,
        maxBudgetPaisa,
        autoClickPay: prefs.autoClickPay,
      });
      if (res.ok && res.hold) {
        setActiveHold({ ...res.hold, totalPaisa: seatPreview.totalPaisa });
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
      addLog('error', 'Enter a valid Bangladeshi phone number before starting Sniper.');
      return;
    }
    const res = await startSniper(prefs);
    if (res.ok) {
      setSniperActive(true);
      addLog('success', `Sniper active — polling every ${prefs.sniperIntervalSec}s.`);
    } else {
      addLog('error', res.error ?? 'Failed to start Sniper.');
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

          <button
            type="button"
            onClick={() => void loadLiveCatalog()}
            disabled={loadingCatalog}
            title="Refresh live branches, movies & showtimes"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingCatalog ? 'animate-spin' : ''}`} />
            Sync
          </button>
        </div>

        {/* Auth Session Bar */}
        <div className="mt-2.5 flex items-center justify-between rounded-lg border border-zinc-800/80 bg-zinc-900/70 px-3 py-1.5 text-[11px]">
          <div className="flex items-center gap-2">
            {authState === 'authenticated' ? (
              <>
                <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]" />
                <span className="font-medium text-emerald-300">Session Active</span>
              </>
            ) : authState === 'checking' ? (
              <>
                <Loader2 className="h-3 w-3 animate-spin text-amber-400" />
                <span className="text-zinc-400">Checking starcineplex.com session...</span>
              </>
            ) : (
              <>
                <span className="h-2 w-2 rounded-full bg-amber-400" />
                <span className="text-amber-300">
                  {isExtensionContext() ? 'Login Required' : 'Preview Mode (Live API)'}
                </span>
              </>
            )}
          </div>
          <button
            type="button"
            onClick={openLoginTab}
            className="inline-flex items-center gap-1 font-medium text-amber-400 hover:text-amber-300"
          >
            Open Login <ExternalLink className="h-3 w-3" />
          </button>
        </div>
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
                    Hold expires in {formatCountdown(activeHold.expiresAt, nowMs)}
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

          {/* Branch Dropdown */}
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

          {/* Movie Dropdown */}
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
              {movies.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title.en}
                  {m.formats?.length ? ` (${m.formats.join('/')})` : ''}
                </option>
              ))}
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

          {/* Date Selector Pills */}
          <div className="space-y-1.5">
            <span className="flex items-center gap-1.5 text-xs font-medium text-zinc-300">
              <Calendar className="h-3.5 w-3.5 text-amber-400" /> Date
            </span>
            {availableDates.length === 0 ? (
              <p className="rounded-lg border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-[11px] text-zinc-400">
                No scheduled dates for this movie & branch yet. Use <strong>Sniper Mode</strong> to
                watch for release!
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

          {/* Showtime Dropdown + Chips */}
          <div className="space-y-1.5">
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
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none transition focus:border-amber-400 focus:ring-2 focus:ring-amber-400/20 disabled:opacity-50"
            >
              {showsForDate.length === 0 && <option value="">No showtimes on selected date</option>}
              {showsForDate.map((s) => {
                const open = isShowBookable(s);
                const minPrice = s.priceRange?.minPaisa ?? s.pricing[0]?.price ?? 0;
                return (
                  <option key={s.id} value={s.id}>
                    {formatShowTime12h(s.time)} · {s.format} · {s.availableSeats}/{s.totalSeats}{' '}
                    open · from {formatBdt(minPrice)} {open ? '' : '[Closed]'}
                  </option>
                );
              })}
            </select>
          </div>

          {/* Seat Category / Type Dropdown (Live from selectedShow.pricing) */}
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

        {/* Section 2: Seat Strategy & Interactive Mini Seat Map */}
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

          {/* Real-time Smart Pick Preview */}
          <div className="rounded-xl border border-zinc-800 bg-zinc-950/70 p-2.5 text-xs">
            {seatPreview ? (
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-semibold text-emerald-300">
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
                  ? 'No matching seats currently open — use Sniper Mode to auto-lock when freed.'
                  : 'Choose a showtime above to preview optimal seats.'}
              </p>
            )}
          </div>

          {/* Toggle Live Mini Seat Map */}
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

        {/* Section 3: Checkout & Security Guardrails */}
        <section className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" /> 3. Checkout & Safety
          </h2>

          {/* Payment Method Radio Cards */}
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

          {/* Phone & Max Budget */}
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor="checkout-phone" className="text-xs font-medium text-zinc-300">
                SMS Phone (BD)
              </label>
              <input
                id="checkout-phone"
                type="tel"
                placeholder="017XXXXXXXX"
                value={prefs.phone}
                onChange={(e) => setPrefs((p) => ({ ...p, phone: e.target.value }))}
                className={`w-full rounded-xl border bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none transition ${
                  prefs.phone && !phoneValid
                    ? 'border-rose-500 focus:ring-2 focus:ring-rose-500/20'
                    : 'border-zinc-700/80 focus:border-amber-400'
                }`}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="max-budget" className="text-xs font-medium text-zinc-300">
                Max Budget (৳)
              </label>
              <input
                id="max-budget"
                type="number"
                min={100}
                step={100}
                value={prefs.maxBudgetBdt}
                onChange={(e) =>
                  setPrefs((p) => ({
                    ...p,
                    maxBudgetBdt: Math.max(0, Number.parseInt(e.target.value || '0', 10)),
                  }))
                }
                className={`w-full rounded-xl border bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 outline-none ${
                  !withinBudget
                    ? 'border-rose-500 text-rose-300'
                    : 'border-zinc-700/80 focus:border-amber-400'
                }`}
              />
            </div>
          </div>

          {!withinBudget && seatPreview && (
            <p className="text-[11px] text-rose-400">
              Selected seats ({formatBdt(seatPreview.totalPaisa)}) exceed your ৳{prefs.maxBudgetBdt}{' '}
              safety cap.
            </p>
          )}

          {/* Auto-click Pay Toggle + Sniper Interval */}
          <div className="flex items-center justify-between rounded-xl border border-zinc-800 bg-zinc-950/70 px-3 py-2">
            <div>
              <p className="text-xs font-medium text-zinc-200">Auto-click Pay on /checkout</p>
              <p className="text-[10px] text-zinc-400">
                Jumps straight to Bangla QR / SSLCommerz if within budget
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
            {sniperActive ? 'Stop' : 'Sniper'}
          </button>
        </div>
      </footer>
    </div>
  );
}
