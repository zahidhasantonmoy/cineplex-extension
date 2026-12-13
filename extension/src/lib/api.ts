import {
  API_BASE,
  STAR_CINEPLEX_ORG_ID,
  type AvailabilityResponse,
  type Hall,
  type Movie,
  type Showtime,
  type TimeWindow,
  type Venue,
} from './types';
import { isValidUuid } from './validators';

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterSec?: number
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let lastServerOffsetMs = 0;
let hasServerClockSync = false;

export function getServerClockOffsetMs(): { offsetMs: number; synced: boolean } {
  return { offsetMs: lastServerOffsetMs, synced: hasServerClockSync };
}

export function getServerNowMs(): number {
  return Date.now() + lastServerOffsetMs;
}

export async function benchmarkKiCholeLatency(
  fetchFn: typeof fetch = fetch
): Promise<{ avgMs: number; jitterMs: number; recommendedLeadMs: number }> {
  const samples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const t0 = Date.now();
    await fetchFn(`${getApiBase()}/catalog/api/venues`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    }).catch(() => null);
    samples.push(Math.max(1, Date.now() - t0));
  }
  const minMs = Math.min(...samples);
  const maxMs = Math.max(...samples);
  const avgMs = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
  const jitterMs = Math.max(0, maxMs - minMs);
  const recommendedLeadMs = Math.max(100, Math.min(1500, Math.round(avgMs / 2 + jitterMs + 80)));
  return { avgMs, jitterMs, recommendedLeadMs };
}

export function computeServerOffsetFromHeader(
  dateHeader: string | null,
  reqStartMs: number,
  reqEndMs: number
): number | null {
  if (!dateHeader) return null;
  const serverMs = Date.parse(dateHeader);
  if (Number.isNaN(serverMs)) return null;
  const midpoint = (reqStartMs + reqEndMs) / 2;
  return Math.round(serverMs - midpoint);
}

async function fetchJson<T>(
  url: string,
  options: { timeoutMs?: number; fetchFn?: typeof fetch } = {}
): Promise<T> {
  const { timeoutMs = 12000, fetchFn = fetch } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const reqStartMs = Date.now();
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
      signal: controller.signal,
    });
    const reqEndMs = Date.now();

    const offset = computeServerOffsetFromHeader(
      res.headers?.get?.('date') ?? null,
      reqStartMs,
      reqEndMs
    );
    if (offset !== null) {
      lastServerOffsetMs = offset;
      hasServerClockSync = true;
    }

    if (!res.ok) {
      const retryHeader = res.headers.get('Retry-After');
      const retryAfterSec = retryHeader ? Number.parseInt(retryHeader, 10) : undefined;
      throw new ApiError(
        `API request failed (${res.status}) for ${new URL(url).pathname}`,
        res.status,
        Number.isFinite(retryAfterSec) ? retryAfterSec : undefined
      );
    }

    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

function unwrapArray<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['items', 'data', 'venues', 'movies', 'shows']) {
      if (Array.isArray(obj[key])) {
        return obj[key] as T[];
      }
    }
  }
  return [];
}

export function getApiBase(): string {
  if (
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') &&
    (typeof chrome === 'undefined' || !chrome.runtime?.id)
  ) {
    return `${window.location.origin}/api-proxy`;
  }
  return API_BASE;
}

export async function fetchVenues(fetchFn: typeof fetch = fetch): Promise<Venue[]> {
  const raw = await fetchJson<unknown>(`${getApiBase()}/catalog/api/venues`, { fetchFn });
  return unwrapArray<Venue>(raw)
    .filter((v) => v && v.isActive !== false)
    .sort((a, b) => (a.name?.en ?? '').localeCompare(b.name?.en ?? ''));
}

export async function fetchHalls(fetchFn: typeof fetch = fetch): Promise<Hall[]> {
  const raw = await fetchJson<unknown>(`${getApiBase()}/catalog/api/halls`, { fetchFn });
  return unwrapArray<Hall>(raw).sort((a, b) =>
    (a.name?.en ?? '').localeCompare(b.name?.en ?? '', undefined, { numeric: true })
  );
}

export async function fetchActiveMovies(fetchFn: typeof fetch = fetch): Promise<Movie[]> {
  // Merge org-scoped active & upcoming listings in parallel so 100% of Now Showing + Coming Soon movies
  // (e.g. Avengers: Doomsday, Dune: Part Three) are always captured.
  const [activeRaw, upcomingRaw] = await Promise.all([
    fetchJson<unknown>(
      `${getApiBase()}/catalog/api/movies?listing=active&orgId=${STAR_CINEPLEX_ORG_ID}`,
      { fetchFn }
    ).catch(() => []),
    fetchJson<unknown>(
      `${getApiBase()}/catalog/api/movies?listing=upcoming&orgId=${STAR_CINEPLEX_ORG_ID}`,
      { fetchFn }
    ).catch(() => []),
  ]);

  const byId = new Map<string, Movie>();
  for (const m of [...unwrapArray<Movie>(upcomingRaw), ...unwrapArray<Movie>(activeRaw)]) {
    if (m?.id) byId.set(m.id, m);
  }

  return Array.from(byId.values()).sort((a, b) => {
    const aUp = Boolean(a.isUpcoming && !a.isNowShowing);
    const bUp = Boolean(b.isUpcoming && !b.isNowShowing);
    if (aUp !== bUp) return aUp ? 1 : -1; // Now Showing first, then Upcoming
    return (a.title?.en ?? '').localeCompare(b.title?.en ?? '');
  });
}

