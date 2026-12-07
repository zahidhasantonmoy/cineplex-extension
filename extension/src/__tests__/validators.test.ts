import { describe, expect, it } from 'vitest';
import {
  formatBdt,
  isTrustedExtensionSender,
  isValidBdPhone,
  isValidSeatCount,
  isValidUuid,
  isWithinBudget,
  sanitizeSeatIds,
  validateBookingPayload,
} from '../lib/validators';

describe('security & input validators', () => {
  it('validates UUIDs strictly', () => {
    expect(isValidUuid('af517b58-6747-4f00-be15-b3986a1d3383')).toBe(true);
    expect(isValidUuid('not-a-uuid')).toBe(false);
    expect(isValidUuid('')).toBe(false);
  });

  it('validates Bangladeshi mobile numbers', () => {
    expect(isValidBdPhone('01712345678')).toBe(true);
    expect(isValidBdPhone('01999887766')).toBe(true);
    expect(isValidBdPhone('01212345678')).toBe(false);
    expect(isValidBdPhone('+8801712345678')).toBe(false);
    expect(isValidBdPhone('0171234567')).toBe(false);
  });

  it('enforces max 10 seats and sanitizes seat IDs', () => {
    expect(isValidSeatCount(1)).toBe(true);
    expect(isValidSeatCount(10)).toBe(true);
    expect(isValidSeatCount(0)).toBe(false);
    expect(isValidSeatCount(11)).toBe(false);
    expect(sanitizeSeatIds(['a01', 'A01', 'bad<script>', 'b02'])).toEqual(['A01', 'B02']);
  });

  it('enforces budget cap strictly', () => {
    expect(isWithinBudget(80000, 100000)).toBe(true);
    expect(isWithinBudget(100000, 100000)).toBe(true);
    expect(isWithinBudget(100001, 100000)).toBe(false);
    expect(isWithinBudget(0, 100000)).toBe(false);
  });

  it('verifies trusted extension sender and tab origin', () => {
    expect(isTrustedExtensionSender({ id: 'ext-123' }, 'ext-123')).toBe(true);
    expect(isTrustedExtensionSender({ id: 'evil-ext' }, 'ext-123')).toBe(false);
    expect(
      isTrustedExtensionSender(
        { id: 'ext-123', tab: { url: 'https://starcineplex.com/checkout' } },
        'ext-123',
        true
      )
    ).toBe(true);
    expect(
      isTrustedExtensionSender(
        { id: 'ext-123', tab: { url: 'https://evil.example.com/' } },
        'ext-123',
        true
      )
    ).toBe(false);
  });

  it('validates full booking payload without max budget and formats BDT', () => {
    expect(
      validateBookingPayload({
        showId: 'af517b58-6747-4f00-be15-b3986a1d3383',
        seatIds: ['A01', 'A02'],
        phone: '01712345678',
        paymentMethod: 'sslcommerz-banglaqr',
      })
    ).toEqual({ valid: true });

    expect(
      validateBookingPayload({
        showId: 'af517b58-6747-4f00-be15-b3986a1d3383',
        seatIds: ['A01', 'A02'],
        phone: '',
        paymentMethod: 'sslcommerz-banglaqr',
      })
    ).toEqual({ valid: true });

    expect(
      validateBookingPayload({
        showId: 'af517b58-6747-4f00-be15-b3986a1d3383',
        seatIds: ['A01', 'A02'],
        phone: '012',
        paymentMethod: 'sslcommerz-banglaqr',
      }).valid
    ).toBe(false);

    expect(formatBdt(40000)).toBe('৳400');
    expect(formatBdt(45050)).toBe('৳450.50');
  });
});
