import { MAX_SEATS_PER_BOOKING, type PaymentMethod } from './types';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BD_PHONE_REGEX = /^01[3-9]\d{8}$/;
const SEAT_ID_REGEX = /^[A-Z0-9-]{1,12}$/i;

export function isValidUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

export function isValidBdPhone(value: unknown): value is string {
  return typeof value === 'string' && BD_PHONE_REGEX.test(value.trim());
}

export function isValidSeatId(value: unknown): value is string {
  return typeof value === 'string' && SEAT_ID_REGEX.test(value.trim());
}

export function isValidSeatCount(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_SEATS_PER_BOOKING
  );
}

export function isValidPaymentMethod(value: unknown): value is PaymentMethod {
  return value === 'sslcommerz-banglaqr' || value === 'sslcommerz';
}

export function isWithinBudget(totalPaisa: number, maxBudgetPaisa: number): boolean {
  if (!Number.isFinite(totalPaisa) || !Number.isFinite(maxBudgetPaisa)) {
    return false;
  }
  if (totalPaisa <= 0 || maxBudgetPaisa <= 0) {
    return false;
  }
  return totalPaisa <= maxBudgetPaisa;
}

export function sanitizeSeatIds(seatIds: unknown): string[] {
  if (!Array.isArray(seatIds)) return [];
  const unique = new Set<string>();
  for (const id of seatIds) {
    if (isValidSeatId(id)) {
      unique.add(id.trim().toUpperCase());
      if (unique.size >= MAX_SEATS_PER_BOOKING) break;
    }
  }
  return Array.from(unique);
}

export function formatBdt(paisa: number): string {
  if (!Number.isFinite(paisa)) return '৳0';
  const bdt = paisa / 100;
  return Number.isInteger(bdt) ? `৳${bdt}` : `৳${bdt.toFixed(2)}`;
}

export function isTrustedExtensionSender(
  sender: { id?: string; url?: string; tab?: { url?: string } },
  runtimeId: string,
  requireCineplexTab = false
): boolean {
  if (!sender.id || sender.id !== runtimeId) {
    return false;
  }
  if (requireCineplexTab) {
    const tabUrl = sender.tab?.url ?? sender.url ?? '';
    return tabUrl.startsWith('https://starcineplex.com/');
  }
  return true;
}

export function validateBookingPayload(payload: unknown): {
  valid: boolean;
  error?: string;
} {
  if (!payload || typeof payload !== 'object') {
    return { valid: false, error: 'Missing booking payload.' };
  }
  const p = payload as Record<string, unknown>;
  if (!isValidUuid(p.showId)) {
    return { valid: false, error: 'Invalid showId UUID.' };
  }
  const seats = sanitizeSeatIds(p.seatIds);
  if (seats.length === 0 || seats.length > MAX_SEATS_PER_BOOKING) {
    return { valid: false, error: 'Select between 1 and 10 valid seats.' };
  }
  if (!isValidBdPhone(p.phone)) {
    return { valid: false, error: 'Enter a valid Bangladeshi phone number (01[3-9]XXXXXXXX).' };
  }
  if (!isValidPaymentMethod(p.paymentMethod)) {
    return { valid: false, error: 'Invalid payment method.' };
  }
  if (typeof p.maxBudgetPaisa !== 'number' || p.maxBudgetPaisa <= 0) {
    return { valid: false, error: 'Max budget must be greater than 0.' };
  }
  return { valid: true };
}
