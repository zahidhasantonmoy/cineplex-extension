import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Edit3,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { Hall, OrderDashboardStats, OrderStatus, StandingOrder } from '../../lib/types';
import { formatBdt } from '../../lib/validators';

interface StandingOrdersCardProps {
  orders: StandingOrder[];
  stats: OrderDashboardStats;
  globalPaused: boolean;
  hallsForBranch: Hall[];
  editingOrder: StandingOrder | null;
  onToggleGlobalPause: () => void;
  onRunOrdersNow: () => void;
  onCreateOrUpdateFromCurrent: (opts: {
    editingOrderId?: string;
    dryRun: boolean;
    allowNonContiguous: boolean;
    maxTotalBdt: number;
    hallFilter: string;
    expiresHours: number;
  }) => void;
  onCancelEdit: () => void;
  onUpdateOrderStatus: (orderId: string, status: OrderStatus) => void;
  onResolveAmbiguous: (order: StandingOrder, movieId: string, title: string) => void;
  onEditLoadOrder: (order: StandingOrder) => void;
  onDeleteOrder: (orderId: string) => void;
}

const STATUS_BADGE: Record<OrderStatus, string> = {
  active: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  paused: 'bg-zinc-800 text-zinc-400 border-zinc-700',
  held: 'bg-amber-400/15 text-amber-300 border-amber-400/40',
  confirmed_paid: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
  cancelled: 'bg-rose-950/60 text-rose-400 border-rose-500/30',
  expired: 'bg-zinc-900 text-zinc-500 border-zinc-800',
  needs_review: 'bg-rose-500/20 text-rose-300 border-rose-400/50',
};

