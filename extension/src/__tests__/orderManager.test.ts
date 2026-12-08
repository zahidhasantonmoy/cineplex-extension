import { describe, expect, it } from 'vitest';
import {
  computeDashboardStats,
  expireStaleOrders,
  matchMovieListing,
  redactSensitiveText,
  validateStandingOrderForBooking,
} from '../lib/orderManager';
import type { Movie, StandingOrder } from '../lib/types';

function makeOrder(overrides: Partial<StandingOrder> = {}): StandingOrder {
  const now = new Date().toISOString();
  return {
    id: 'order-1',
    label: 'Doomsday · BSC',
    titleQuery: 'Avengers: Doomsday',
    movieId: '644a3bb9-0dca-4b45-87b4-f86c90936dc5',
    venueId: '8be12859-1385-45b6-89da-46ab8154ea3d',
    backupVenueIds: [],
    date: '',
    timeWindow: 'any',
    preferredFormat: '3D',
    hallFilter: '',
    category: 'any',
    seatCount: 2,
    zone: 'middle',
    allowNonContiguous: false,
    fallbackToAnyCategory: true,
    cascadeFallback: true,
    maxTotalPaisa: 120000,
    paymentMethod: 'sslcommerz-banglaqr',
    phone: '01712345678',
    autoClickPay: true,
    dryRun: false,
    status: 'active',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('FR-01..FR-10 orderManager', () => {
  it('FR-01: expires standing orders past expiresAt', () => {
    const expiredOrder = makeOrder({
      id: 'exp-1',
      expiresAt: '2026-12-01T00:00:00Z',
    });
    const activeOrder = makeOrder({
      id: 'act-1',
      expiresAt: '2026-12-30T00:00:00Z',
    });
    const res = expireStaleOrders([expiredOrder, activeOrder], Date.parse('2026-12-08T00:00:00Z'));
    expect(res.changed).toBe(true);
    expect(res.orders[0].status).toBe('expired');
    expect(res.orders[1].status).toBe('active');
  });

  it('FR-02: matches stable ID, exact normalized title, and flags ambiguous matches for review', () => {
    const movies: Movie[] = [
      { id: '644a3bb9-0dca-4b45-87b4-f86c90936dc5', slug: 'a1', title: { en: 'Avengers: Doomsday' } },
      { id: '644a3bb9-0dca-4b45-87b4-f86c90936dc6', slug: 'a2', title: { en: 'Avengers: Endgame Encore' } },
    ];

    expect(matchMovieListing(movies, '644a3bb9-0dca-4b45-87b4-f86c90936dc5').status).toBe('matched');
    expect(matchMovieListing(movies, '', 'avengers doomsday').status).toBe('matched');

    const amb = matchMovieListing(movies, '', 'Avengers');
    expect(amb.status).toBe('ambiguous');
    if (amb.status === 'ambiguous') {
      expect(amb.candidates).toHaveLength(2);
    }
  });

  it('FR-03: blocks booking on missing mandatory fields or price cap breach', () => {
    expect(validateStandingOrderForBooking(makeOrder(), 100000)).toEqual({ valid: true });
    expect(validateStandingOrderForBooking(makeOrder({ venueId: '' })).valid).toBe(false);
    expect(validateStandingOrderForBooking(makeOrder(), 150000).valid).toBe(false);
  });

  it('FR-10: computes dashboard stats and redacts PII/tokens in audit history', () => {
    const stats = computeDashboardStats(
      [
        makeOrder({ status: 'active' }),
        makeOrder({ id: 'o2', status: 'held' }),
        makeOrder({ id: 'o3', status: 'confirmed_paid' }),
        makeOrder({ id: 'o4', status: 'paused' }),
      ],
      true
    );
    expect(stats).toMatchObject({
      active: 1,
      held: 1,
      confirmedPaid: 1,
      paused: 1,
      globalPaused: true,
    });

    const raw =
      'User testuser@example.com phone 01712345678 token Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig';
    const redacted = redactSensitiveText(raw);
    expect(redacted).not.toContain('testuser@example.com');
    expect(redacted).not.toContain('01712345678');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(redacted).toContain('[REDACTED_JWT]');
  });
});
