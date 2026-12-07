import { isShowBookable, matchesTimeWindow } from './api';
import type { ShowFormat, Showtime, TimeWindow } from './types';

export interface ShowMatchOptions {
  shows: Showtime[];
  movieId: string;
  primaryVenueId: string;
  backupVenueIds?: string[];
  preferredShowId?: string;
  preferredDate?: string;
  preferredTimeWindow?: TimeWindow;
  preferredFormat?: ShowFormat;
  minSeats: number;
  cascadeFallback?: boolean;
  now?: Date;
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
    primaryVenueId,
    backupVenueIds = [],
    preferredShowId,
    preferredDate,
    preferredTimeWindow = 'any',
    preferredFormat = 'any',
    minSeats,
    cascadeFallback = true,
    now = new Date(),
  } = options;

  const bookableForMovie = shows
    .filter(
      (s) =>
        (!movieId || s.movieId === movieId) &&
        isShowBookable(s, now) &&
        s.availableSeats >= Math.max(1, minSeats)
    )
    .sort((a, b) => `${a.date}T${a.time}`.localeCompare(`${b.date}T${b.time}`));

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

  // 1. Tier 1: Primary branch + preferred date + preferred time window
  const primaryShows = primaryVenueId
    ? bookableForMovie.filter((s) => s.venueId === primaryVenueId)
    : bookableForMovie;

  const tier1 = primaryShows.find(
    (s) =>
      (!preferredDate || s.date === preferredDate) &&
      matchesTimeWindow(s.time, preferredTimeWindow) &&
      matchesFormat(s.format, preferredFormat)
  );
  if (tier1) {
    return {
      show: tier1,
      tier: 'tier1-primary-slot',
      reason: `Matched primary branch & preferred slot (${tier1.date} ${tier1.time} ${tier1.format})`,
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
      reason: `Cascade fallback on primary branch (${fallbackPrimary.date} ${fallbackPrimary.time} ${fallbackPrimary.format})`,
    };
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
          matchesTimeWindow(s.time, preferredTimeWindow) &&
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
