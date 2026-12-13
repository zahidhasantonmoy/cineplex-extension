import { describe, expect, it } from 'vitest';
import { selectOptimalSeats } from '../lib/seatSelector';
import type { Seat, ShowPricing } from '../lib/types';

const PRICING: ShowPricing[] = [
  { category: 'premium', price: 40000 },
  { category: 'semi-recliner', price: 50000 },
];

function makeHallSeats(): Seat[] {
  const rows = ['A', 'B', 'C', 'D', 'E', 'F'];
  const seats: Seat[] = [];
  for (const row of rows) {
    const category = row === 'E' || row === 'F' ? 'semi-recliner' : 'premium';
    // Sparse aisle at column 6
    for (const col of [1, 2, 3, 4, 5, 7, 8, 9, 10]) {
      seats.push({
        seatId: `${row}${String(col).padStart(2, '0')}`,
        row,
        column: col,
        label: `${row}${String(col).padStart(2, '0')}`,
        category,
        status: 'Available',
        onlineLocked: false,
      });
    }
  }
  return seats;
}

describe('selectOptimalSeats', () => {
  it('picks best contiguous center seats in preferred middle zone', () => {
    const seats = makeHallSeats();
    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'premium',
      zone: 'middle',
    });

    expect(res).not.toBeNull();
    expect(res?.strategy).toBe('contiguous-auto');
    expect(res?.seatIds).toEqual(['D04', 'D05']);
    expect(res?.totalPaisa).toBe(80000);
  });

  it('never bridges across an aisle gap (col 5 -> col 7)', () => {
    const seats = makeHallSeats().map((s) => {
      // Leave only col 5 and col 7 open in row D
      if (s.row === 'D' && s.column !== 5 && s.column !== 7) {
        return { ...s, status: 'Booked' };
      }
      return s;
    });

    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'premium',
      zone: 'middle',
    });

    expect(res).not.toBeNull();
    // Should not pick D05+D07 as contiguous; should move to row C contiguous seats
    expect(res?.seatIds).not.toEqual(['D05', 'D07']);
    expect(res?.strategy).toBe('contiguous-auto');
  });

  it('respects category filter (semi-recliner)', () => {
    const seats = makeHallSeats();
    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 3,
      category: 'semi-recliner',
      zone: 'back',
    });

    expect(res).not.toBeNull();
    expect(res?.seats.every((s) => s.category === 'semi-recliner')).toBe(true);
    expect(res?.totalPaisa).toBe(150000);
  });

  it('honors manual seat override when all requested seats are available', () => {
    const seats = makeHallSeats();
    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['A01', 'F10'],
    });

    expect(res).not.toBeNull();
    expect(res?.strategy).toBe('manual');
    expect(res?.seatIds).toEqual(['A01', 'F10']);
    expect(res?.totalPaisa).toBe(90000);
  });

  it('falls back to Next Side / 2nd Choice when manually requested seat is already booked', () => {
    const seats = makeHallSeats().map((s) =>
      s.seatId === 'A01' ? { ...s, status: 'Booked' } : s
    );
    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 1,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['A01'],
    });

    expect(res).not.toBeNull();
    expect(res?.seatIds).toEqual(['A02']);
  });

  it('falls back from booked 1st Choice to exact 2nd Choice when available', () => {
    const seats = makeHallSeats().map((s) =>
      s.seatId === 'A01' || s.seatId === 'A02' ? { ...s, status: 'Booked' } : s
    );
    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'any',
      zone: 'middle',
      manualSeatIds: ['A01', 'A02'],
      secondarySeatIds: ['B04', 'B05'],
    });

    expect(res).not.toBeNull();
    expect(res?.seatIds).toEqual(['B04', 'B05']);
  });

  it('blocks non-contiguous seats by default (FR-04) and allows them only when approved', () => {
    const seats: Seat[] = [
      { seatId: 'A01', row: 'A', column: 1, label: 'A01', category: 'premium', status: 'Available' },
      { seatId: 'A02', row: 'A', column: 2, label: 'A02', category: 'premium', status: 'Booked' },
      { seatId: 'A03', row: 'A', column: 3, label: 'A03', category: 'premium', status: 'Available' },
    ];

    const blocked = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'premium',
      zone: 'middle',
    });
    expect(blocked).toBeNull();

    const approved = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'premium',
      zone: 'middle',
      allowNonContiguous: true,
    });
    expect(approved).not.toBeNull();
    expect(approved?.strategy).toBe('best-available-fallback');
    expect(approved?.seatIds).toHaveLength(2);
  });

  it('locks 3+3 separated corner seats and flags requiresConfirmation when allowSplitWithConfirm is true', () => {
    const seats: Seat[] = [
      { seatId: 'A01', row: 'A', column: 1, label: 'A01', category: 'premium', status: 'Available' },
      { seatId: 'A02', row: 'A', column: 2, label: 'A02', category: 'premium', status: 'Available' },
      { seatId: 'A03', row: 'A', column: 3, label: 'A03', category: 'premium', status: 'Available' },
      { seatId: 'F08', row: 'F', column: 8, label: 'F08', category: 'premium', status: 'Available' },
      { seatId: 'F09', row: 'F', column: 9, label: 'F09', category: 'premium', status: 'Available' },
      { seatId: 'F10', row: 'F', column: 10, label: 'F10', category: 'premium', status: 'Available' },
    ];

    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 6,
      category: 'premium',
      zone: 'middle',
      allowSplitWithConfirm: true,
    });

    expect(res).not.toBeNull();
    expect(res?.strategy).toBe('split-requires-confirmation');
    expect(res?.requiresConfirmation).toBe(true);
    expect(res?.seatIds).toHaveLength(6);
  });

  it('falls back to any available category when preferred category is sold out', () => {
    const seats = makeHallSeats().map((s) =>
      s.category === 'semi-recliner' ? { ...s, status: 'Booked' } : s
    );
    const res = selectOptimalSeats({
      seats,
      pricing: PRICING,
      count: 2,
      category: 'semi-recliner',
      zone: 'middle',
      fallbackToAnyCategory: true,
    });

    expect(res).not.toBeNull();
    expect(res?.strategy).toBe('category-fallback');
    expect(res?.seats.every((s) => s.category === 'premium')).toBe(true);
    expect(res?.seatIds).toHaveLength(2);
  });
});
