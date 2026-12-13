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
  secondarySeatIds?: string[];
  fallbackToAnyCategory?: boolean;
  allowNonContiguous?: boolean; // If true, auto-proceeds on split seats; if false, locks split seats & asks confirmation when allowSplitWithConfirm is true
  allowSplitWithConfirm?: boolean;
}

function getRowOrderFrontToBack(seats: Seat[]): string[] {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const s of seats) {
    if (!seen.has(s.row)) {
      seen.add(s.row);
      rows.push(s.row);
    }
  }
  return rows;
}

function findClosestInRow(
  pool: Seat[],
  row: string,
  anchorCol: number,
  needed: number,
  preferContiguous: boolean
): Seat[] | null {
  const rowSeats = pool.filter((s) => s.row === row).sort((a, b) => a.column - b.column);
  if (rowSeats.length < needed) return null;

  if (preferContiguous && needed > 1) {
    let bestSlice: Seat[] | null = null;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let i = 0; i <= rowSeats.length - needed; i++) {
      const slice = rowSeats.slice(i, i + needed);
      let ok = true;
      for (let j = 1; j < slice.length; j++) {
        if (slice[j].column - slice[j - 1].column !== 1) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      const mid = (slice[0].column + slice[slice.length - 1].column) / 2;
      const dist = Math.abs(mid - anchorCol);
      if (dist < bestDist) {
        bestDist = dist;
        bestSlice = slice;
      }
    }
    if (bestSlice) return bestSlice;
  }

  return [...rowSeats]
    .sort((a, b) => Math.abs(a.column - anchorCol) - Math.abs(b.column - anchorCol))
    .slice(0, needed);
}

/**
 * Selects optimal seats for Star Cineplex halls:
 * 1. 1st Choice manual seats (if all open).
 * 2. 2nd Choice manual seats (if 1st Choice is booked).
 * 3. Partial 1st Choice fill (keep open 1st Choice seat(s) + Next Side -> Next Front).
 * 4. Next Side seats (same row) -> Next Front seats (toward screen).
 * 5. Contiguous block in preferred category & zone -> fallback category / split.
 */
