import { useMemo } from 'react';
import type {
  Seat,
  SeatMapAisleLayout,
  SeatMapOrientation,
  SeatSectionBand,
  ShowPricing,
} from '../../lib/types';
import { formatBdt } from '../../lib/validators';

interface MiniSeatMapProps {
  seats: Seat[];
  pricing: ShowPricing[];
  selectedCategory: string;
  manualSeatIds: string[];
  secondarySeatIds?: string[];
  activeChoiceTab?: 'primary' | 'secondary';
  onChangeChoiceTab?: (tab: 'primary' | 'secondary') => void;
  seatCount?: number;
  autoPreviewSeatIds: string[];
  onToggleSeat: (seatId: string) => void;
  onClearManual: () => void;
  onRefresh?: () => void;
  autoRefresh?: boolean;
  onToggleAutoRefresh?: (enabled: boolean) => void;
  loading?: boolean;
  orientation?: SeatMapOrientation;
  aisleLayout?: SeatMapAisleLayout;
  sectionBands?: SeatSectionBand[];
  hallTier?: string;
  isBlueprintMode?: boolean;
  blueprintHallLabel?: string;
}

function formatCategoryLabel(cat: string): string {
  return cat
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

function getCategorySeatClasses(cat: string): string {
  const c = cat.trim().toLowerCase();
  if (c.includes('recliner')) {
    return 'border border-cyan-400/60 bg-cyan-500/15 text-cyan-200 hover:border-amber-400 hover:bg-cyan-500/30';
  }
  if (c.includes('vip') || c.includes('royal') || c.includes('luxe') || c.includes('couple')) {
    return 'border border-violet-400/60 bg-violet-500/15 text-violet-200 hover:border-amber-400 hover:bg-violet-500/30';
  }
  return 'border border-emerald-500/45 bg-emerald-500/15 text-emerald-200 hover:border-amber-400 hover:bg-emerald-500/30';
}

function getCategorySwatchClass(cat: string): string {
  const c = cat.trim().toLowerCase();
  if (c.includes('recliner')) return 'border-cyan-400/60 bg-cyan-500/25';
  if (c.includes('vip') || c.includes('royal') || c.includes('luxe') || c.includes('couple')) {
    return 'border-violet-400/60 bg-violet-500/25';
  }
  return 'border-emerald-500/50 bg-emerald-500/25';
}

function getScreenLabel(hallTier?: string): string {
  const t = (hallTier ?? '').trim().toLowerCase();
  if (t.includes('atmos')) return 'DOLBY ATMOS · SCREEN THIS WAY';
  if (t.includes('vip')) return 'VIP HALL · SCREEN THIS WAY';
  if (t.includes('royal')) return 'ROYAL HALL · SCREEN THIS WAY';
  if (t.includes('premium')) return 'PREMIUM HALL · SCREEN THIS WAY';
  return 'SCREEN THIS WAY';
}

export function MiniSeatMap({
  seats,
  pricing,
  selectedCategory,
  manualSeatIds,
  secondarySeatIds = [],
  activeChoiceTab = 'primary',
  onChangeChoiceTab,
  seatCount = 2,
  autoPreviewSeatIds,
  onToggleSeat,
  onClearManual,
  onRefresh,
  autoRefresh = false,
  onToggleAutoRefresh,
  loading = false,
  orientation,
  aisleLayout,
  sectionBands,
  hallTier,
  isBlueprintMode = false,
  blueprintHallLabel,
}: MiniSeatMapProps) {
  const { orderedRows, gridColumns, colToTrack, aisleAfterRowsSet } = useMemo(() => {
    if (seats.length === 0) {
      return {
        orderedRows: [] as Array<{
          row: string;
          bandName: string;
          category: string;
          price?: number;
          showBandHeader: boolean;
          seats: Seat[];
        }>,
        gridColumns: [] as Array<{ kind: 'col'; col: number } | { kind: 'aisle'; key: string }>,
        colToTrack: new Map<number, number>(),
        aisleAfterRowsSet: new Set<string>(),
      };
    }

    const rowOrder: string[] = [];
    const grouped = new Map<string, Seat[]>();
    let minCol = Number.POSITIVE_INFINITY;
    let maxCol = 0;

    for (const seat of seats) {
      if (!grouped.has(seat.row)) {
        rowOrder.push(seat.row);
        grouped.set(seat.row, []);
      }
      grouped.get(seat.row)!.push(seat);
      const w = Math.max(1, seat.width ?? 1);
      if (seat.column < minCol) minCol = seat.column;
      if (seat.column + w - 1 > maxCol) maxCol = seat.column + w - 1;
    }

    const reverseCols = Boolean(orientation?.reverseColumnOrder);
    const fullCols: number[] = [];
    if (reverseCols) {
      for (let c = maxCol; c >= minCol; c--) fullCols.push(c);
    } else {
      for (let c = minCol; c <= maxCol; c++) fullCols.push(c);
    }

    const explicitColAisles = new Set<number>(aisleLayout?.aisleAfterColumns ?? []);
    const colsWithAisles: Array<{ kind: 'col'; col: number } | { kind: 'aisle'; key: string }> = [];
    const trackMap = new Map<number, number>();

    for (let i = 0; i < fullCols.length; i++) {
      const c = fullCols[i];
      colsWithAisles.push({ kind: 'col', col: c });
      trackMap.set(c, colsWithAisles.length);

      const nextCol = fullCols[i + 1];
      if (nextCol !== undefined) {
        const aisleKey = reverseCols ? nextCol : c;
        if (explicitColAisles.has(aisleKey)) {
          colsWithAisles.push({ kind: 'aisle', key: `aisle-${c}-${nextCol}` });
        }
      }
    }

    const rowToBand = new Map<string, string>();
    for (const band of sectionBands ?? []) {
      for (const r of band.rows ?? []) {
        rowToBand.set(r, band.name);
      }
    }

    const priceByCat = new Map<string, number>();
    for (const p of pricing) {
      priceByCat.set(p.category.toLowerCase(), p.price);
    }

    let prevBandKey = '';
    const builtRows = rowOrder.map((row) => {
      const rowSeats = grouped.get(row) ?? [];
      const primaryCat = rowSeats[0]?.category ?? 'standard';
      const bandName = rowToBand.get(row) ?? formatCategoryLabel(primaryCat);
      const bandKey = `${bandName}::${primaryCat.toLowerCase()}`;
      const showBandHeader = bandKey !== prevBandKey;
      prevBandKey = bandKey;

      return {
        row,
        bandName,
        category: primaryCat,
        price: priceByCat.get(primaryCat.toLowerCase()),
        showBandHeader,
        seats: rowSeats,
      };
    });

    return {
      orderedRows: builtRows,
      gridColumns: colsWithAisles,
      colToTrack: trackMap,
      aisleAfterRowsSet: new Set<string>(aisleLayout?.aisleAfterRows ?? []),
    };
  }, [seats, orientation, aisleLayout, sectionBands, pricing]);

  const manualSet = useMemo(
    () => new Set(manualSeatIds.map((s) => s.toUpperCase())),
    [manualSeatIds]
  );
  const secondarySet = useMemo(
    () => new Set(secondarySeatIds.map((s) => s.toUpperCase())),
    [secondarySeatIds]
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

  const gridTemplateColumns = gridColumns
    .map((track) => (track.kind === 'aisle' ? '6px' : 'minmax(0, 1fr)'))
    .join(' ');
  const reverseCols = Boolean(orientation?.reverseColumnOrder);
  const availCount = seats.filter((s) => s.status === 'Available' && !s.onlineLocked).length;
  const distinctCategories = Array.from(new Set(seats.map((s) => s.category).filter(Boolean)));

  return (
    <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/85 p-2.5">
      {isBlueprintMode && (
        <div
          data-testid="hall-blueprint-banner"
          className="rounded-lg border border-sky-500/40 bg-sky-950/35 px-2.5 py-1.5 text-[10px] text-sky-200"
        >
          <span className="font-bold text-sky-100">
            Hall Blueprint Preview{blueprintHallLabel ? ` · ${blueprintHallLabel}` : ''}
          </span>{' '}
          — No live showtime on this date yet. All seats are open to pre-pick 1st &amp; 2nd Choice.
        </div>
      )}

      {/* 1st Choice / 2nd Choice Tabs + Auto 5s + Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex flex-wrap items-center gap-1">
          {onChangeChoiceTab && (
            <div
              role="tablist"
              aria-label="Seat choice priority tabs"
              className="inline-flex rounded-lg border border-zinc-800 bg-zinc-900 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeChoiceTab === 'primary'}
                data-testid="seat-tab-primary"
                onClick={() => onChangeChoiceTab('primary')}
                className={`rounded-md px-2 py-0.5 text-[10px] font-bold transition ${
                  activeChoiceTab === 'primary'
                    ? 'bg-amber-400 text-zinc-950 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                1st ({manualSeatIds.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeChoiceTab === 'secondary'}
                data-testid="seat-tab-secondary"
                onClick={() => onChangeChoiceTab('secondary')}
                className={`rounded-md px-2 py-0.5 text-[10px] font-bold transition ${
                  activeChoiceTab === 'secondary'
                    ? 'bg-violet-500 text-white shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                2nd ({secondarySeatIds.length})
              </button>
            </div>
          )}
          <span className="font-mono text-[9.5px] font-semibold text-emerald-300">
            {isBlueprintMode ? `Blueprint · ${seats.length}` : `${availCount}/${seats.length} open`}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {!isBlueprintMode && onToggleAutoRefresh && (
            <button
              type="button"
              data-testid="seatmap-auto-refresh-toggle"
              onClick={() => onToggleAutoRefresh(!autoRefresh)}
              className={`rounded-md border px-1.5 py-0.5 font-mono text-[9.5px] font-semibold transition ${
                autoRefresh
                  ? 'border-emerald-500/50 bg-emerald-500/20 text-emerald-200'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
              }`}
            >
              {autoRefresh ? 'Auto 5s ON' : 'Auto 5s'}
            </button>
          )}
          {onRefresh && (
            <button
              type="button"
              disabled={loading}
              onClick={onRefresh}
              className="rounded-md border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[9.5px] font-semibold text-zinc-200 hover:border-amber-400 hover:text-amber-300 disabled:opacity-50"
            >
              {loading ? '...' : 'Refresh'}
            </button>
          )}
        </div>
      </div>

      {/* Screen Indicator */}
      <div className="mx-auto w-4/5 rounded-full border-t-2 border-amber-400/70 bg-gradient-to-b from-amber-400/15 to-transparent py-0.5 text-center font-mono text-[8.5px] font-bold tracking-[0.2em] text-amber-300 uppercase">
        {getScreenLabel(hallTier)}
      </div>

      {/* Full Non-Scrollable 1:1 Seat Grid */}
      <div className="w-full space-y-1">
        {orderedRows.map(({ row, bandName, category, price, showBandHeader, seats: rowSeats }) => {
          const matchesFilter =
            selectedCategory === 'any' ||
            category.toLowerCase() === selectedCategory.toLowerCase();

          return (
            <div key={row} className="space-y-0.5">
              {showBandHeader && (
                <div className="mt-1.5 first:mt-0 flex items-center gap-1.5 border-l-2 border-amber-400 pl-1.5">
                  <span className="text-[10px] font-bold text-zinc-200">{bandName}</span>
                  {price !== undefined && (
                    <span className="font-mono text-[9.5px] font-semibold text-amber-300">
                      {formatBdt(price)}
                    </span>
                  )}
                </div>
              )}

              <div className="flex items-center gap-1">
                <span className="w-3.5 shrink-0 text-right font-mono text-[8.5px] font-bold text-zinc-400">
                  {row}
                </span>
                <div
                  role="row"
                  className="min-w-0 flex-1"
                  style={{
                    display: 'grid',
                    gridTemplateColumns,
                    gap: '1.5px',
                  }}
                >
                  {rowSeats.map((seat) => {
                    const idUpper = seat.seatId.toUpperCase();
                    const isCounterOnly = seat.status === 'Available' && Boolean(seat.onlineLocked);
                    const isAvail = seat.status === 'Available' && !seat.onlineLocked;
                    const isPrimary = manualSet.has(idUpper);
                    const isSecondary = secondarySet.has(idUpper);
                    const isAutoPreview = !isPrimary && !isSecondary && autoSet.has(idUpper);
                    const width = Math.max(1, seat.width ?? 1);
                    const startCol = reverseCols ? seat.column + width - 1 : seat.column;
                    const trackStart = colToTrack.get(startCol) ?? 1;
                    const seatLabel = seat.label || seat.seatId;

                    return (
                      <button
                        key={seat.seatId}
                        type="button"
                        disabled={!isAvail}
                        onClick={() => onToggleSeat(seat.seatId)}
                        style={{ gridColumn: `${trackStart} / span ${width}` }}
                        aria-label={`Seat ${seatLabel}, ${isAvail ? 'Available' : seat.status}`}
                        title={`${seatLabel} · ${formatCategoryLabel(seat.category)} · ${
                          isPrimary
                            ? '1st Choice'
                            : isSecondary
                              ? '2nd Choice'
                              : isCounterOnly
                                ? 'Counter Only'
                                : seat.status
                        }`}
                        className={`h-4.5 min-w-0 truncate rounded-[3px] px-0.5 font-mono text-[7px] font-bold transition ${
                          !matchesFilter && !isPrimary && !isSecondary ? 'opacity-35' : ''
                        } ${
                          isPrimary
                            ? 'bg-amber-400 text-zinc-950 ring-1 ring-amber-200'
                            : isSecondary
                              ? 'bg-violet-500 text-white ring-1 ring-violet-300'
                              : isAutoPreview
                                ? 'border border-amber-400/70 bg-amber-400/20 text-amber-200'
                                : isAvail
                                  ? getCategorySeatClasses(seat.category)
                                  : isCounterOnly
                                    ? 'cursor-not-allowed border border-dashed border-zinc-600 bg-zinc-900/80 text-zinc-500'
                                    : 'cursor-not-allowed bg-zinc-800/80 text-zinc-600'
                        }`}
                      >
                        {seatLabel}
                      </button>
                    );
                  })}
                </div>
              </div>
              {aisleAfterRowsSet.has(row) && <div className="h-1.5" aria-hidden="true" />}
            </div>
          );
        })}
      </div>

      {/* Legend + Clear */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 pt-1.5 text-[9.5px] text-zinc-400">
        <div className="flex flex-wrap items-center gap-2">
          {distinctCategories.map((cat) => (
            <span key={cat} className="inline-flex items-center gap-1">
              <span className={`h-2 w-2 rounded border ${getCategorySwatchClass(cat)}`} />
              {formatCategoryLabel(cat)}
            </span>
          ))}
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded bg-amber-400" />
            1st ({manualSeatIds.length}/{seatCount})
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="h-2 w-2 rounded bg-violet-500" />
            2nd ({secondarySeatIds.length})
          </span>
        </div>
        {(manualSeatIds.length > 0 || secondarySeatIds.length > 0) && (
          <button
            type="button"
            onClick={onClearManual}
            className="text-[10px] font-semibold text-amber-400 hover:underline"
          >
            Clear Picks
          </button>
        )}
      </div>
    </div>
  );
}
