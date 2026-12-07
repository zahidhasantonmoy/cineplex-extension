import { useMemo } from 'react';
import { MAX_SEATS_PER_BOOKING, type Seat, type ShowPricing } from '../../lib/types';
import { formatBdt } from '../../lib/validators';

interface MiniSeatMapProps {
  seats: Seat[];
  pricing: ShowPricing[];
  selectedCategory: string;
  manualSeatIds: string[];
  autoPreviewSeatIds: string[];
  onToggleSeat: (seatId: string) => void;
  onClearManual: () => void;
}

export function MiniSeatMap({
  seats,
  pricing,
  selectedCategory,
  manualSeatIds,
  autoPreviewSeatIds,
  onToggleSeat,
  onClearManual,
}: MiniSeatMapProps) {
  const priceByCategory = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of pricing) {
      map.set(p.category.toLowerCase(), p.price);
    }
    return map;
  }, [pricing]);

  const { rows, minCol, maxCol } = useMemo(() => {
    if (seats.length === 0) return { rows: [] as Array<[string, Map<number, Seat>]>, minCol: 1, maxCol: 1 };
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    const byRow = new Map<string, Map<number, Seat>>();

    for (const s of seats) {
      if (s.column < min) min = s.column;
      if (s.column > max) max = s.column;
      let colMap = byRow.get(s.row);
      if (!colMap) {
        colMap = new Map<number, Seat>();
        byRow.set(s.row, colMap);
      }
      colMap.set(s.column, s);
    }

    const sortedRows = Array.from(byRow.entries()).sort(([a], [b]) =>
      a.localeCompare(b, undefined, { numeric: true })
    );
    return { rows: sortedRows, minCol: min, maxCol: max };
  }, [seats]);

  const manualSet = useMemo(() => new Set(manualSeatIds.map((s) => s.toUpperCase())), [manualSeatIds]);
  const autoSet = useMemo(() => new Set(autoPreviewSeatIds.map((s) => s.toUpperCase())), [autoPreviewSeatIds]);

  if (seats.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-4 text-center text-xs text-zinc-400">
        Select a bookable showtime to load the live seat map.
      </div>
    );
  }

  const colCount = maxCol - minCol + 1;
  const cols = Array.from({ length: colCount }, (_, i) => minCol + i);

  return (
    <div className="space-y-3 rounded-xl border border-zinc-800 bg-zinc-950/80 p-3">
      {/* Screen indicator */}
      <div className="flex flex-col items-center gap-1">
        <div className="h-1.5 w-3/4 rounded-full bg-gradient-to-r from-transparent via-amber-400/70 to-transparent shadow-[0_0_12px_rgba(251,191,36,0.45)]" />
        <span className="text-[10px] font-medium tracking-[0.25em] text-zinc-500 uppercase">
          Screen
        </span>
      </div>

      {/* Scrollable grid */}
      <div className="overflow-x-auto pb-1">
        <div className="inline-flex min-w-full flex-col gap-1">
          {rows.map(([rowLabel, colMap]) => (
            <div key={rowLabel} className="flex items-center gap-1">
              <span className="w-4 shrink-0 text-center font-mono text-[10px] font-semibold text-zinc-500">
                {rowLabel}
              </span>
              <div className="flex flex-1 items-center justify-center gap-0.5">
                {cols.map((col) => {
                  const seat = colMap.get(col);
                  if (!seat) {
                    return <span key={col} className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />;
                  }

                  const isAvailable = seat.status === 'Available' && !seat.onlineLocked;
                  const isManual = manualSet.has(seat.seatId.toUpperCase());
                  const isAutoPreview = !isManual && manualSet.size === 0 && autoSet.has(seat.seatId.toUpperCase());
                  const matchesCat =
                    selectedCategory === 'any' ||
                    seat.category.toLowerCase() === selectedCategory.toLowerCase();
                  const price = priceByCategory.get(seat.category.toLowerCase()) ?? 0;

                  let seatClass = 'bg-zinc-800/70 text-zinc-600 cursor-not-allowed';
                  if (isManual) {
                    seatClass =
                      'bg-amber-400 text-zinc-950 ring-1 ring-amber-200 shadow-[0_0_8px_rgba(251,191,36,0.6)] cursor-pointer';
                  } else if (isAutoPreview) {
                    seatClass =
                      'bg-emerald-500/90 text-zinc-950 ring-1 ring-emerald-300 cursor-pointer';
                  } else if (isAvailable) {
                    seatClass = matchesCat
                      ? 'bg-zinc-700 hover:bg-amber-400/80 hover:text-zinc-950 cursor-pointer'
                      : 'bg-zinc-800/90 opacity-45 hover:opacity-100 cursor-pointer';
                  }

                  const disabled =
                    !isAvailable || (!isManual && manualSeatIds.length >= MAX_SEATS_PER_BOOKING);

                  return (
                    <button
                      key={seat.seatId}
                      type="button"
                      disabled={disabled}
                      onClick={() => onToggleSeat(seat.seatId)}
                      title={`${seat.seatId} · ${seat.category} · ${formatBdt(price)} · ${seat.status}`}
                      aria-label={`Seat ${seat.seatId}, ${seat.category}, ${seat.status}`}
                      aria-pressed={isManual}
                      className={`h-3.5 w-3.5 shrink-0 rounded-[3px] text-[8px] font-bold transition-colors ${seatClass}`}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Legend & Manual Override footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2 text-[10px] text-zinc-400">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-zinc-700" /> Open
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-emerald-500" /> Auto-Pick
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-amber-400" /> Manual
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-zinc-800/70" /> Sold
          </span>
        </div>
        {manualSeatIds.length > 0 && (
          <button
            type="button"
            onClick={onClearManual}
            className="font-medium text-amber-400 hover:text-amber-300 underline underline-offset-2"
          >
            Clear manual ({manualSeatIds.length})
          </button>
        )}
      </div>
    </div>
  );
}