export function selectOptimalSeats(options: SelectSeatsOptions): SeatSelectionResult | null {
  const {
    seats,
    pricing,
    count,
    category,
    zone,
    manualSeatIds = [],
    secondarySeatIds = [],
    fallbackToAnyCategory = true,
    allowNonContiguous = false,
    allowSplitWithConfirm = false,
  } = options;

  const available = seats.filter((s) => s.status === 'Available' && !s.onlineLocked);
  const targetCount = Math.max(count, manualSeatIds.length > count ? manualSeatIds.length : count);
  const rowOrder = getRowOrderFrontToBack(seats);

  if (manualSeatIds.length > 0) {
    const requested = new Set(manualSeatIds.map((id) => id.toUpperCase()));
    const validManual = available.filter((s) => requested.has(s.seatId.toUpperCase()));
    const missingIds = manualSeatIds.filter(
      (id) => !validManual.some((s) => s.seatId.toUpperCase() === id.toUpperCase())
    );

    if (validManual.length >= targetCount && targetCount > 0) {
      const picked = validManual.slice(0, targetCount);
      return {
        seats: picked,
        seatIds: picked.map((s) => s.seatId),
        totalPaisa: calculateSeatsTotalPaisa(picked, pricing),
        strategy: 'manual',
        reason: `1st Choice locked (${picked.map((s) => s.seatId).join(', ')})`,
      };
    }

    if (validManual.length === 0 && secondarySeatIds.length > 0) {
      const secReq = new Set(secondarySeatIds.map((id) => id.toUpperCase()));
      const validSecondary = available.filter((s) => secReq.has(s.seatId.toUpperCase()));
      const secTarget = Math.max(
        count,
        secondarySeatIds.length > count ? secondarySeatIds.length : count
      );
      if (validSecondary.length >= secTarget && secTarget > 0) {
        const picked = validSecondary.slice(0, secTarget);
        return {
          seats: picked,
          seatIds: picked.map((s) => s.seatId),
          totalPaisa: calculateSeatsTotalPaisa(picked, pricing),
          strategy: 'best-available-fallback',
          reason: `1st Choice booked (${missingIds.join(', ')}) → locked 2nd Choice (${picked.map((s) => s.seatId).join(', ')})`,
        };
      }
    }

    const anchorSeats = seats.filter((s) => requested.has(s.seatId.toUpperCase()));
    const anchor = validManual[0] ?? anchorSeats[0];
    const anchorRowIdx = anchor ? rowOrder.indexOf(anchor.row) : -1;
    const anchorCol =
      anchorSeats.length > 0
        ? anchorSeats.reduce((sum, s) => sum + s.column, 0) / anchorSeats.length
        : (anchor?.column ?? 0);

    if (validManual.length > 0 && available.length >= targetCount) {
      const chosenIds = new Set(validManual.map((s) => s.seatId.toUpperCase()));
      const remainingPool = available.filter((s) => !chosenIds.has(s.seatId.toUpperCase()));
      const needed = targetCount - validManual.length;

      const rankedFill = [...remainingPool].sort((a, b) => {
        const rowRank = (r: string) => {
          if (!anchor) return 100;
          if (r === anchor.row) return 0;
          const idx = rowOrder.indexOf(r);
          if (anchorRowIdx >= 0 && idx >= 0 && idx < anchorRowIdx) {
            return 1 + (anchorRowIdx - idx);
          }
          return 50 + Math.abs(idx - anchorRowIdx);
        };
        const rA = rowRank(a.row);
        const rB = rowRank(b.row);
        if (rA !== rB) return rA - rB;
        return Math.abs(a.column - anchorCol) - Math.abs(b.column - anchorCol);
      });

      const fill = rankedFill.slice(0, needed);
      const combined = [...validManual, ...fill];
      const fillLabels = fill.map((s) => s.seatId).join(', ');
      const missingNote =
        missingIds.length > 0 ? ` (${missingIds.join(', ')} already booked)` : '';
      return {
        seats: combined,
        seatIds: combined.map((s) => s.seatId),
        totalPaisa: calculateSeatsTotalPaisa(combined, pricing),
        strategy: 'best-available-fallback',
        reason: `Kept ${validManual.map((s) => s.seatId).join(', ')} + auto-filled nearest ${fillLabels}${missingNote}`,
      };
    }

    if (anchor && targetCount > 0) {
      const sameRowPick = findClosestInRow(
        available,
        anchor.row,
        anchorCol,
        targetCount,
        !allowNonContiguous
      );
      if (sameRowPick) {
        return {
          seats: sameRowPick,
          seatIds: sameRowPick.map((s) => s.seatId),
          totalPaisa: calculateSeatsTotalPaisa(sameRowPick, pricing),
          strategy: 'best-available-fallback',
          reason: `1st Choice booked → fallback Next Side in Row ${anchor.row} (${sameRowPick.map((s) => s.seatId).join(', ')})`,
        };
      }

      if (anchorRowIdx > 0) {
        for (let rIdx = anchorRowIdx - 1; rIdx >= 0; rIdx--) {
          const frontRow = rowOrder[rIdx];
          const frontPick = findClosestInRow(
            available,
            frontRow,
            anchorCol,
            targetCount,
            !allowNonContiguous
          );
          if (frontPick) {
            return {
              seats: frontPick,
              seatIds: frontPick.map((s) => s.seatId),
              totalPaisa: calculateSeatsTotalPaisa(frontPick, pricing),
              strategy: 'best-available-fallback',
              reason: `1st Choice & Row ${anchor.row} full → fallback Next Front Row ${frontRow} (${frontPick.map((s) => s.seatId).join(', ')})`,
            };
          }
        }
      }
    }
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
