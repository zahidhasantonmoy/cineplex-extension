import { describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  computeServerOffsetFromHeader,
  fetchShowAvailability,
  fetchVenues,
  formatShowTime12h,
  isShowBookable,
  matchesTimeWindow,
} from '../lib/api';
import type { Showtime } from '../lib/types';

describe('api client helpers', () => {
  it('unwraps and sorts active venues', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [
        { id: '2', shortCode: 'SKS', slug: 'sks', name: { en: 'SKS Tower' }, cityName: 'Dhaka', isActive: true },
        { id: '1', shortCode: 'BSC', slug: 'bsc', name: { en: 'Bashundhara City' }, cityName: 'Dhaka', isActive: true },
        { id: '3', shortCode: 'OLD', slug: 'old', name: { en: 'Closed' }, cityName: 'Dhaka', isActive: false },
      ],
    } as unknown as Response);

    const venues = await fetchVenues(mockFetch as unknown as typeof fetch);
    expect(venues).toHaveLength(2);
    expect(venues[0].shortCode).toBe('BSC');
    expect(venues[1].shortCode).toBe('SKS');
  });

  it('rejects non-UUID showId before hitting network', async () => {
    const mockFetch = vi.fn();
    await expect(
      fetchShowAvailability('invalid-id', mockFetch as unknown as typeof fetch)
    ).rejects.toThrow(ApiError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('formats 24h showtime strings into 12h AM/PM', () => {
    expect(formatShowTime12h('11:00')).toBe('11:00 AM');
    expect(formatShowTime12h('14:30')).toBe('2:30 PM');
    expect(formatShowTime12h('00:15')).toBe('12:15 AM');
  });

  it('enforces 60-minute online sales cutoff accurately', () => {
    const show: Showtime = {
      id: 'af517b58-6747-4f00-be15-b3986a1d3383',
      movieId: '72e32e61-bde4-4888-8c02-aebab8296e65',
      venueId: '8be12859-1385-45b6-89da-46ab8154ea3d',
      hallId: '0ed346d1-9031-5032-9193-d77104a89810',
      date: '2026-12-08',
      time: '14:00',
      format: '2D',
      status: 'Selling',
      totalSeats: 200,
      availableSeats: 50,
      pricing: [{ category: 'premium', price: 40000 }],
      effectiveOnlineSalesCutoffMinutes: 60,
    };

    // 12:30 Dhaka time -> 90 mins before show -> bookable
    expect(isShowBookable(show, new Date('2026-12-08T12:30:00+06:00'))).toBe(true);
    // 13:15 Dhaka time -> 45 mins before show -> closed
    expect(isShowBookable(show, new Date('2026-12-08T13:15:00+06:00'))).toBe(false);
  });

  it('matches showtime time windows accurately', () => {
    expect(matchesTimeWindow('10:30', 'morning')).toBe(true);
    expect(matchesTimeWindow('14:00', 'morning')).toBe(false);
    expect(matchesTimeWindow('14:00', 'afternoon')).toBe(true);
    expect(matchesTimeWindow('19:30', 'evening')).toBe(true);
    expect(matchesTimeWindow('19:30', 'any')).toBe(true);
    expect(matchesTimeWindow('14:30', 'custom', '14:00', '18:00')).toBe(true);
    expect(matchesTimeWindow('14:00', 'custom', '14:00', '18:00')).toBe(true);
    expect(matchesTimeWindow('18:00', 'custom', '14:00', '18:00')).toBe(true);
    expect(matchesTimeWindow('13:59', 'custom', '14:00', '18:00')).toBe(false);
    expect(matchesTimeWindow('18:01', 'custom', '14:00', '18:00')).toBe(false);
    expect(matchesTimeWindow('23:30', 'custom', '22:00', '02:00')).toBe(true);
    expect(matchesTimeWindow('01:00', 'custom', '22:00', '02:00')).toBe(true);
    expect(matchesTimeWindow('12:00', 'custom', '22:00', '02:00')).toBe(false);
  });

  it('computes RTT-compensated server clock offset from HTTP Date header', () => {
    const serverDate = 'Tue, 08 Dec 2026 04:00:02 GMT';
    const serverMs = Date.parse(serverDate);
    // Suppose local clock is 1500ms behind server, RTT = 200ms
    const reqStart = serverMs - 1600;
    const reqEnd = serverMs - 1400;
    expect(computeServerOffsetFromHeader(serverDate, reqStart, reqEnd)).toBe(1500);
    expect(computeServerOffsetFromHeader(null, reqStart, reqEnd)).toBeNull();
  });
});
