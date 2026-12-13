import { useMemo } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  Seat,
  SeatMapAisleLayout,
  SeatMapOrientation,
  SeatSectionBand,
  ShowPricing,
} from '@/shared/types';
import { formatBdt } from '@/shared/utils/formatters';

interface MiniSeatMapProps {
  seats: Seat[];
  loading?: boolean;
  selectedSeatIds: string[];
  secondarySeatIds?: string[];
  activeChoiceTab?: 'primary' | 'secondary';
  onChangeChoiceTab?: (tab: 'primary' | 'secondary') => void;
  seatCount?: number;
  onToggleSeat: (seatId: string) => void;
  onRefresh?: () => void;
  autoRefresh?: boolean;
  onToggleAutoRefresh?: (enabled: boolean) => void;
  hasBackupAccount?: boolean;
  useBackupDualFire?: boolean;
  onToggleBackupDualFire?: (checked: boolean) => void;
  backupFireDelayMs?: number;
  onChangeBackupFireDelayMs?: (ms: number) => void;
  onOpenSettings?: () => void;
  orientation?: SeatMapOrientation;
  aisleLayout?: SeatMapAisleLayout;
  sectionBands?: SeatSectionBand[];
  pricing?: ShowPricing[];
  hallTier?: string;
  activeCategory?: string;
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
  loading = false,
  selectedSeatIds,
  secondarySeatIds = [],
  activeChoiceTab = 'primary',
  onChangeChoiceTab,
  seatCount = 2,
  onToggleSeat,
  onRefresh,
  autoRefresh = false,
  onToggleAutoRefresh,
  hasBackupAccount = false,
  useBackupDualFire = false,
  onToggleBackupDualFire,
  backupFireDelayMs = 150,
  onChangeBackupFireDelayMs,
  onOpenSettings,
  orientation,
  aisleLayout,
  sectionBands,
  pricing,
  hallTier,
  activeCategory = 'any',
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

    // 1. Preserve exact screen-to-back row order as returned by /availability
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

    // 2. Build visual column order honoring orientation.reverseColumnOrder + explicit aisleAfterColumns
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
      trackMap.set(c, colsWithAisles.length); // 1-based CSS Grid track index