export function StandingOrdersCard({
  orders,
  stats,
  globalPaused,
  hallsForBranch,
  editingOrder,
  onToggleGlobalPause,
  onRunOrdersNow,
  onCreateOrUpdateFromCurrent,
  onCancelEdit,
  onUpdateOrderStatus,
  onResolveAmbiguous,
  onEditLoadOrder,
  onDeleteOrder,
}: StandingOrdersCardProps) {
  const [dryRun, setDryRun] = useState(false);
  const [allowNonContiguous, setAllowNonContiguous] = useState(false);
  const [maxTotalBdt, setMaxTotalBdt] = useState<number>(0);
  const [hallFilter, setHallFilter] = useState('');
  const [expiresHours, setExpiresHours] = useState<number>(48);

  useEffect(() => {
    if (!editingOrder) return;
    setDryRun(editingOrder.dryRun);
    setAllowNonContiguous(editingOrder.allowNonContiguous);
    setMaxTotalBdt(
      editingOrder.maxTotalPaisa > 0 ? Math.round(editingOrder.maxTotalPaisa / 100) : 0
    );
    setHallFilter(editingOrder.hallFilter ?? '');
  }, [editingOrder]);

  return (
    <section
      data-testid="standing-orders-dashboard"
      className="space-y-3 rounded-2xl border border-zinc-800/90 bg-zinc-900/60 p-3.5"
    >
      {/* Status Dashboard Header + Check Now + Global Pause */}
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-zinc-300 uppercase">
          <ClipboardList className="h-3.5 w-3.5 text-amber-400" /> Standing Orders &amp; Dashboard
        </h2>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={onRunOrdersNow}
            title="Check all active standing orders now"
            className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-1 text-[10px] font-semibold text-zinc-200 hover:border-amber-400 hover:text-amber-300"
          >
            <RefreshCw className="h-3 w-3" /> Check
          </button>
          <button
            type="button"
            onClick={onToggleGlobalPause}
            aria-pressed={globalPaused}
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-bold transition ${
              globalPaused
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                : 'border-rose-500/40 bg-rose-600/20 text-rose-200 hover:bg-rose-600/30'
            }`}
          >
            {globalPaused ? (
              <>
                <Play className="h-3 w-3" /> Resume All
              </>
            ) : (
              <>
                <Pause className="h-3 w-3" /> Global Pause
              </>
            )}
          </button>
        </div>
      </div>

      {/* Dashboard Metrics Strip */}
      <div className="grid grid-cols-4 gap-1.5 text-center font-mono text-[10px]">
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 py-1.5">
          <p className="font-bold text-emerald-300">{stats.active}</p>
          <p className="text-zinc-500">Active</p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 py-1.5">
          <p className="font-bold text-amber-300">{stats.held}</p>
          <p className="text-zinc-500">Held</p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 py-1.5">
          <p className="font-bold text-sky-300">{stats.confirmedPaid}</p>
          <p className="text-zinc-500">Paid</p>
        </div>
        <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 py-1.5">
          <p className="font-bold text-zinc-300">{stats.paused}</p>
          <p className="text-zinc-500">Paused</p>
        </div>
      </div>

      {globalPaused && (
        <div className="flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200">
          <ShieldAlert className="h-4 w-4 shrink-0 text-amber-400" />
          <span>Global Pause is ON — all standing orders &amp; snipers are paused.</span>
        </div>
      )}

      {/* Order Creation Controls (FR-01, FR-03, FR-04, FR-10) */}
      <div className="space-y-2 rounded-xl border border-zinc-800/80 bg-zinc-950/60 p-2.5">
        <div className="grid grid-cols-3 gap-1.5 text-[10px]">
          <div className="space-y-0.5">
            <label htmlFor="order-max-price" className="text-zinc-400">
              Max Total ৳ (0=any)
            </label>
            <input
              id="order-max-price"
              type="number"
              min={0}
              step={100}
              value={maxTotalBdt}
              onChange={(e) => setMaxTotalBdt(Math.max(0, Number.parseInt(e.target.value || '0', 10)))}
              className="w-full rounded-lg border border-zinc-700/80 bg-zinc-900 px-2 py-1 font-mono text-[11px] text-zinc-100 outline-none focus:border-amber-400"
            />
          </div>
          <div className="space-y-0.5">
            <label htmlFor="order-hall-filter" className="text-zinc-400">
              Hall Filter
            </label>
            <select
              id="order-hall-filter"
              value={hallFilter}
              onChange={(e) => setHallFilter(e.target.value)}
              className="w-full rounded-lg border border-zinc-700/80 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-100 outline-none focus:border-amber-400"
            >
              <option value="">Any Hall</option>
              {hallsForBranch.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name?.en ?? h.id.slice(0, 8)}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-0.5">
            <label htmlFor="order-expire-hours" className="text-zinc-400">
              Expire After
            </label>
            <select
              id="order-expire-hours"
              value={expiresHours}
              onChange={(e) => setExpiresHours(Number.parseInt(e.target.value, 10))}
              className="w-full rounded-lg border border-zinc-700/80 bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-100 outline-none focus:border-amber-400"
            >
              <option value={6}>6 hours</option>
              <option value={24}>24 hours</option>
              <option value={48}>48 hours</option>
              <option value={168}>7 days</option>
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-zinc-300">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              id="order-dry-run"
              type="checkbox"
              checked={dryRun}
              onChange={(e) => setDryRun(e.target.checked)}
              className="h-3.5 w-3.5 accent-amber-400"
            />
            Dry-Run Mode (test match, no lock)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              id="order-allow-split"
              type="checkbox"
              checked={allowNonContiguous}
              onChange={(e) => setAllowNonContiguous(e.target.checked)}
              className="h-3.5 w-3.5 accent-amber-400"
            />
            Allow Split Seats
          </label>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() =>
              onCreateOrUpdateFromCurrent({
                editingOrderId: editingOrder?.id,
                dryRun,
                allowNonContiguous,
                maxTotalBdt,
                hallFilter,
                expiresHours,
              })
            }
            className="flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-zinc-800 px-3 py-2 text-xs font-semibold text-amber-300 transition hover:bg-zinc-700"
          >
            <Plus className="h-3.5 w-3.5" />{' '}
            {editingOrder ? `Update "${editingOrder.label}"` : 'Save Current Config as Standing Order'}
          </button>
          {editingOrder && (
            <button
              type="button"
              onClick={onCancelEdit}
              className="rounded-xl border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-semibold text-zinc-300 hover:text-white"
            >
              Cancel
            </button>
          )}
        </div>
      </div>

      {/* Persisted Standing Orders List */}
      {orders.length > 0 && (
        <div className="space-y-2">
          {orders.map((order) => (
            <div
              key={order.id}
              className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5 text-xs"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate font-semibold text-white">{order.label}</span>
                    {order.dryRun && (
                      <span className="rounded bg-sky-500/20 px-1.5 py-0.5 font-mono text-[9px] font-bold text-sky-300">
                        DRY-RUN
                      </span>
                    )}
                    <span
                      className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${STATUS_BADGE[order.status]}`}
                    >
                      {order.status.replace('_', ' ')}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[10px] text-zinc-400">
                    {order.seatCount} seat(s) · {order.preferredFormat.toUpperCase()} ·{' '}
                    {order.allowNonContiguous ? 'Split OK' : 'Contiguous Only'}
                    {order.maxTotalPaisa > 0 ? ` · Max ${formatBdt(order.maxTotalPaisa)}` : ''}
                  </p>
                  {order.statusReason && (
                    <p className="mt-0.5 text-[10px] text-amber-300/90">{order.statusReason}</p>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {order.status === 'active' && (
                    <button
                      type="button"
                      onClick={() => onUpdateOrderStatus(order.id, 'paused')}
                      title="Pause order"
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-amber-300"
                    >
                      <Pause className="h-3.5 w-3.5" />
                    </button>
                  )}
                  {(order.status === 'paused' || order.status === 'expired') && (
                    <button
                      type="button"
                      onClick={() => onUpdateOrderStatus(order.id, 'active')}
                      title="Resume order"
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-emerald-300"
                    >
                      <Play className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onEditLoadOrder(order)}
                    title="Load into editor"
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
                  >
                    <Edit3 className="h-3.5 w-3.5" />
                  </button>
                  {order.status !== 'cancelled' && order.status !== 'confirmed_paid' && (
                    <button
                      type="button"
                      onClick={() => onUpdateOrderStatus(order.id, 'cancelled')}
                      title="Cancel order"
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-rose-400"
                    >
                      <XCircle className="h-3.5 w-3.5" />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onDeleteOrder(order.id)}
                    title="Delete order"
                    className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {/* FR-02: Ambiguous Match Review Selector */}
              {order.status === 'needs_review' &&
                order.ambiguityCandidates &&
                order.ambiguityCandidates.length > 0 && (
                  <div className="space-y-1 rounded-lg border border-rose-500/40 bg-rose-950/30 p-2">
                    <p className="flex items-center gap-1 text-[10px] font-semibold text-rose-200">
                      <AlertTriangle className="h-3 w-3" /> Ambiguous match — pick exact movie:
                    </p>
                    <div className="flex flex-wrap gap-1">
                      {order.ambiguityCandidates.map((cand) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => onResolveAmbiguous(order, cand.id, cand.title)}
                          className="inline-flex items-center gap-1 rounded border border-amber-400/50 bg-amber-400/10 px-2 py-0.5 text-[10px] font-medium text-amber-200 hover:bg-amber-400/20"
                        >
                          <CheckCircle2 className="h-2.5 w-2.5" /> {cand.title}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
