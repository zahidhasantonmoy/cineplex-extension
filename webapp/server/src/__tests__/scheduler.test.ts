import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { selectOptimalSeats } from '../core/seatSelector.js';
import { findBestShowtimeCascade, resolveKeywordMovieIds } from '../core/showMatcher.js';
import { matchesTimeWindow } from '../core/timeUtils.js';
import type { Seat, Showtime } from '../core/types.js';
import { AppDatabase } from '../db.js';
import { signAppSessionToken, verifyAppLogin, verifyAppSessionToken } from '../services/appAuth.js';
import { EventsHub } from '../services/eventsHub.js';
import { CineplexApiError } from '../services/cineplexClient.js';
import { TaskScheduler } from '../services/scheduler.js';

describe('VPS server core logic', () => {
  it('matches custom time range including overnight wraparound', () => {
    assert.equal(matchesTimeWindow('15:30', 'custom', '14:00', '18:00'), true);
    assert.equal(matchesTimeWindow('14:00', 'custom', '14:00', '18:00'), true);
    assert.equal(matchesTimeWindow('18:00', 'custom', '14:00', '18:00'), true);
    assert.equal(matchesTimeWindow('13:59', 'custom', '14:00', '18:00'), false);
    assert.equal(matchesTimeWindow('23:15', 'custom', '22:00', '02:00'), true);
    assert.equal(matchesTimeWindow('01:15', 'custom', '22:00', '02:00'), true);
  });

  it('finds best showtime inside custom time range', () => {
    const now = new Date('2026-12-10T10:00:00+06:00');
    const shows: Showtime[] = [
      {
        id: 's1',
        movieId: 'm1',
        venueId: 'v1',
        hallId: 'h1',
        date: '2026-12-18',
        time: '11:00',
        format: '2D',
        status: 'Selling',
        totalSeats: 100,
        availableSeats: 50,
        pricing: [{ category: 'Regular', price: 40000 }],
      },
      {
        id: 's2',
        movieId: 'm1',
        venueId: 'v1',
        hallId: 'h1',
        date: '2026-12-18',
        time: '16:30',
        format: '2D',
        status: 'Selling',
        totalSeats: 100,
        availableSeats: 50,
        pricing: [{ category: 'Regular', price: 40000 }],
      },
    ];
    const match = findBestShowtimeCascade({
      shows,
      movieId: 'm1',
      primaryVenueId: 'v1',
      preferredDate: '2026-12-18',
      preferredTimeWindow: 'custom',
      preferredTimeRangeStart: '15:00',
      preferredTimeRangeEnd: '19:00',
      minSeats: 2,
      cascadeFallback: false,
      now,
    });
    assert.equal(match?.show.id, 's2');
  });

  it('selects contiguous middle seats', () => {
    const seats: Seat[] = [
      { seatId: 'E01', row: 'E', column: 1, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E02', row: 'E', column: 2, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E03', row: 'E', column: 3, category: 'Regular', status: 'Available', onlineLocked: false },
    ];
    const pick = selectOptimalSeats({
      seats,
      pricing: [{ category: 'Regular', price: 40000 }],
      count: 2,
      category: 'any',
      zone: 'middle',
    });
    assert.equal(pick?.seatIds.length, 2);
  });

  it('falls back to optimal available seats when manually selected seat is already booked', () => {
    const seats: Seat[] = [
      { seatId: 'E01', row: 'E', column: 1, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'E02', row: 'E', column: 2, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E03', row: 'E', column: 3, category: 'Regular', status: 'Available', onlineLocked: false },
    ];
    const pick = selectOptimalSeats({
      seats,
      pricing: [{ category: 'Regular', price: 40000 }],
      count: 2,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['E01'],
    });
    assert.ok(pick, 'should fall back instead of returning null');
    assert.deepEqual(pick.seatIds, ['E02', 'E03']);
  });

  it('keeps manual seat and auto-fills adjacent seat when manual picks are fewer than seatCount', () => {
    const seats: Seat[] = [
      { seatId: 'E01', row: 'E', column: 1, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E02', row: 'E', column: 2, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E03', row: 'E', column: 3, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'F05', row: 'F', column: 5, category: 'Regular', status: 'Available', onlineLocked: false },
    ];
    const pick = selectOptimalSeats({
      seats,
      pricing: [{ category: 'Regular', price: 40000 }],
      count: 2,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['E02'],
    });
    assert.ok(pick, 'should return 2 seats including manual E02');
    assert.equal(pick.seatIds.length, 2);
    assert.ok(pick.seatIds.includes('E02'));
    assert.ok(pick.seatIds.includes('E01') || pick.seatIds.includes('E03'));
  });

  it('falls back from booked 1st Choice to exact 2nd Choice seats', () => {
    const seats: Seat[] = [
      { seatId: 'D05', row: 'D', column: 5, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'D06', row: 'D', column: 6, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E05', row: 'E', column: 5, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'E06', row: 'E', column: 6, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'F05', row: 'F', column: 5, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'F06', row: 'F', column: 6, category: 'Regular', status: 'Available', onlineLocked: false },
    ];
    const pick = selectOptimalSeats({
      seats,
      pricing: [{ category: 'Regular', price: 40000 }],
      count: 2,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['E05', 'E06'],
      secondarySeatIds: ['F05', 'F06'],
    });
    assert.ok(pick);
    assert.deepEqual(pick.seatIds, ['F05', 'F06']);
  });

  it('falls back to Next Side seats (same row) when 1st & 2nd Choice are booked', () => {
    const seats: Seat[] = [
      { seatId: 'D05', row: 'D', column: 5, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'D06', row: 'D', column: 6, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E05', row: 'E', column: 5, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'E06', row: 'E', column: 6, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'E07', row: 'E', column: 7, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E08', row: 'E', column: 8, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'F05', row: 'F', column: 5, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'F06', row: 'F', column: 6, category: 'Regular', status: 'Booked', onlineLocked: false },
    ];
    const pick = selectOptimalSeats({
      seats,
      pricing: [{ category: 'Regular', price: 40000 }],
      count: 2,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['E05', 'E06'],
      secondarySeatIds: ['F05', 'F06'],
    });
    assert.ok(pick);
    assert.deepEqual(pick.seatIds, ['E07', 'E08']);
  });

  it('falls back to Next Front seats (row toward screen) when 1st Choice row is full', () => {
    const seats: Seat[] = [
      { seatId: 'D05', row: 'D', column: 5, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'D06', row: 'D', column: 6, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'E05', row: 'E', column: 5, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'E06', row: 'E', column: 6, category: 'Regular', status: 'Booked', onlineLocked: false },
      { seatId: 'F05', row: 'F', column: 5, category: 'Regular', status: 'Available', onlineLocked: false },
      { seatId: 'F06', row: 'F', column: 6, category: 'Regular', status: 'Available', onlineLocked: false },
    ];
    const pick = selectOptimalSeats({
      seats,
      pricing: [{ category: 'Regular', price: 40000 }],
      count: 2,
      category: 'any',
      zone: 'back',
      manualSeatIds: ['E05', 'E06'],
    });
    assert.ok(pick);
    assert.deepEqual(pick.seatIds, ['D05', 'D06']);
  });

  it('persists tasks and settings in SQLite AppDatabase', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cineplex-db-'));
    try {
      const db = new AppDatabase(dir);
      db.updateSettings({ telegramChatId: '123456789' });
      assert.equal(db.getSettings().telegramChatId, '123456789');

      db.saveTask({
        id: 't1',
        label: 'Avengers Task',
        venueId: 'v1',
        backupVenueIds: [],
        movieId: 'm1',
        titleKeyword: '',
        date: '2026-12-18',
        dateMode: 'exact',
        timeWindow: 'custom',
        timeRangeStart: '15:00',
        timeRangeEnd: '20:00',
        preferredFormat: 'any',
        hallFilter: '',
        category: 'any',
        seatCount: 2,
        zone: 'middle',
        allowNonContiguous: false,
        fallbackToAnyCategory: true,
        cascadeFallback: true,
        maxTotalPaisa: 0,
        phone: '01700000000',
        paymentMethod: 'sslcommerz-banglaqr',
        scheduledAt: '2026-12-18T14:00:00.000Z',
        preNotifySent: false,
        status: 'scheduled',
        statusReason: 'Scheduled',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      const tasks = db.listTasks();
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].timeRangeStart, '15:00');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies .env app login credentials and signed session tokens', () => {
    process.env.APP_USERNAME = 'testadmin';
    process.env.APP_PASSWORD = 'secret-password';
    process.env.APP_AUTH_SECRET = 'unit-test-hmac-secret';

    assert.equal(verifyAppLogin('testadmin', 'secret-password'), true);
    assert.equal(verifyAppLogin('testadmin', 'wrong'), false);

    const token = signAppSessionToken('testadmin');
    const verified = verifyAppSessionToken(token);
    assert.equal(verified.valid, true);
    assert.equal(verified.username, 'testadmin');
    assert.equal(verifyAppSessionToken(`${token}tampered`).valid, false);
  });

  it('does NOT run scheduled tasks immediately when scheduledAt is in the future or missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cineplex-sched-'));
    try {
      const db = new AppDatabase(dir);
      const events = new EventsHub();
      const scheduler = new TaskScheduler(db, events, 60_000, 'http://localhost:4100');

      const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
      const base = {
        venueId: 'v1',
        backupVenueIds: [],
        movieId: 'm1',
        titleKeyword: '',
        date: '2026-12-18',
        dateMode: 'exact' as const,
        timeWindow: 'any' as const,
        timeRangeStart: '14:00',
        timeRangeEnd: '21:00',
        preferredFormat: 'any' as const,
        hallFilter: '',
        category: 'any',
        seatCount: 2,
        zone: 'middle' as const,
        allowNonContiguous: false,
        fallbackToAnyCategory: true,
        cascadeFallback: true,
        maxTotalPaisa: 0,
        phone: '',
        paymentMethod: 'sslcommerz-banglaqr' as const,
        preNotifySent: false,
        status: 'scheduled' as const,
        statusReason: 'Scheduled',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      db.saveTask({ ...base, id: 'future-task', label: 'Future Task', scheduledAt: futureIso });
      db.saveTask({ ...base, id: 'empty-task', label: 'Empty Time Task', scheduledAt: '' });

      await scheduler.tick();

      assert.equal(db.getTask('future-task')?.status, 'scheduled');
      assert.equal(db.getTask('empty-task')?.status, 'paused');
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms precision setTimeout for tasks within 10s without firing early before preFireLeadMs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cineplex-prec-'));
    try {
      const db = new AppDatabase(dir);
      const events = new EventsHub();
      const scheduler = new TaskScheduler(db, events, 60_000, 'http://localhost:4100');

      const soonIso = new Date(Date.now() + 5_000).toISOString();
      db.saveTask({
        id: 'prec-task',
        label: 'Precision Task',
        venueId: 'v1',
        backupVenueIds: [],
        movieId: 'm1',
        titleKeyword: '',
        date: '2026-12-18',
        dateMode: 'exact',
        timeWindow: 'any',
        timeRangeStart: '14:00',
        timeRangeEnd: '21:00',
        preferredFormat: 'any',
        hallFilter: '',
        category: 'any',
        seatCount: 2,
        zone: 'middle',
        allowNonContiguous: false,
        fallbackToAnyCategory: true,
        cascadeFallback: true,
        maxTotalPaisa: 0,
        phone: '',
        paymentMethod: 'sslcommerz-banglaqr',
        scheduledAt: soonIso,
        preFireLeadMs: 350,
        preNotifySent: true,
        status: 'scheduled',
        statusReason: 'Scheduled',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });

      await scheduler.tick();
      // Should still be scheduled (waiting on precision setTimeout at T-350ms, not fired early!)
      assert.equal(db.getTask('prec-task')?.status, 'scheduled');
      scheduler.stop();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches unlisted movie ONLY by keyword aliases and never unrelated movies', () => {
    const now = new Date('2026-12-10T10:00:00+06:00');
    const movies = [
      { id: 'm-other', title: { en: 'Clayface' } },
      { id: 'm-target', title: { en: 'Avengers: Doomsday' } },
    ];
    const shows: Showtime[] = [
      {
        id: 's-other',
        movieId: 'm-other',
        venueId: 'v-cpu',
        hallId: 'hall-royal',
        date: '2026-12-20',
        time: '18:00',
        format: '3D',
        status: 'Selling',
        totalSeats: 100,
        availableSeats: 50,
        pricing: [{ category: 'Royal', price: 100000 }],
      },
      {
        id: 's-target',
        movieId: 'm-target',
        venueId: 'v-cpu',
        hallId: 'hall-royal',
        date: '2026-12-20',
        time: '19:00',
        format: '3D',
        status: 'Selling',
        totalSeats: 100,
        availableSeats: 50,
        pricing: [{ category: 'Royal', price: 100000 }],
      },
    ];

    const kwIds = resolveKeywordMovieIds(movies, 'Dune, Doomsday');
    assert.deepEqual(kwIds, ['m-target']);

    const matched = findBestShowtimeCascade({
      shows,
      movieId: '',
      keywordMovieIds: kwIds,
      primaryVenueId: 'v-cpu',
      dateMode: 'any-open',
      minSeats: 2,
      now,
    });
    assert.equal(matched?.show.id, 's-target');

    const noMatch = findBestShowtimeCascade({
      shows,
      movieId: '',
      keywordMovieIds: resolveKeywordMovieIds(movies, 'Avatar'),
      primaryVenueId: 'v-cpu',
      dateMode: 'any-open',
      minSeats: 2,
      now,
    });
    assert.equal(noMatch, null);
  });

  it('cascades hallFilter to other halls when cascadeFallback is true', () => {
    const now = new Date('2026-12-10T10:00:00+06:00');
    const shows: Showtime[] = [
      {
        id: 's-vip',
        movieId: 'm1',
        venueId: 'v-cpu',
        hallId: 'hall-vip',
        date: '2026-12-20',
        time: '19:00',
        format: '3D',
        status: 'Selling',
        totalSeats: 100,
        availableSeats: 20,
        pricing: [{ category: 'VIP', price: 80000 }],
      },
    ];

    const strictNull = findBestShowtimeCascade({
      shows,
      movieId: 'm1',
      primaryVenueId: 'v-cpu',
      dateMode: 'any-open',
      hallFilter: 'hall-royal',
      minSeats: 2,
      cascadeFallback: false,
      now,
    });
    assert.equal(strictNull, null);

    const cascaded = findBestShowtimeCascade({
      shows,
      movieId: 'm1',
      primaryVenueId: 'v-cpu',
      dateMode: 'any-open',
      hallFilter: 'hall-royal',
      minSeats: 2,
      cascadeFallback: true,
      now,
    });
    assert.equal(cascaded?.show.id, 's-vip');
    assert.equal(cascaded?.tier, 'tier2-primary-any-time');
  });

  it('preserves structured upstream error code on CineplexApiError (e.g. HOLD_TURNSTILE_REQUIRED)', () => {
    const err = new CineplexApiError('API 400: Turnstile required', 400, 'HOLD_TURNSTILE_REQUIRED');
    assert.equal(err.status, 400);
    assert.equal(err.code, 'HOLD_TURNSTILE_REQUIRED');
  });
});
