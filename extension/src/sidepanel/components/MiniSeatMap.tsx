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

  const { rows, minCol, maxCol, counts } = useMemo(() => {
    if (seats.length === 0) {
      return {
        rows: [] as Array<[string, Map<number, Seat>]>,
        minCol: 1,
        maxCol: 1,
        counts: { open: 0, booked: 0, locked: 0 },
      };
    }
    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    let open = 0;
    let booked = 0;
    let locked = 0;
    const byRow = new Map<string, Map<number, Seat>>();

    for (const s of seats) {
      if (s.column < min) min = s.column;
      if (s.column > max) max = s.column;

      if (s.status === 'Available' && !s.onlineLocked) {
        open += 1;
      } else if (s.status === 'Locked' || s.onlineLocked) {
        locked += 1;
      } else {
        booked += 1;
      }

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
    return { rows: sortedRows, minCol: min, maxCol: max, counts: { open, booked, locked } };
  }, [seats]);

  const manualSet = useMemo(
    () => new Set(manualSeatIds.map((s) => s.toUpperCase())),
    [manualSeatIds]
  );
  const autoSet = useMemo(
    () => new Set(autoPreviewSeatIds.map((s) => s.toUpperCase())),
    [autoPreviewSeatIds]
  );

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
    <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/85 p-3">
      {/* Live seat counts summary */}
      <div className="flex items-center justify-between text-[10px] font-medium">
        <span className="text-zinc-300">Open: {counts.open}</span>
        <span className="text-rose-400">Booked: {counts.booked}</span>
        <span className="text-violet-400">Locked: {counts.locked}</span>
      </div>

      {/* Screen indicator */}
      <div className="flex flex-col items-center gap-1">
        <div className="h-1.5 w-3/4 rounded-full bg-gradient-to-r from-transparent via-amber-400/75 to-transparent shadow-[0_0_12px_rgba(251,191,36,0.45)]" />
        <span className="text-[10px] font-medium tracking-[0.25em] text-zinc-500 uppercase">
          Screen
        </span>
      </div>

      {/* Scrollable seat grid */}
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
                  const isLocked = !isAvailable && (seat.status === 'Locked' || Boolean(seat.onlineLocked));
                  const isBooked = !isAvailable && !isLocked;

                  const isManual = manualSet.has(seat.seatId.toUpperCase());
                  const isAutoPreview =
                    !isManual && manualSet.size === 0 && autoSet.has(seat.seatId.toUpperCase());
                  const matchesCat =
                    selectedCategory === 'any' ||
                    seat.category.toLowerCase() === selectedCategory.toLowerCase();
                  const price = priceByCategory.get(seat.category.toLowerCase()) ?? 0;

                  let seatClass = '';
                  let glyph = '';

                  if (isManual) {
                    seatClass =
                      'bg-amber-400 text-zinc-950 ring-1 ring-amber-200 shadow-[0_0_8px_rgba(251,191,36,0.6)] cursor-pointer';
                  } else if (isAutoPreview) {
                    seatClass =
                      'bg-emerald-500 text-zinc-950 ring-1 ring-emerald-300 cursor-pointer';
                  } else if (isAvailable) {
                    seatClass = matchesCat
                      ? 'bg-zinc-600/90 border border-zinc-500/50 hover:bg-amber-400 hover:text-zinc-950 cursor-pointer'
                      : 'bg-zinc-800/90 border border-zinc-700/60 opacity-50 hover:opacity-100 cursor-pointer';
                  } else if (isLocked) {
                    seatClass =
                      'bg-violet-600/85 text-violet-100 ring-1 ring-violet-400/40 cursor-not-allowed';
                    glyph = '•';
                  } else {
                    seatClass =
                      'bg-rose-600/85 text-rose-100 ring-1 ring-rose-400/40 cursor-not-allowed';
                    glyph = '×';
                  }

                  const disabled =
                    !isAvailable || (!isManual && manualSeatIds.length >= MAX_SEATS_PER_BOOKING);
                  const stateLabel = isBooked ? 'Booked' : isLocked ? 'Locked' : seat.status;

                  return (
                    <button
                      key={seat.seatId}
                      type="button"
                      disabled={disabled}
                      onClick={() => onToggleSeat(seat.seatId)}
                      data-seat-state={stateLabel.toLowerCase()}
                      title={`${seat.seatId} · ${seat.category} · ${formatBdt(price)} · ${stateLabel}`}
                      aria-label={`Seat ${seat.seatId}, ${seat.category}, ${stateLabel}`}
                      aria-pressed={isManual}
                      className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] text-[9px] leading-none font-bold transition-colors ${seatClass}`}
                    >
                      {glyph}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Legend & Manual Override footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-2 text-[10px] text-zinc-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] border border-zinc-500/60 bg-zinc-600" /> Open
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-emerald-500" /> Auto
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-[2px] bg-amber-400" /> Manual
          </span>
          <span className="inline-flex items-center gap-1 text-rose-300">
            <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-[2px] bg-rose-600 text-[8px] font-bold text-white">
              ×
            </span>
            Booked
          </span>
          <span className="inline-flex items-center gap-1 text-violet-300">
            <span className="inline-flex h-2.5 w-2.5 items-center justify-center rounded-[2px] bg-violet-600 text-[8px] font-bold text-white">
              •
            </span>
            Locked
          </span>
        </div>
        {manualSeatIds.length > 0 && (
          <button
            type="button"
            onClick={onClearManual}
            className="font-medium text-amber-400 underline underline-offset-2 hover:text-amber-300"
          >
            Clear manual ({manualSeatIds.length})
          </button>
        )}
      </div>
    </div>
  );
}
