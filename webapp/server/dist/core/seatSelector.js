function getPriceMap(pricing) {
    const map = new Map();
    for (const p of pricing) {
        map.set(p.category.toLowerCase(), p.price);
    }
    return map;
}
export function calculateSeatsTotalPaisa(seats, pricing) {
    const priceMap = getPriceMap(pricing);
    const fallbackPrice = pricing[0]?.price ?? 0;
    return seats.reduce((sum, seat) => {
        const p = priceMap.get(seat.category.toLowerCase()) ?? fallbackPrice;
        return sum + p;
    }, 0);
}
function getRowRank(rowIndex, totalRows, zone) {
    if (totalRows <= 1 || zone === 'any')
        return 0;
    const normalized = rowIndex / (totalRows - 1);
    if (zone === 'front')
        return normalized;
    if (zone === 'back')
        return 1 - normalized;
    return Math.abs(normalized - 0.62);
}
function getRowOrderFrontToBack(seats) {
    const seen = new Set();
    const rows = [];
    for (const s of seats) {
        if (!seen.has(s.row)) {
            seen.add(s.row);
            rows.push(s.row);
        }
    }
    return rows;
}
function findClosestInRow(pool, row, anchorCol, needed, preferContiguous) {
    const rowSeats = pool.filter((s) => s.row === row).sort((a, b) => a.column - b.column);
    if (rowSeats.length < needed)
        return null;
    if (preferContiguous && needed > 1) {
        let bestSlice = null;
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
            if (!ok)
                continue;
            const mid = (slice[0].column + slice[slice.length - 1].column) / 2;
            const dist = Math.abs(mid - anchorCol);
            if (dist < bestDist) {
                bestDist = dist;
                bestSlice = slice;
            }
        }
        if (bestSlice)
            return bestSlice;
    }
    return [...rowSeats]
        .sort((a, b) => Math.abs(a.column - anchorCol) - Math.abs(b.column - anchorCol))
        .slice(0, needed);
}
export function selectOptimalSeats(options) {
    const { seats, pricing, count, category, zone, manualSeatIds = [], secondarySeatIds = [], fallbackToAnyCategory = true, allowNonContiguous = false, allowSplitWithConfirm = false, } = options;
    const available = seats.filter((s) => s.status === 'Available' && !s.onlineLocked);
    const targetCount = Math.max(count, manualSeatIds.length > count ? manualSeatIds.length : count);
    const rowOrder = getRowOrderFrontToBack(seats);
    if (manualSeatIds.length > 0) {
        const requested = new Set(manualSeatIds.map((id) => id.toUpperCase()));
        const validManual = available.filter((s) => requested.has(s.seatId.toUpperCase()));
        const missingIds = manualSeatIds.filter((id) => !validManual.some((s) => s.seatId.toUpperCase() === id.toUpperCase()));
        // 1. Exact 1st Choice match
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
        // 2. If 1st Choice is booked/partial and 2nd Choice is fully available, prefer exact 2nd Choice!
        if (validManual.length === 0 && secondarySeatIds.length > 0) {
            const secReq = new Set(secondarySeatIds.map((id) => id.toUpperCase()));
            const validSecondary = available.filter((s) => secReq.has(s.seatId.toUpperCase()));
            const secTarget = Math.max(count, secondarySeatIds.length > count ? secondarySeatIds.length : count);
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
        // Determine anchor row & column from 1st Choice seats (even if booked) for Next-Side & Next-Front fallback
        const anchorSeats = seats.filter((s) => requested.has(s.seatId.toUpperCase()));
        const anchor = validManual[0] ?? anchorSeats[0];
        const anchorRowIdx = anchor ? rowOrder.indexOf(anchor.row) : -1;
        const anchorCol = anchorSeats.length > 0
            ? anchorSeats.reduce((sum, s) => sum + s.column, 0) / anchorSeats.length
            : (anchor?.column ?? 0);
        // 3. Partial 1st Choice match: keep open 1st Choice seat(s) and fill from Next Side -> Next Front -> closest
        if (validManual.length > 0 && available.length >= targetCount) {
            const chosenIds = new Set(validManual.map((s) => s.seatId.toUpperCase()));
            const remainingPool = available.filter((s) => !chosenIds.has(s.seatId.toUpperCase()));
            const needed = targetCount - validManual.length;
            const rankedFill = [...remainingPool].sort((a, b) => {
                // Prefer same row (Next Side), then rows toward screen (Next Front), then other rows
                const rowRank = (r) => {
                    if (!anchor)
                        return 100;
                    if (r === anchor.row)
                        return 0; // Next Side
                    const idx = rowOrder.indexOf(r);
                    if (anchorRowIdx >= 0 && idx >= 0 && idx < anchorRowIdx) {
                        return 1 + (anchorRowIdx - idx); // Next Front (closest row toward screen first)
                    }
                    return 50 + Math.abs(idx - anchorRowIdx);
                };
                const rA = rowRank(a.row);
                const rB = rowRank(b.row);
                if (rA !== rB)
                    return rA - rB;
                return Math.abs(a.column - anchorCol) - Math.abs(b.column - anchorCol);
            });
            const fill = rankedFill.slice(0, needed);
            const combined = [...validManual, ...fill];
            const fillLabels = fill.map((s) => s.seatId).join(', ');
            const missingNote = missingIds.length > 0 ? ` (${missingIds.join(', ')} already booked)` : '';
            return {
                seats: combined,
                seatIds: combined.map((s) => s.seatId),
                totalPaisa: calculateSeatsTotalPaisa(combined, pricing),
                strategy: 'best-available-fallback',
                reason: `Kept ${validManual.map((s) => s.seatId).join(', ')} + auto-filled nearest ${fillLabels}${missingNote}`,
            };
        }
        // 4. All 1st Choice (and 2nd Choice if any) booked -> try Next Side Seats (same row as 1st Choice)
        if (anchor && targetCount > 0) {
            const sameRowPick = findClosestInRow(available, anchor.row, anchorCol, targetCount, !allowNonContiguous);
            if (sameRowPick) {
                return {
                    seats: sameRowPick,
                    seatIds: sameRowPick.map((s) => s.seatId),
                    totalPaisa: calculateSeatsTotalPaisa(sameRowPick, pricing),
                    strategy: 'best-available-fallback',
                    reason: `1st Choice booked → fallback Next Side in Row ${anchor.row} (${sameRowPick.map((s) => s.seatId).join(', ')})`,
                };
            }
            // 5. Same row full -> try Next Front Seats (walk rows toward screen: anchorRowIdx - 1 down to 0)
            if (anchorRowIdx > 0) {
                for (let rIdx = anchorRowIdx - 1; rIdx >= 0; rIdx--) {
                    const frontRow = rowOrder[rIdx];
                    const frontPick = findClosestInRow(available, frontRow, anchorCol, targetCount, !allowNonContiguous);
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
        // 6. Still nothing -> fall through to standard optimal auto-selection below!
    }
    if (count <= 0 || available.length < count)
        return null;
    const allRows = Array.from(new Set(seats.map((s) => s.row))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const allCols = seats.map((s) => s.column);
    const minCol = Math.min(...allCols);
    const maxCol = Math.max(...allCols);
    const centerCol = (minCol + maxCol) / 2;
    const findBestInPool = (pool) => {
        if (pool.length < count)
            return null;
        const byRowAndCat = new Map();
        for (const seat of pool) {
            const key = `${seat.row}::${seat.category.toLowerCase()}`;
            const list = byRowAndCat.get(key) ?? [];
            list.push(seat);
            byRowAndCat.set(key, list);
        }
        let bestBlock = null;
        let bestScore = Number.POSITIVE_INFINITY;
        for (const group of byRowAndCat.values()) {
            if (group.length < count)
                continue;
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
                if (!contiguous)
                    continue;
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
    const preferredPool = category === 'any'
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
                ? `Best contiguous ${zone} seats in Row ${picked[0].row} (${picked.map((s) => s.seatId).join(', ')})`
                : isSplitConfirm
                    ? `Split seats locked (${picked.map((s) => s.seatId).join(', ')}) — confirm to proceed to payment`
                    : `No contiguous block of ${count} found; picked closest available (${picked.map((s) => s.seatId).join(', ')})`,
        };
    }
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
                    : `${category} unavailable — auto-fallback to ${cats} (${picked.map((s) => s.seatId).join(', ')})`,
            };
        }
    }
    return null;
}