function parseTimeToMinutes(time24?: string): number | null {
  if (!time24) return null;
  const match = /^(\d{1,2}):(\d{2})$/.exec(time24.trim());
  if (!match) return null;
  const h = Number.parseInt(match[1], 10);
  const m = Number.parseInt(match[2], 10);
  if (h < 0 || h > 23 || m < 0 || m > 59) return null;
  return h * 60 + m;
}

export function matchesTimeWindow(
  time24: string,
  window: TimeWindow,
  customStart?: string,
  customEnd?: string
): boolean {
  if (window === 'any') return true;
  if (window === 'custom') {
    const showMins = parseTimeToMinutes(time24);
    if (showMins === null) return true;
    const startMins = parseTimeToMinutes(customStart);
    const endMins = parseTimeToMinutes(customEnd);
    if (startMins === null && endMins === null) return true;
    if (startMins !== null && endMins === null) return showMins >= startMins;
    if (startMins === null && endMins !== null) return showMins <= endMins;
    if (startMins! <= endMins!) {
      return showMins >= startMins! && showMins <= endMins!;
    }
    // Overnight range (e.g. 22:00 to 02:00)
    return showMins >= startMins! || showMins <= endMins!;
  }
  const hour = Number.parseInt(time24.split(':')[0] ?? '0', 10);
  if (Number.isNaN(hour)) return true;
  if (window === 'morning') return hour < 12;
  if (window === 'afternoon') return hour >= 12 && hour < 17;
  return hour >= 17;
}

export async function fetchShows(
  params?: { movieId?: string; venueId?: string },
  fetchFn: typeof fetch = fetch
): Promise<Showtime[]> {
  const search = new URLSearchParams();
  if (params?.movieId && isValidUuid(params.movieId)) {
    search.set('movieId', params.movieId);
  }
  if (params?.venueId && isValidUuid(params.venueId)) {
    search.set('venueId', params.venueId);
  }
  const qs = search.toString();
  const url = `${getApiBase()}/inventory/api/shows${qs ? `?${qs}` : ''}`;
  const raw = await fetchJson<unknown>(url, { fetchFn });
  return unwrapArray<Showtime>(raw);
}

export async function fetchShowAvailability(
  showId: string,
  fetchFn: typeof fetch = fetch
): Promise<AvailabilityResponse> {
  if (!isValidUuid(showId)) {
    throw new ApiError('Invalid showId UUID', 400);
  }
  return fetchJson<AvailabilityResponse>(
    `${getApiBase()}/inventory/api/shows/${showId}/availability`,
    { fetchFn }
  );
}

export async function fetchScheduleWindow(
  fetchFn: typeof fetch = fetch
): Promise<{ visibilityHorizonDays: number }> {
  return fetchJson<{ visibilityHorizonDays: number }>(
    `${getApiBase()}/ticketing/api/orgs/${STAR_CINEPLEX_ORG_ID}/online-schedule-window`,
    { fetchFn }
  );
}

export async function fetchHoldPolicy(
  showId: string,
  fetchFn: typeof fetch = fetch
): Promise<{ turnstileRequired: boolean; highDemand?: boolean; maxSeatsHeld?: number } | null> {
  if (!isValidUuid(showId)) return null;
  try {
    return await fetchJson<{
      turnstileRequired: boolean;
      highDemand?: boolean;
      maxSeatsHeld?: number;
    }>(`${getApiBase()}/inventory/api/shows/${showId}/hold-policy`, {
      timeoutMs: 6000,
      fetchFn,
    });
  } catch {
    return null;
  }
}

export function isShowBookable(show: Showtime, now: Date = new Date()): boolean {
  if (show.status !== 'Selling' || show.availableSeats <= 0) {
    return false;
  }
  const cutoffMin = show.effectiveOnlineSalesCutoffMinutes ?? 60;
  // Show date/time are in Asia/Dhaka (+06:00)
  const startIso = `${show.date}T${show.time}:00+06:00`;
  const startMs = Date.parse(startIso);
  if (Number.isNaN(startMs)) return true;
  return now.getTime() < startMs - cutoffMin * 60_000;
}

export function formatShowTime12h(time24: string): string {
  const [hStr, mStr] = time24.split(':');
  const h = Number.parseInt(hStr ?? '0', 10);
  const m = mStr ?? '00';
  if (Number.isNaN(h)) return time24;
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  return `${hour12}:${m} ${suffix}`;
}

export function formatDateLabel(dateStr: string): string {
  const parsed = new Date(`${dateStr}T12:00:00+06:00`);
  if (Number.isNaN(parsed.getTime())) return dateStr;
  return parsed.toLocaleDateString('en-US', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Dhaka',
  });
}
