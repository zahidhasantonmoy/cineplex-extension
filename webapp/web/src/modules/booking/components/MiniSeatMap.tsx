import { useMemo } from 'react';
import type { Seat } from '@/shared/types';

interface MiniSeatMapProps {
  seats: Seat[];
  loading?: boolean;
  selectedSeatIds: string[];
  onToggleSeat: (seatId: string) => void;
}

export function MiniSeatMap({
  seats,
  loading = false,
  selectedSeatIds,
  onToggleSeat,
}: MiniSeatMapProps) {
  const rows = useMemo(() => {
    const grouped = new Map<string, Seat[]>();
    for (const seat of seats) {
      const list = grouped.get(seat.row) ?? [];
      list.push(seat);
      grouped.set(seat.row, list);
    }
    return Array.from(grouped.entries())
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true }))
      .map(([row, list]) => ({
        row,
        seats: [...list].sort((a, b) => a.column - b.column),
      }));
  }, [seats]);

  if (loading) {
    return (
      <div className="flex h-36 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-950/70 text-xs text-zinc-400">
        Loading live seat map...
      </div>
    );
  }

  if (seats.length === 0) {
    return (
      <div className="flex h-32 items-center justify-center rounded-xl border border-dashed border-zinc-800 bg-zinc-950/50 text-xs text-zinc-500">
        Select a bookable showtime to preview the live seat map.
      </div>
    );
  }

  return (
    <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/80 p-3">
      <div className="mx-auto w-2/3 rounded-full bg-gradient-to-r from-transparent via-amber-400/50 to-transparent py-0.5 text-center font-mono text-[9px] tracking-[0.25em] text-amber-300 uppercase">
        Screen This Way
      </div>

      <div className="max-h-56 space-y-1 overflow-auto py-1">
        {rows.map(({ row, seats: rowSeats }) => (
          <div key={row} className="flex items-center justify-center gap-1">
            <span className="w-5 text-right font-mono text-[10px] font-bold text-zinc-500">
              {row}
            </span>
            <div className="flex flex-wrap justify-center gap-1">
              {rowSeats.map((seat) => {
                const isAvail = seat.status === 'Available' && !seat.onlineLocked;
                const isSelected = selectedSeatIds.includes(seat.seatId);
                return (
                  <button
                    key={seat.seatId}
                    type="button"
                    disabled={!isAvail}
                    onClick={() => onToggleSeat(seat.seatId)}
                    title={`${seat.seatId} (${seat.category}) - ${seat.status}`}
                    className={`h-5 min-w-5 rounded px-1 font-mono text-[9px] font-bold transition ${
                      isSelected
                        ? 'bg-amber-400 text-zinc-950 ring-2 ring-amber-300/60'
                        : isAvail
                          ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/30'
                          : 'cursor-not-allowed bg-zinc-800/70 text-zinc-600'
                    }`}
                  >
                    {seat.column}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      <div className="flex items-center justify-center gap-4 text-[10px] text-zinc-400">
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded bg-emerald-500/40" /> Available
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded bg-amber-400" /> Selected
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded bg-zinc-800" /> Sold / Locked
        </span>
      </div>
    </div>
  );
}
