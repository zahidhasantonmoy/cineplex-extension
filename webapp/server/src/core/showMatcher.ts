import { isShowBookable, matchesTimeWindow } from './timeUtils.js';
import type { ShowFormat, Showtime, TimeWindow } from './types.js';

export interface ShowMatchOptions {
  shows: Showtime[];
  movieId: string;
  keywordMovieIds?: string[];
  primaryVenueId: string;
  backupVenueIds?: string[];
  preferredShowId?: string;
  preferredDate?: string;
  dateMode?: 'exact' | 'any-open' | 'weekend';
  preferredTimeWindow?: TimeWindow;
  preferredTimeRangeStart?: string;
  preferredTimeRangeEnd?: string;
  preferredFormat?: ShowFormat;
  formatPriority?: string[];
  hallFilter?: string;
  minSeats: number;
  cascadeFallback?: boolean;
  now?: Date;
}

export function isWeekendDate(dateStr: string): boolean {
  const d = new Date(`${dateStr}T12:00:00+06:00`);
  if (Number.isNaN(d.getTime())) return false;
  const dow = d.getUTCDay();
  return dow === 5 || dow === 6;
}

export function resolveKeywordMovieIds(
  movies: { id: string; title?: { en?: string; bn?: string } }[],
  keyword?: string
): string[] {
  const terms = (keyword ?? '')
    .split(',')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (terms.length === 0) return [];
  return movies
    .filter((m) => {
      const title = `${m.title?.en ?? ''} ${m.title?.bn ?? ''}`.toLowerCase();
      return terms.some((term) => title.includes(term));
    })
    .map((m) => m.id);
}

function formatRank(showFormat: string, priority?: string[]): number {
  if (!priority || priority.length === 0) return 0;
  const idx = priority.findIndex((f) => f.toUpperCase() === showFormat.toUpperCase());
  return idx === -1 ? priority.length : idx;
}

function matchesHall(hallId: string, hallFilter?: string): boolean {
  if (!hallFilter || !hallFilter.trim()) return true;
  return hallId.toLowerCase().includes(hallFilter.trim().toLowerCase());
}

function matchesFormat(showFormat: string, preferred: ShowFormat): boolean {
  if (preferred === 'any') return true;
  return showFormat.toUpperCase() === preferred.toUpperCase();
}

export interface ShowMatchResult {
  show: Showtime;
  tier: 'exact-show' | 'tier1-primary-slot' | 'tier2-primary-any-time' | 'tier4-backup-branch';
  reason: string;
}

export function findBestShowtimeCascade(options: ShowMatchOptions): ShowMatchResult | null {
  const {
    shows,
    movieId,
    keywordMovieIds = [],
    primaryVenueId,
    backupVenueIds = [],
    preferredShowId,
    preferredDate: rawPreferredDate,
    dateMode = 'exact',
    preferredTimeWindow = 'any',
    preferredTimeRangeStart,
    preferredTimeRangeEnd,
    preferredFormat = 'any',
    formatPriority,
    hallFilter = '',
    minSeats,
    cascadeFallback = true,
    now = new Date(),
  } = options;

  const preferredDate = dateMode === 'exact' ? rawPreferredDate : undefined;
  const hasHallFilter = Boolean(hallFilter && hallFilter.trim());

  const passesBase = (s: Showtime) =>
    isShowBookable(s, now) &&
    s.availableSeats >= Math.max(1, minSeats) &&
    (dateMode !== 'weekend' || isWeekendDate(s.date)) &&
    (cascadeFallback || matchesHall(s.hallId, hallFilter));

  const sortShows = (a: Showtime, b: Showtime) =>
    formatRank(a.format, formatPriority) - formatRank(b.format, formatPriority) ||
    `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`);

  // Safe unlisted-movie handling: when movieId is empty (''), ONLY match keywordMovieIds
  let bookableForMovie = movieId
    ? shows.filter((s) => s.movieId === movieId && passesBase(s)).sort(sortShows)
    : [];

  if (bookableForMovie.length === 0 && keywordMovieIds.length > 0) {
    bookableForMovie = shows
      .filter((s) => keywordMovieIds.includes(s.movieId) && passesBase(s))
      .sort(sortShows);
  }

  if (bookableForMovie.length === 0) return null;

  if (preferredShowId) {
    const exact = bookableForMovie.find((s) => s.id === preferredShowId);
    if (exact) {
      return {
        show: exact,
        tier: 'exact-show',
        reason: `Matched selected showtime (${exact.date} ${exact.time})`,
      };
    }
  }

  const primaryShows = primaryVenueId
    ? bookableForMovie.filter((s) => s.venueId === primaryVenueId)
    : bookableForMovie;

  // Tier 1: Primary branch + preferred date + preferred time + preferred format + preferred hall
  const tier1 = primaryShows.find(
    (s) =>
      (!preferredDate || s.date === preferredDate) &&
      matchesTimeWindow(s.time, preferredTimeWindow, preferredTimeRangeStart, preferredTimeRangeEnd) &&
      matchesFormat(s.format, preferredFormat) &&
      matchesHall(s.hallId, hallFilter)
  );
  if (tier1) {
    return {
      show: tier1,
      tier: 'tier1-primary-slot',
      reason: `Matched primary branch & preferred slot (${tier1.date} ${tier1.time} ${tier1.format})`,
    };
  }

  if (!cascadeFallback) return null;

  // Tier 2: Primary branch fallback (preferred slot in any hall -> preferred format -> any open show)
  if (primaryShows.length > 0) {
    const fallbackPrimary =
      (hasHallFilter
        ? primaryShows.find(
            (s) =>
              (!preferredDate || s.date === preferredDate) &&
              matchesTimeWindow(
                s.time,
                preferredTimeWindow,
                preferredTimeRangeStart,
                preferredTimeRangeEnd
              ) &&
              matchesFormat(s.format, preferredFormat)
          )
        : undefined) ??
      primaryShows.find((s) => matchesFormat(s.format, preferredFormat)) ??
      primaryShows[0];

    return {
      show: fallbackPrimary,
      tier: 'tier2-primary-any-time',
      reason: `Cascade fallback on primary branch (${fallbackPrimary.date} ${fallbackPrimary.time} ${fallbackPrimary.format})`,
    };
  }

  // Tier 4: Backup branches in user-selected order (preferred hall & slot first, then any open)
  for (const backupId of backupVenueIds) {
    if (!backupId || backupId === primaryVenueId) continue;
    const backupShows = bookableForMovie.filter((s) => s.venueId === backupId);
    if (backupShows.length === 0) continue;

    const preferredBackup =
      backupShows.find(
        (s) =>
          (!preferredDate || s.date === preferredDate) &&
          matchesTimeWindow(
            s.time,
            preferredTimeWindow,
            preferredTimeRangeStart,
            preferredTimeRangeEnd
          ) &&
          matchesFormat(s.format, preferredFormat) &&
          matchesHall(s.hallId, hallFilter)
      ) ??
      backupShows.find(
        (s) =>
          (!preferredDate || s.date === preferredDate) &&
          matchesTimeWindow(
            s.time,
            preferredTimeWindow,
            preferredTimeRangeStart,
            preferredTimeRangeEnd
          ) &&
          matchesFormat(s.format, preferredFormat)
      ) ??
      backupShows.find((s) => matchesFormat(s.format, preferredFormat)) ??
      backupShows[0];

    return {
      show: preferredBackup,
      tier: 'tier4-backup-branch',
      reason: `Fallback to selected backup branch (${preferredBackup.date} ${preferredBackup.time} ${preferredBackup.format})`,
    };
  }

  return null;
}
