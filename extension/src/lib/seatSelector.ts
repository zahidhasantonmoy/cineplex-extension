import type { Seat, SeatSelectionResult, SeatZone, ShowPricing } from './types';

function getPriceMap(pricing: ShowPricing[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const p of pricing) {
    map.set(p.category.toLowerCase(), p.price);
  }
  return map;
}

export function calculateSeatsTotalPaisa(seats: Seat[], pricing: ShowPricing[]): number {
  const priceMap = getPriceMap(pricing);
  const fallbackPrice = pricing[0]?.price ?? 0;
  return seats.reduce((sum, seat) => {
    const p = priceMap.get(seat.category.toLowerCase()) ?? fallbackPrice;
    return sum + p;
  }, 0);
}

function getRowRank(rowIndex: number, totalRows: number, zone: SeatZone): number {
  if (totalRows <= 1 || zone === 'any') return 0;
  const normalized = rowIndex / (totalRows - 1); // 0 = front (Row A), 1 = back (last row)
  if (zone === 'front') return normalized; // lower is better
  if (zone === 'back') return 1 - normalized; // closer to 1 is better
  // 'middle' — ideal around 0.62 (slightly back of geometric center in cinema halls)
  return Math.abs(normalized - 0.62);
}

export interface SelectSeatsOptions {
  seats: Seat[];
  pricing: ShowPricing[];
  count: number;
  category: string; // 'any' or category slug
  zone: SeatZone;
  manualSeatIds?: string[];
  fallbackToAnyCategory?: boolean;
  allowNonContiguous?: boolean; // If true, auto-proceeds on split seats; if false, locks split seats & asks confirmation when allowSplitWithConfirm is true
  allowSplitWithConfirm?: boolean;
}

/**
 * Selects optimal seats for Star Cineplex halls:
 * 1. If manualSeatIds are provided, validates they are all Available and returns them.
 * 2. Otherwise searches for the highest-scoring contiguous block of `count` seats
 *    matching the chosen category, biased toward the center column and preferred row zone.
 * 3. If no single contiguous block exists, falls back to the best available seats in the same category.
 */
