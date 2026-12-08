import {
  MAX_SEATS_PER_BOOKING,
  type AuditEntry,
  type Movie,
  type OrderDashboardStats,
  type StandingOrder,
} from './types';
import { isValidBdPhone, isValidPaymentMethod, isValidUuid } from './validators';

export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\u0980-\u09ff]+/g, ' ')
    .trim();
}

export type MovieMatchResult =
  | { status: 'matched'; movie: Movie; via: 'id' | 'exact-title' | 'single-partial' }
  | { status: 'ambiguous'; candidates: Array<{ id: string; title: string }> }
  | { status: 'none' };

/**
 * FR-02: Matches a standing order against live permitted movie listings
 * using stable provider ID first, then normalized title. Flags ambiguous
 * multi-title matches for owner review instead of guessing.
 */
export function matchMovieListing(
  movies: Movie[],
  movieId?: string,
  titleQuery?: string
): MovieMatchResult {
  if (movieId && isValidUuid(movieId)) {
    const byId = movies.find((m) => m.id === movieId);
    if (byId) return { status: 'matched', movie: byId, via: 'id' };
  }

  const normQuery = normalizeTitle(titleQuery ?? '');
  if (!normQuery) return { status: 'none' };

  const exactMatches = movies.filter((m) => normalizeTitle(m.title?.en ?? '') === normQuery);
  if (exactMatches.length === 1) {
    return { status: 'matched', movie: exactMatches[0], via: 'exact-title' };
  }
  if (exactMatches.length > 1) {
    return {
      status: 'ambiguous',
      candidates: exactMatches.map((m) => ({ id: m.id, title: m.title.en })),
    };
  }

  const partialMatches = movies.filter((m) => normalizeTitle(m.title?.en ?? '').includes(normQuery));
  if (partialMatches.length === 1) {
    return { status: 'matched', movie: partialMatches[0], via: 'single-partial' };
  }
  if (partialMatches.length > 1) {
    return {
      status: 'ambiguous',
      candidates: partialMatches.map((m) => ({ id: m.id, title: m.title.en })),
    };
  }

  return { status: 'none' };
}

/**
 * FR-03: Enforces mandatory fields and total price cap (including fees)
 * before allowing booking execution.
 */
export function validateStandingOrderForBooking(
  order: StandingOrder,
  estimatedTotalPaisa?: number
): { valid: boolean; error?: string } {
  if (!order.venueId || !isValidUuid(order.venueId)) {
    return { valid: false, error: 'Missing mandatory field: Primary Branch.' };
  }
  if (!order.movieId && !order.titleQuery.trim()) {
    return { valid: false, error: 'Missing mandatory field: Movie selection or title.' };
  }
  if (
    !Number.isInteger(order.seatCount) ||
    order.seatCount < 1 ||
    order.seatCount > MAX_SEATS_PER_BOOKING
  ) {
    return { valid: false, error: 'Seat count must be between 1 and 10.' };
  }
  if (!isValidPaymentMethod(order.paymentMethod)) {
    return { valid: false, error: 'Missing mandatory field: Payment Method.' };
  }
  const phone = order.phone.trim();
  if (phone.length > 0 && !isValidBdPhone(phone)) {
    return { valid: false, error: 'Invalid Bangladeshi phone number (01[3-9]XXXXXXXX).' };
  }
  if (
    order.maxTotalPaisa > 0 &&
    typeof estimatedTotalPaisa === 'number' &&
    estimatedTotalPaisa > order.maxTotalPaisa
  ) {
    return {
      valid: false,
      error: `Total ৳${(estimatedTotalPaisa / 100).toFixed(0)} exceeds order cap ৳${(
        order.maxTotalPaisa / 100
      ).toFixed(0)}.`,
    };
  }
  return { valid: true };
}

/**
 * FR-01: Expires active/paused standing orders whose deadline has passed.
 */
export function expireStaleOrders(
  orders: StandingOrder[],
  nowMs: number = Date.now()
): { orders: StandingOrder[]; changed: boolean } {
  let changed = false;
  const next = orders.map((order) => {
    if (
      (order.status === 'active' || order.status === 'paused' || order.status === 'needs_review') &&
      order.expiresAt
    ) {
      const expMs = Date.parse(order.expiresAt);
      if (!Number.isNaN(expMs) && nowMs >= expMs) {
        changed = true;
        return {
          ...order,
          status: 'expired' as const,
          statusReason: 'Standing order expired at scheduled deadline.',
          updatedAt: new Date(nowMs).toISOString(),
        };
      }
    }
    return order;
  });
  return { orders: next, changed };
}

export function computeDashboardStats(
  orders: StandingOrder[],
  globalPaused: boolean
): OrderDashboardStats {
  const stats: OrderDashboardStats = {
    active: 0,
    paused: 0,
    held: 0,
    confirmedPaid: 0,
    needsReview: 0,
    expiredOrCancelled: 0,
    globalPaused,
  };
  for (const o of orders) {
    if (o.status === 'active') stats.active += 1;
    else if (o.status === 'paused') stats.paused += 1;
    else if (o.status === 'held') stats.held += 1;
    else if (o.status === 'confirmed_paid') stats.confirmedPaid += 1;
    else if (o.status === 'needs_review') stats.needsReview += 1;
    else stats.expiredOrCancelled += 1;
  }
  return stats;
}

/**
 * FR-10: Redacts sensitive PII/secrets (emails, BD phone numbers, JWTs, cookies)
 * before persisting audit logs to storage.
 */
export function redactSensitiveText(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/gi, 'Bearer [REDACTED_JWT]')
    .replace(/eyJ[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/g, '[REDACTED_JWT]')
    .replace(/__Host-kc_session=[^;\s]+/gi, '__Host-kc_session=[REDACTED]')
    .replace(/([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, '$1***@$2')
    .replace(/\b(01[3-9]\d)\d{5}(\d{2})\b/g, '$1*****$2');
}

export function createRedactedAuditEntry(
  level: AuditEntry['level'],
  action: string,
  message: string,
  orderId?: string
): AuditEntry {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: new Date().toISOString(),
    level,
    orderId,
    action,
    message: redactSensitiveText(message),
  };
}
