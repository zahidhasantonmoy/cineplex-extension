import { describe, expect, it } from 'vitest';
import { findBestShowtimeCascade, isWeekendDate, resolveKeywordMovieIds } from '../lib/showMatcher';
import type { Showtime } from '../lib/types';

const NOW = new Date('2026-12-08T08:00:00+06:00');

function makeShow(overrides: Partial<Showtime>): Showtime {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    movieId: 'movie-doomsday',
    venueId: 'venue-bsc',
    hallId: 'hall-1',
    date: '2026-12-18',
    time: '19:00',
    format: '3D',
    status: 'Selling',
    totalSeats: 200,
    availableSeats: 50,
    pricing: [{ category: 'premium', price: 50000 }],
    effectiveOnlineSalesCutoffMinutes: 60,
    ...overrides,
  };
}

describe('findBestShowtimeCascade', () => {
  it('matches Tier 1 (primary branch + preferred date + preferred time window)', () => {
    const shows = [
      makeShow({ id: 'show-morning', time: '10:30' }),
      makeShow({ id: 'show-evening', time: '19:00' }),
    ];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredDate: '2026-12-18',
      preferredTimeWindow: 'evening',
      minSeats: 2,
      now: NOW,
    });
    expect(res?.tier).toBe('tier1-primary-slot');
    expect(res?.show.id).toBe('show-evening');
  });

  it('cascades to Tier 2 (any open time on primary branch) when preferred slot unavailable', () => {
    const shows = [makeShow({ id: 'show-morning', time: '10:30' })];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredDate: '2026-12-18',
      preferredTimeWindow: 'evening',
      minSeats: 2,
      cascadeFallback: true,
      now: NOW,
    });
    expect(res?.tier).toBe('tier2-primary-any-time');
    expect(res?.show.id).toBe('show-morning');
  });

  it('cascades to Tier 4 (selected backup branch) ONLY when primary branch has no shows', () => {
    const shows = [
      makeShow({ id: 'show-chittagong', venueId: 'venue-bli', time: '18:00' }),
      makeShow({ id: 'show-sks', venueId: 'venue-sks', time: '19:30' }),
    ];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      backupVenueIds: ['venue-sks'],
      minSeats: 2,
      cascadeFallback: true,
      now: NOW,
    });
    expect(res?.tier).toBe('tier4-backup-branch');
    expect(res?.show.id).toBe('show-sks');
  });

  it('NEVER selects an unselected branch (e.g. Chattogram when only Dhaka primary is chosen)', () => {
    const shows = [makeShow({ id: 'show-chittagong', venueId: 'venue-bli', time: '18:00' })];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      backupVenueIds: [],
      minSeats: 2,
      cascadeFallback: true,
      now: NOW,
    });
    expect(res).toBeNull();
  });

  it('prefers 3D format first and falls back to 2D when 3D is unavailable', () => {
    const both = [
      makeShow({ id: 'show-2d', format: '2D', time: '19:00' }),
      makeShow({ id: 'show-3d', format: '3D', time: '19:30' }),
    ];
    const res3d = findBestShowtimeCascade({
      shows: both,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredFormat: '3D',
      minSeats: 2,
      now: NOW,
    });
    expect(res3d?.show.id).toBe('show-3d');

    const only2d = [makeShow({ id: 'show-2d', format: '2D', time: '19:00' })];
    const fallback = findBestShowtimeCascade({
      shows: only2d,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredFormat: '3D',
      minSeats: 2,
      cascadeFallback: true,
      now: NOW,
    });
    expect(fallback?.tier).toBe('tier2-primary-any-time');
    expect(fallback?.show.id).toBe('show-2d');
  });

  it('ranks formats by priority (IMAX before 2D)', () => {
    const shows = [
      makeShow({ id: 'show-2d', format: '2D', time: '10:00' }),
      makeShow({ id: 'show-imax', format: 'IMAX', time: '21:00' }),
    ];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      formatPriority: ['IMAX', '2D'],
      minSeats: 2,
      now: NOW,
    });
    expect(res?.show.id).toBe('show-imax');
  });

  it('weekend mode keeps only Fri/Sat shows', () => {
    const shows = [
      makeShow({ id: 'show-wed', date: '2026-12-16' }),
      makeShow({ id: 'show-fri', date: '2026-12-18' }),
    ];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      dateMode: 'weekend',
      minSeats: 2,
      now: NOW,
    });
    expect(res?.show.id).toBe('show-fri');
    expect(isWeekendDate('2026-12-16')).toBe(false);
  });

  it('any-open date mode ignores the preferred date', () => {
    const shows = [makeShow({ id: 'show-later', date: '2026-12-20' })];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredDate: '2026-12-18',
      dateMode: 'any-open',
      minSeats: 2,
      cascadeFallback: false,
      now: NOW,
    });
    expect(res?.show.id).toBe('show-later');
  });

  it('falls back to title keyword movies when selected movie has no shows', () => {
    const shows = [makeShow({ id: 'show-kw', movieId: 'movie-new' })];
    const ids = resolveKeywordMovieIds([{ id: 'movie-new', title: { en: 'Dune: Part Three' } }], 'dune');
    expect(ids).toEqual(['movie-new']);
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      keywordMovieIds: ids,
      primaryVenueId: 'venue-bsc',
      minSeats: 2,
      now: NOW,
    });
    expect(res?.show.id).toBe('show-kw');
  });

  it('matches shows within custom time range', () => {
    const shows = [
      makeShow({ id: 'show-early', time: '11:30' }),
      makeShow({ id: 'show-in-range', time: '16:15' }),
      makeShow({ id: 'show-late', time: '21:00' }),
    ];
    const res = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredDate: '2026-12-18',
      preferredTimeWindow: 'custom',
      preferredTimeRangeStart: '15:00',
      preferredTimeRangeEnd: '19:30',
      minSeats: 2,
      cascadeFallback: false,
      now: NOW,
    });
    expect(res?.show.id).toBe('show-in-range');
    expect(res?.tier).toBe('tier1-primary-slot');

    const noMatch = findBestShowtimeCascade({
      shows,
      movieId: 'movie-doomsday',
      primaryVenueId: 'venue-bsc',
      preferredDate: '2026-12-18',
      preferredTimeWindow: 'custom',
      preferredTimeRangeStart: '12:00',
      preferredTimeRangeEnd: '14:00',
      minSeats: 2,
      cascadeFallback: false,
      now: NOW,
    });
    expect(noMatch).toBeNull();
  });
});
