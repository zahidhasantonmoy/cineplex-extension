import { isShowBookable, matchesTimeWindow } from './api';
import type { ShowFormat, Showtime, TimeWindow } from './types';

export interface ShowMatchOptions {
  shows: Showtime[];
  movieId: string;
  /** Extra movie IDs resolved from a title keyword (used only if movieId has no bookable shows). */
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
  /** Ranked formats (first = most wanted). Overrides preferredFormat ordering when set. */
  formatPriority?: string[];
  hallFilter?: string;
  minSeats: number;
  cascadeFallback?: boolean;
  now?: Date;
}

/** Bangladesh weekend = Friday & Saturday (Asia/Dhaka date string YYYY-MM-DD). */
export function isWeekendDate(dateStr: string): boolean {
  const d = new Date(`${dateStr}T12:00:00+06:00`);
  if (Number.isNaN(d.getTime())) return false;
  const dow = d.getUTCDay();
  return dow === 5 || dow === 6;
}

function normalizeTitleForMatch(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[\u2018\u2019\u201C\u201D'"`:;!?.,()[\]{}\-–—_/\\]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolve movie IDs whose title matches any comma/pipe-separated alias in keyword.
 * Resilient to slight title edits at release time (punctuation, format suffixes, word order).
 */
export function resolveKeywordMovieIds(
  movies: { id: string; title?: { en?: string; bn?: string } }[],
  keyword?: string
): string[] {
  const raw = (keyword ?? '').trim();
  if (!raw) return [];

  const aliases = raw
    .split(/[,|\n]+/)
    .map((part) => normalizeTitleForMatch(part))
    .filter(Boolean);
  if (aliases.length === 0) return [];

  return movies
    .filter((m) => {
      const hay = normalizeTitleForMatch(`${m.title?.en ?? ''} ${m.title?.bn ?? ''}`);
      if (!hay) return false;
      const hayTokens = new Set(hay.split(' '));
      return aliases.some((alias) => {
        if (hay.includes(alias)) return true;
        const aliasTokens = alias.split(' ').filter((t) => t.length >= 2);
        return aliasTokens.length > 0 && aliasTokens.every((t) => hayTokens.has(t));
      });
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

/**
 * 4-Tier Cascade Showtime Matcher for Upcoming & High-Traffic Drops:
 * - Exact Show: If preferredShowId is specified and bookable, pick it immediately.
 * - Tier 1: Primary Branch + Preferred Date + Preferred Time Window.
 * - Tier 2: Primary Branch + ANY bookable Date/Time (if cascadeFallback is true).
 * - Tier 4: User-selected Backup Branches ONLY (in user-chosen order, never unselected cities!).
 */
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

  const passesBase = (s: Showtime, enforceHall: boolean) =>
    (!enforceHall || matchesHall(s.hallId, hallFilter)) &&
    isShowBookable(s, now) &&
    s.availableSeats >= Math.max(1, minSeats) &&
    (dateMode !== 'weekend' || isWeekendDate(s.date));

  const sortShows = (a: Showtime, b: Showtime) =>
    formatRank(a.format, formatPriority) - formatRank(b.format, formatPriority) ||
    `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`);

  const filterForMovie = (enforceHall: boolean) => {
    let list = shows
      .filter((s) => (!movieId || s.movieId === movieId) && passesBase(s, enforceHall))
      .sort(sortShows);
    if (list.length === 0 && keywordMovieIds.length > 0) {
      list = shows
        .filter((s) => keywordMovieIds.includes(s.movieId) && passesBase(s, enforceHall))
        .sort(sortShows);
    }
    return list;
  };

  let hallRelaxed = false;
  let bookableForMovie = filterForMovie(true);
  if (bookableForMovie.length === 0 && cascadeFallback && hallFilter.trim()) {
    bookableForMovie = filterForMovie(false);
    hallRelaxed = bookableForMovie.length > 0;
  }

  if (bookableForMovie.length === 0) return null;

  // 0. Exact showId match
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

  // 1. Tier 1: Primary branch + preferred date + preferred time window (try preferred hall first)
  let primaryShows = primaryVenueId
    ? bookableForMovie.filter((s) => s.venueId === primaryVenueId)
    : bookableForMovie;

  if (primaryShows.length === 0 && cascadeFallback && hallFilter.trim() && !hallRelaxed) {
    const relaxedAll = filterForMovie(false);
    const relaxedPrimary = primaryVenueId
      ? relaxedAll.filter((s) => s.venueId === primaryVenueId)
      : relaxedAll;
    if (relaxedPrimary.length > 0) {
      bookableForMovie = relaxedAll;
      primaryShows = relaxedPrimary;
      hallRelaxed = true;
    }
  }

  const tier1 = primaryShows.find(
    (s) =>
      (!preferredDate || s.date === preferredDate) &&
      matchesTimeWindow(s.time, preferredTimeWindow, preferredTimeRangeStart, preferredTimeRangeEnd) &&
      matchesFormat(s.format, preferredFormat)
  );
  if (tier1) {
    return {
      show: tier1,
      tier: hallRelaxed ? 'tier2-primary-any-time' : 'tier1-primary-slot',
      reason: hallRelaxed
        ? `Preferred hall unavailable — matched another hall on primary branch (${tier1.date} ${tier1.time} ${tier1.format})`
        : `Matched primary branch & preferred slot (${tier1.date} ${tier1.time} ${tier1.format})`,
    };
  }

  if (!cascadeFallback) return null;

  // 2. Tier 2: Primary branch + preferred format (any time) -> or ANY open time/format
  if (primaryShows.length > 0) {
    const fallbackPrimary =
      primaryShows.find((s) => matchesFormat(s.format, preferredFormat)) ?? primaryShows[0];
    return {
      show: fallbackPrimary,
      tier: 'tier2-primary-any-time',
      reason: hallRelaxed
        ? `Hall & slot fallback on primary branch (${fallbackPrimary.date} ${fallbackPrimary.time} ${fallbackPrimary.format})`
        : `Cascade fallback on primary branch (${fallbackPrimary.date} ${fallbackPrimary.time} ${fallbackPrimary.format})`,
    };
  }

  // If primary branch had zero shows, also relax hallFilter before checking backup branches
  if (hallFilter.trim() && !hallRelaxed) {
    const relaxedAll = filterForMovie(false);
    if (relaxedAll.length > 0) {
      bookableForMovie = relaxedAll;
      hallRelaxed = true;
    }
  }

  // 3. Tier 4: User-selected Backup Branches ONLY (strictly respects user's chosen branches)
  for (const backupId of backupVenueIds) {
    if (!backupId || backupId === primaryVenueId) continue;
    const backupShows = bookableForMovie.filter((s) => s.venueId === backupId);
    if (backupShows.length === 0) continue;

    const preferredBackup =
      backupShows.find(
        (s) =>
          (!preferredDate || s.date === preferredDate) &&
          matchesTimeWindow(s.time, preferredTimeWindow, preferredTimeRangeStart, preferredTimeRangeEnd) &&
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
