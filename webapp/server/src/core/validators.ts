import { MAX_SEATS_PER_BOOKING, type PaymentMethod } from './types.js';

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

export function isValidPaymentMethod(value: unknown): value is PaymentMethod {
  return value === 'sslcommerz-banglaqr' || value === 'sslcommerz';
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