      // Explicit aisleAfterColumns (flipped when reverseColumnOrder is true)
      const nextCol = fullCols[i + 1];
      if (nextCol !== undefined) {
        const aisleKey = reverseCols ? nextCol : c;
        if (explicitColAisles.has(aisleKey)) {
          colsWithAisles.push({ kind: 'aisle', key: `aisle-${c}-${nextCol}` });
        }
      }
    }

    // 3. Map row -> section band name & category price (handling split bands like Row E Semi Recliner!)
    const rowToBand = new Map<string, string>();
    for (const band of sectionBands ?? []) {
      for (const r of band.rows ?? []) {
        rowToBand.set(r, band.name);
      }
    }

    const priceByCat = new Map<string, number>();
    for (const p of pricing ?? []) {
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

  if (loading) {
    return (
      <div className="flex h-40 items-center justify-center rounded-xl border border-zinc-800 bg-zinc-950/70 text-xs text-zinc-400">
        Loading live Star Cineplex seat map...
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

  const gridTemplateColumns = gridColumns
    .map((track) => (track.kind === 'aisle' ? '10px' : 'minmax(0, 1fr)'))
    .join(' ');

  const reverseCols = Boolean(orientation?.reverseColumnOrder);
  const availCount = seats.filter((s) => s.status === 'Available' && !s.onlineLocked).length;
  const distinctCategories = Array.from(new Set(seats.map((s) => s.category).filter(Boolean)));

  return (
    <div className="space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/85 p-3">
      {isBlueprintMode && (
        <div
          data-testid="hall-blueprint-banner"
          className="rounded-lg border border-sky-500/40 bg-sky-950/35 px-3 py-2 text-[11px] text-sky-200"
        >
          <span className="font-bold text-sky-100">
            Hall Blueprint Preview{blueprintHallLabel ? ` · ${blueprintHallLabel}` : ''}
          </span>{' '}
          — No live showtime on this date yet. All physical seats are shown open so you can pre-pick
          1st &amp; 2nd Choice seats before tickets drop.
        </div>
      )}

      {/* 1st Choice / 2nd Choice Tabs + Refresh Button */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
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
                className={`rounded-md px-2.5 py-1 text-[10px] font-bold transition ${
                  activeChoiceTab === 'primary'
                    ? 'bg-amber-400 text-zinc-950 shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                1st Choice ({selectedSeatIds.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeChoiceTab === 'secondary'}
                data-testid="seat-tab-secondary"
                onClick={() => onChangeChoiceTab('secondary')}
                className={`rounded-md px-2.5 py-1 text-[10px] font-bold transition ${
                  activeChoiceTab === 'secondary'
                    ? 'bg-violet-500 text-white shadow-sm'
                    : 'text-zinc-400 hover:text-zinc-100'
                }`}
              >
                2nd Choice ({secondarySeatIds.length})
              </button>
            </div>
          )}

          <span className="font-mono text-[10px] font-semibold text-emerald-300">
            {isBlueprintMode ? `Blueprint · ${seats.length} seats` : `${availCount}/${seats.length} open`}
          </span>
        </div>

        <div className="flex items-center gap-1.5">
          {!isBlueprintMode && onToggleAutoRefresh && (
            <button
              type="button"
              data-testid="seatmap-auto-refresh-toggle"
              onClick={() => onToggleAutoRefresh(!autoRefresh)}
              className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[10px] font-semibold transition ${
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
              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-200 transition hover:border-amber-400 hover:text-amber-300 disabled:opacity-50"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              Refresh Map
            </button>
          )}
        </div>
      </div>

      {/* Active Selection Summary Strip */}
      {(selectedSeatIds.length > 0 || secondarySeatIds.length > 0) && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          {selectedSeatIds.length > 0 && (
            <span className="rounded-full border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 font-mono text-[9px] font-semibold text-amber-200">
              1st: {selectedSeatIds.join(', ')}
              {selectedSeatIds.length < seatCount
                ? ` (+${seatCount - selectedSeatIds.length} auto-fill)`
                : ''}
            </span>
          )}
          {secondarySeatIds.length > 0 && (
            <span className="rounded-full border border-violet-400/40 bg-violet-500/20 px-2 py-0.5 font-mono text-[9px] font-semibold text-violet-200">
              2nd: {secondarySeatIds.join(', ')}
            </span>
          )}
        </div>
      )}

      {/* Dual-Account Simultaneous Firing Controls */}
      {onToggleBackupDualFire && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-zinc-800/90 bg-zinc-900/75 px-2.5 py-2 text-[11px]">
          <label className="flex cursor-pointer items-center gap-2 text-zinc-200">
            <input
              type="checkbox"
              data-testid="backup-dual-fire-checkbox"
              checked={useBackupDualFire}
              onChange={(e) => onToggleBackupDualFire(e.target.checked)}
              className="accent-violet-400"
            />
            <span className="font-medium">
              Fire 2nd Choice simultaneously with Backup Account
            </span>
          </label>

          {useBackupDualFire && onChangeBackupFireDelayMs && (
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="backup-delay-ms-input"
                className="font-mono text-[10px] text-violet-300"
              >
                Delay gap (ms):
              </label>
              <input
                id="backup-delay-ms-input"
                data-testid="backup-delay-ms-input"
                type="number"
                min={0}
                max={5000}
                step={50}
                value={backupFireDelayMs}
                onChange={(e) =>
                  onChangeBackupFireDelayMs(
                    Math.max(0, Math.min(5000, Number(e.target.value) || 0))
                  )
                }
                className="w-20 rounded-md border border-violet-500/45 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-violet-200 outline-none focus:border-violet-400"
              />
            </div>
          )}

          {!hasBackupAccount && (
            <button
              type="button"
              onClick={onOpenSettings}
              className="text-[10px] font-semibold text-amber-400 underline underline-offset-2 hover:text-amber-300"
            >
              Connect Backup Account in Settings
            </button>
          )}
        </div>
      )}

      {/* Screen Indicator */}
      <div className="mx-auto w-3/4 rounded-full border-t-2 border-amber-400/70 bg-gradient-to-b from-amber-400/15 to-transparent py-1 text-center font-mono text-[9px] font-bold tracking-[0.22em] text-amber-300 uppercase">
        {getScreenLabel(hallTier)}
      </div>

      {/* Full Non-Scrollable 1:1 Seat Grid (all rows & columns visible at once) */}
      <div className="w-full overflow-x-auto pb-1">
        <div className="w-full space-y-1">
          {orderedRows.map(({ row, bandName, category, price, showBandHeader, seats: rowSeats }) => {
            const matchesFilter =
              activeCategory === 'any' ||
              category.toLowerCase() === activeCategory.toLowerCase();

            return (
              <div key={row} className="space-y-1">
                {showBandHeader && (
                  <div className="mt-2 first:mt-0 flex items-center gap-2 border-l-2 border-amber-400 pl-2">
                    <span className="text-[11px] font-bold text-zinc-200">{bandName}</span>
                    {price !== undefined && (
                      <span className="font-mono text-[10px] font-semibold text-amber-300">
                        {formatBdt(price)}
                      </span>
                    )}
                  </div>
                )}

                <div className="flex items-center gap-1.5">
                  <span className="w-4 shrink-0 text-right font-mono text-[9px] font-bold text-zinc-400">
                    {row}
                  </span>

                  <div
                    role="row"
                    className="min-w-0 flex-1"
                    style={{
                      display: 'grid',
                      gridTemplateColumns,
                      gap: '2px',
                    }}
                  >
                    {rowSeats.map((seat) => {
                      const isCounterOnly = seat.status === 'Available' && seat.onlineLocked;
                      const isAvail = seat.status === 'Available' && !seat.onlineLocked;
                      const isPrimarySelected = selectedSeatIds.includes(seat.seatId);
                      const isSecondarySelected = secondarySeatIds.includes(seat.seatId);
                      const isSelected = isPrimarySelected || isSecondarySelected;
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
                          style={{
                            gridColumn: `${trackStart} / span ${width}`,
                          }}
                          title={`${seatLabel} · ${formatCategoryLabel(seat.category)} · ${
                            isPrimarySelected
                              ? '1st Choice'
                              : isSecondarySelected
                                ? '2nd Choice'
                                : isCounterOnly
                                  ? 'Counter Only'
                                  : seat.status
                          }`}
                          className={`h-5 min-w-0 truncate rounded px-0.5 font-mono text-[7.5px] font-bold transition sm:h-6 sm:text-[8px] ${
                            !matchesFilter && !isSelected ? 'opacity-35' : ''
                          } ${
                            isPrimarySelected
                              ? 'bg-amber-400 text-zinc-950 ring-2 ring-amber-300/70'
                              : isSecondarySelected
                                ? 'bg-violet-500 text-white ring-2 ring-violet-300/70'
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

                {aisleAfterRowsSet.has(row) && <div className="h-2" aria-hidden="true" />}
              </div>
            );
          })}
        </div>
      </div>

      {/* Legend (States + Hall Seat Categories) */}
      <div className="flex flex-wrap items-center justify-center gap-3 border-t border-zinc-800/80 pt-2 text-[10px] text-zinc-400">
        {distinctCategories.map((cat) => (
          <span key={cat} className="inline-flex items-center gap-1">
            <span className={`h-2.5 w-2.5 rounded border ${getCategorySwatchClass(cat)}`} />
            {formatCategoryLabel(cat)}
          </span>
        ))}
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded bg-amber-400" />
          1st Choice
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded bg-violet-500" />
          2nd Choice
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded bg-zinc-800" />
          Sold / Locked
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-2.5 w-2.5 rounded border border-dashed border-zinc-500 bg-zinc-900" />
          Counter Only
        </span>
      </div>
    </div>
  );
}
