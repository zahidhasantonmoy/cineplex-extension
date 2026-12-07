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
}

/**
 * Selects optimal seats for Star Cineplex halls:
 * 1. If manualSeatIds are provided, validates they are all Available and returns them.
 * 2. Otherwise searches for the highest-scoring contiguous block of `count` seats
 *    matching the chosen category, biased toward the center column and preferred row zone.
 * 3. If no single contiguous block exists, falls back to the best available seats in the same category.
 */
export function selectOptimalSeats(options: SelectSeatsOptions): SeatSelectionResult | null {
  const { seats, pricing, count, category, zone, manualSeatIds = [] } = options;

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

  if (count <= 0) return null;

  const filtered =
    category === 'any'
      ? available
      : available.filter((s) => s.category.toLowerCase() === category.toLowerCase());

  if (filtered.length < count) {
    return null;
  }

  // Determine overall hall grid bounds (for center-column & row-zone scoring)
  const allRows = Array.from(new Set(seats.map((s) => s.row))).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true })
  );
  const allCols = seats.map((s) => s.column);
  const minCol = Math.min(...allCols);
  const maxCol = Math.max(...allCols);
  const centerCol = (minCol + maxCol) / 2;

  // Group filtered available seats by row + category so a contiguous block stays in one price tier
  const byRowAndCat = new Map<string, Seat[]>();
  for (const seat of filtered) {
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
      // Verify strict contiguity (no aisle gaps or booked seats between adjacent columns)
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

      // Weight row zone slightly higher than horizontal centering
      const score = rowPenalty * 1.4 + colDist;
      if (score < bestScore) {
        bestScore = score;
        bestBlock = slice;
      }
    }
  }

  if (bestBlock) {
    return {
      seats: bestBlock,
      seatIds: bestBlock.map((s) => s.seatId),
      totalPaisa: calculateSeatsTotalPaisa(bestBlock, pricing),
      strategy: 'contiguous-auto',
      reason: `Best contiguous ${zone} seats in Row ${bestBlock[0].row} (${bestBlock
        .map((s) => s.seatId)
        .join(', ')})`,
    };
  }

  // Fallback: pick top `count` individual seats by row zone + center distance
  const ranked = [...filtered].sort((a, b) => {
    const rowA = getRowRank(Math.max(0, allRows.indexOf(a.row)), allRows.length, zone);
    const rowB = getRowRank(Math.max(0, allRows.indexOf(b.row)), allRows.length, zone);
    const colA = Math.abs(a.column - centerCol) / Math.max(1, maxCol - minCol);
    const colB = Math.abs(b.column - centerCol) / Math.max(1, maxCol - minCol);
    return rowA * 1.4 + colA - (rowB * 1.4 + colB);
  });

  const picked = ranked.slice(0, count);
  return {
    seats: picked,
    seatIds: picked.map((s) => s.seatId),
    totalPaisa: calculateSeatsTotalPaisa(picked, pricing),
    strategy: 'best-available-fallback',
    reason: `No contiguous block of ${count} found; picked closest available (${picked
      .map((s) => s.seatId)
      .join(', ')})`,
  };
}
