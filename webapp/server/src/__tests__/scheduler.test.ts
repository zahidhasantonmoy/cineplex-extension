import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { selectOptimalSeats } from '../core/seatSelector.js';
import { findBestShowtimeCascade } from '../core/showMatcher.js';
import { matchesTimeWindow } from '../core/timeUtils.js';
import type { Seat, Showtime } from '../core/types.js';
import { AppDatabase } from '../db.js';
import { signAppSessionToken, verifyAppLogin, verifyAppSessionToken } from '../services/appAuth.js';
import { EventsHub } from '../services/eventsHub.js';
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
});
