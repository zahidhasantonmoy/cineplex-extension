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
export function selectOptimalSeats(options) {
    const { seats, pricing, count, category, zone, manualSeatIds = [], fallbackToAnyCategory = true, allowNonContiguous = false, allowSplitWithConfirm = false, } = options;
    const available = seats.filter((s) => s.status === 'Available' && !s.onlineLocked);
    if (manualSeatIds.length > 0) {
        const requested = new Set(manualSeatIds.map((id) => id.toUpperCase()));
        const matched = available.filter((s) => requested.has(s.seatId.toUpperCase()));
        if (matched.length !== requested.size) {
            return null;
        }
        return {
            seats: matched,
            seatIds: matched.map((s) => s.seatId),
            totalPaisa: calculateSeatsTotalPaisa(matched, pricing),
            strategy: 'manual',
            reason: `Manual selection (${matched.map((s) => s.seatId).join(', ')})`,
        };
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