export function selectOptimalSeats(options: SelectSeatsOptions): SeatSelectionResult | null {
  const {
    seats,
    pricing,
    count,
    category,
    zone,
    manualSeatIds = [],
    fallbackToAnyCategory = true,
    allowNonContiguous = false,
    allowSplitWithConfirm = false,
  } = options;

  const available = seats.filter((s) => s.status === 'Available' && !s.onlineLocked);

  // 1. Manual seat override
  if (manualSeatIds.length > 0) {
    const requested = new Set(manualSeatIds.map((id) => id.toUpperCase()));
    const matched = available.filter((s) => requested.has(s.seatId.toUpperCase()));
    if (matched.length !== requested.size) {
      return null; // One or more manually selected seats are no longer available
    }
    return {
      seats: matched,
      seatIds: matched.map((s) => s.seatId),
      totalPaisa: calculateSeatsTotalPaisa(matched, pricing),
      strategy: 'manual',
      reason: `Manual selection (${matched.map((s) => s.seatId).join(', ')})`,
    };
  }

  if (count <= 0 || available.length < count) return null;

  // Determine overall hall grid bounds (for center-column & row-zone scoring)
  const allRows = Array.from(new Set(seats.map((s) => s.row))).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );
  const allCols = seats.map((s) => s.column);
  const minCol = Math.min(...allCols);
  const maxCol = Math.max(...allCols);
  const centerCol = (minCol + maxCol) / 2;

  const findBestInPool = (pool: Seat[]): { seats: Seat[]; contiguous: boolean } | null => {
    if (pool.length < count) return null;

    // Group by row + category so contiguous blocks stay in one price tier
    const byRowAndCat = new Map<string, Seat[]>();
    for (const seat of pool) {
      const key = `${seat.row}::${seat.category.toLowerCase()}`;
      const list = byRowAndCat.get(key) ?? [];
      list.push(seat);
      byRowAndCat.set(key, list);
    }

    let bestBlock: Seat[] | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const group of byRowAndCat.values()) {
      if (group.length < count) continue;
      group.sort((a, b) => a.column - b.column);

      for (let i = 0; i <= group.length - count; i++) {
        const slice = group.slice(i, i + count);
        let contiguous = true;
        for (let j = 1; j < slice.length; j++) {
          if (slice[j].column - slice[j - 1].column !== 1) {
            contiguous = false;
            break;
          }
        }
        if (!contiguous) continue;

        const blockCenterCol = (slice[0].column + slice[slice.length - 1].column) / 2;
        const colDist = Math.abs(blockCenterCol - centerCol) / Math.max(1, maxCol - minCol);
        const rowIndex = Math.max(0, allRows.indexOf(slice[0].row));
        const rowPenalty = getRowRank(rowIndex, allRows.length, zone);

        const score = rowPenalty * 1.4 + colDist;
        if (score < bestScore) {
          bestScore = score;
          bestBlock = slice;
        }
      }
    }

    if (bestBlock) {
      return { seats: bestBlock, contiguous: true };
    }

    // FR-04: Contiguous same-row seats required unless approved OR split-with-confirmation is enabled
    if (!allowNonContiguous && !allowSplitWithConfirm) {
      return null;
    }

    const ranked = [...pool].sort((a, b) => {
      const rowA = getRowRank(Math.max(0, allRows.indexOf(a.row)), allRows.length, zone);
      const rowB = getRowRank(Math.max(0, allRows.indexOf(b.row)), allRows.length, zone);
      const colA = Math.abs(a.column - centerCol) / Math.max(1, maxCol - minCol);
      const colB = Math.abs(b.column - centerCol) / Math.max(1, maxCol - minCol);
      return rowA * 1.4 + colA - (rowB * 1.4 + colB);
    });

    return { seats: ranked.slice(0, count), contiguous: false };
  };

  // 2. Try preferred category first
  const preferredPool =
    category === 'any'
      ? available
      : available.filter((s) => s.category.toLowerCase() === category.toLowerCase());

  const primaryPick = findBestInPool(preferredPool);
  if (primaryPick) {
    const picked = primaryPick.seats;
    const isSplitConfirm = !primaryPick.contiguous && !allowNonContiguous;
    return {
      seats: picked,
      seatIds: picked.map((s) => s.seatId),
      totalPaisa: calculateSeatsTotalPaisa(picked, pricing),
      strategy: primaryPick.contiguous
        ? 'contiguous-auto'
        : isSplitConfirm
          ? 'split-requires-confirmation'
          : 'best-available-fallback',
      requiresConfirmation: isSplitConfirm,
      reason: primaryPick.contiguous
        ? `Best contiguous ${zone} seats in Row ${picked[0].row} (${picked
            .map((s) => s.seatId)
            .join(', ')})`
        : isSplitConfirm
          ? `Split seats locked (${picked.map((s) => s.seatId).join(', ')}) — confirm to proceed to payment`
          : `No contiguous block of ${count} found; picked closest available (${picked
              .map((s) => s.seatId)
              .join(', ')})`,
    };
  }

  // 3. Fallback across all available categories if preferred category doesn't have enough seats
  if (category !== 'any' && fallbackToAnyCategory) {
    const fallbackPick = findBestInPool(available);
    if (fallbackPick) {
      const picked = fallbackPick.seats;
      const cats = Array.from(new Set(picked.map((s) => s.category))).join(', ');
      const isSplitConfirm = !fallbackPick.contiguous && !allowNonContiguous;
      return {
        seats: picked,
        seatIds: picked.map((s) => s.seatId),
        totalPaisa: calculateSeatsTotalPaisa(picked, pricing),
        strategy: isSplitConfirm ? 'split-requires-confirmation' : 'category-fallback',
        requiresConfirmation: isSplitConfirm,
        reason: isSplitConfirm
          ? `Split across ${cats} (${picked.map((s) => s.seatId).join(', ')}) — confirm to proceed to payment`
          : `${category} unavailable — auto-fallback to ${cats} (${picked
              .map((s) => s.seatId)
              .join(', ')})`,
      };
    }
  }

  return null;
}
