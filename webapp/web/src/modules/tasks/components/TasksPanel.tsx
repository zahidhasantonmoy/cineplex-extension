import { useEffect, useMemo, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  QrCode,
  Rocket,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '@/shared/api-client/client';
import type { BookingTask, Hall, PaymentHandoff, TaskStatus, Venue } from '@/shared/types';
import { formatBdt, formatShowTime12h } from '@/shared/utils/formatters';

interface TasksPanelProps {
  tasks: BookingTask[];
  venues?: Venue[];
  halls?: Hall[];
  onRunNow: (id: string) => Promise<unknown>;
  onToggleStatus: (id: string, next: 'paused' | 'scheduled') => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onSelectHandoff: (handoff: PaymentHandoff) => void;
  onOpenTaskPage: (taskId: string) => void;
}

type FilterTab = 'all' | 'scheduled' | 'active' | 'success' | 'stopped';

const BADGE_STYLE: Record<TaskStatus, { label: string; cls: string }> = {
  scheduled: { label: 'Scheduled', cls: 'border-sky-500/50 bg-sky-500/15 text-sky-300' },
  running: { label: 'Running', cls: 'border-amber-400/60 bg-amber-400/20 text-amber-200' },
  held: { label: 'Seats Locked', cls: 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200' },
  completed: { label: 'Successful', cls: 'border-emerald-400/70 bg-emerald-500/25 text-emerald-100' },
  paused: { label: 'Paused', cls: 'border-zinc-700 bg-zinc-800 text-zinc-300' },
  needs_auth: { label: 'Needs Auth', cls: 'border-rose-500/60 bg-rose-500/20 text-rose-200' },
  failed: { label: 'Failed', cls: 'border-rose-500/60 bg-rose-500/20 text-rose-200' },
  cancelled: { label: 'Released', cls: 'border-zinc-700 bg-zinc-900 text-zinc-400' },
};

function formatShortCountdown(ms: number): string {
  if (ms <= 0) return 'Due now';
  const sec = Math.floor(ms / 1000);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s}s`;
}

export function TasksPanel({
  tasks,
  venues = [],
  halls = [],
  onRunNow,
  onToggleStatus,
  onDelete,
  onSelectHandoff,
  onOpenTaskPage,
}: TasksPanelProps) {
  const [filter, setFilter] = useState<FilterTab>('all');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [rescuingId, setRescuingId] = useState<string | null>(null);

  const handleTurnstileRescue = async (taskId: string) => {
    setRescuingId(taskId);
    try {
      await apiFetch(`/api/obscura/rescue/${encodeURIComponent(taskId)}`, {
        method: 'POST',
        body: '{}',
      });
    } catch {
      // Error surfaces via SSE/audit log and task status
    } finally {
      setRescuingId(null);
    }
  };

  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const counts = useMemo(
    () => ({
      all: tasks.length,
      scheduled: tasks.filter((t) => t.status === 'scheduled').length,
      active: tasks.filter((t) => t.status === 'running' || t.status === 'held').length,
      success: tasks.filter((t) => t.status === 'completed').length,
      stopped: tasks.filter((t) =>
        ['paused', 'needs_auth', 'failed', 'cancelled'].includes(t.status)
      ).length,
    }),
    [tasks]
  );

  const filteredTasks = useMemo(() => {
    if (filter === 'all') return tasks;
    if (filter === 'scheduled') return tasks.filter((t) => t.status === 'scheduled');
    if (filter === 'active') return tasks.filter((t) => t.status === 'running' || t.status === 'held');
    if (filter === 'success') return tasks.filter((t) => t.status === 'completed');
    return tasks.filter((t) => ['paused', 'needs_auth', 'failed', 'cancelled'].includes(t.status));
  }, [tasks, filter]);

  const tabs: Array<{ id: FilterTab; label: string; count: number; accent: string }> = [
    { id: 'all', label: 'All', count: counts.all, accent: 'text-zinc-200' },
    { id: 'scheduled', label: 'Scheduled', count: counts.scheduled, accent: 'text-sky-300' },
    { id: 'active', label: 'Active / Locked', count: counts.active, accent: 'text-amber-300' },
    { id: 'success', label: 'Successful', count: counts.success, accent: 'text-emerald-300' },
    { id: 'stopped', label: 'Stopped', count: counts.stopped, accent: 'text-rose-300' },
  ];

  return (
    <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 text-amber-400" />
          <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
            Booking Tasks ({tasks.length})
          </h2>
        </div>
      </div>

      {/* Clear Status Filter Tabs */}
      <div className="flex flex-wrap gap-1.5 rounded-xl border border-zinc-800/90 bg-zinc-950/80 p-1">
        {tabs.map((tab) => {
          const active = filter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                active
                  ? 'bg-amber-400 text-zinc-950 shadow-sm'
                  : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] ${
                  active ? 'bg-zinc-950/20 text-zinc-950' : `bg-zinc-900 ${tab.accent}`
                }`}
              >
                {tab.count}
              </span>
            </button>
          );
        })}
      </div>

      {filteredTasks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 p-5 text-center text-xs text-zinc-500">
          {tasks.length === 0 ? (
            <>
              No tasks created yet. Complete Steps 1–4 on the left to book immediately or schedule a future drop.
            </>
          ) : (
            <>No tasks in this status category.</>
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredTasks.map((task) => {
            const badge = BADGE_STYLE[task.status];
            const slotLabel =
              task.timeWindow === 'custom'
                ? `${formatShowTime12h(task.timeRangeStart || '00:00')} – ${formatShowTime12h(task.timeRangeEnd || '23:59')}`
                : task.timeWindow.toUpperCase();
            const startsInMs =
              task.status === 'scheduled' && task.scheduledAt
                ? Date.parse(task.scheduledAt) - nowMs
                : null;
            const holdLeftMs =
              task.status === 'held' && task.handoff?.expiresAt
                ? Date.parse(task.handoff.expiresAt) - nowMs
                : null;

            return (
              <div
                key={task.id}
                className="animate-card-in group space-y-2.5 rounded-xl border border-zinc-800 bg-zinc-950/85 p-3 text-xs transition hover:border-zinc-700"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenTaskPage(task.id)}
                        className="truncate text-left font-semibold text-white transition hover:text-amber-300"
                      >
                        {task.label}
                      </button>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[9px] font-bold uppercase ${badge.cls}`}
                      >
                        {task.status === 'completed' || task.status === 'held' ? (
                          <CheckCircle2 className="h-2.5 w-2.5" />
                        ) : task.status === 'needs_auth' || task.status === 'failed' ? (
                          <ShieldAlert className="h-2.5 w-2.5" />
                        ) : (
                          <Clock className="h-2.5 w-2.5" />
                        )}
                        {badge.label}
                      </span>

                      {startsInMs !== null && (
                        <span className="rounded-full bg-sky-500/15 px-2 py-0.5 font-mono text-[9px] font-semibold text-sky-300">
                          Starts in {formatShortCountdown(startsInMs)}
                        </span>
                      )}

                      {holdLeftMs !== null && (
                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[9px] font-semibold text-emerald-300">
                          Hold: {holdLeftMs > 0 ? formatShortCountdown(holdLeftMs) : 'Expired'}
                        </span>
                      )}
                    </div>

                    <p className="mt-1 text-[11px] text-zinc-400">
                      {task.date || task.dateMode} · {slotLabel} · {task.preferredFormat.toUpperCase()} ·{' '}
                      {task.seatCount} seat(s) ({task.zone})
                      {task.maxTotalPaisa > 0 ? ` · Max ${formatBdt(task.maxTotalPaisa)}` : ''}
                    </p>
                    {(task.venueId || task.hallFilter || task.titleKeyword || task.backupVenueIds.length > 0) && (
                      <div className="mt-1 flex flex-wrap gap-1 font-mono text-[10px]">
                        {task.venueId && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-zinc-300">
                            Branch: {venues.find((v) => v.id === task.venueId)?.shortCode ?? task.venueId.slice(0, 6)}
                          </span>
                        )}
                        {task.hallFilter && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-amber-300">
                            Hall: {halls.find((h) => h.id === task.hallFilter)?.name?.en ?? task.hallFilter}
                          </span>
                        )}
                        {task.backupVenueIds.length > 0 && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-sky-300">
                            Backup:{' '}
                            {task.backupVenueIds
                              .map((id) => venues.find((v) => v.id === id)?.shortCode ?? id.slice(0, 6))
                              .join(', ')}
                          </span>
                        )}
                        {task.titleKeyword && (
                          <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-emerald-300">
                            Keyword: {task.titleKeyword}
                          </span>
                        )}
                      </div>
                    )}

                    {task.statusReason && (
                      <p className="mt-1 text-[11px] text-amber-300/90">{task.statusReason}</p>
                    )}

                    {task.lastError && (
                      <p className="mt-1 rounded-lg border border-rose-500/30 bg-rose-950/30 px-2 py-1 text-[10px] text-rose-300">
                        Error: {task.lastError}
                      </p>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {task.handoff && (
                      <button
                        type="button"
                        onClick={() => onSelectHandoff(task.handoff!)}
                        title="Quick View QR / Payment Link"
                        className="rounded-lg bg-emerald-500/20 p-1.5 text-emerald-300 transition hover:bg-emerald-500/30"
                      >
                        <QrCode className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => onOpenTaskPage(task.id)}
                      title="Open dedicated task page"
                      className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2 py-1 text-[10px] font-semibold text-zinc-200 transition hover:border-amber-400 hover:text-amber-300"
                    >
                      Open
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                    {task.status !== 'held' && task.status !== 'completed' && (
                      <button
                        type="button"
                        onClick={() => void onRunNow(task.id)}
                        title="Run immediately"
                        className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-amber-300"
                      >
                        <Rocket className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {task.status === 'paused' &&
                      (task.lastError?.includes('HOLD_TURNSTILE_REQUIRED') ||
                        task.statusReason?.includes('Turnstile')) && (
                        <button
                          type="button"
                          disabled={rescuingId === task.id}
                          onClick={() => void handleTurnstileRescue(task.id)}
                          title="Open visible browser for manual Turnstile verification and auto-resume"
                          className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[10px] font-semibold text-amber-200 transition hover:bg-amber-500/25 disabled:opacity-50"
                        >
                          <ShieldAlert className="h-3 w-3" />
                          {rescuingId === task.id ? 'Verifying...' : 'Verify & Resume'}
                        </button>
                      )}
                    {task.status === 'paused' || task.status === 'needs_auth' ? (
                      <button
                        type="button"
                        onClick={() => void onToggleStatus(task.id, 'scheduled')}
                        title="Resume task"
                        className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-emerald-300"
                      >
                        <Play className="h-3.5 w-3.5" />
                      </button>
                    ) : (
                      task.status !== 'held' &&
                      task.status !== 'completed' && (
                        <button
                          type="button"
                          onClick={() => void onToggleStatus(task.id, 'paused')}
                          title="Pause task"
                          className="rounded-lg p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-amber-300"
                        >
                          <Pause className="h-3.5 w-3.5" />
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      onClick={() => void onDelete(task.id)}
                      title="Delete task"
                      className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-zinc-800 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
