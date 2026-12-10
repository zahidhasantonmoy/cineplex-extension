import { Clock, Pause, Play, QrCode, Rocket, Trash2 } from 'lucide-react';
import type { BookingTask, PaymentHandoff, TaskStatus } from '@/shared/types';
import { formatBdt, formatShowTime12h } from '@/shared/utils/formatters';

interface TasksPanelProps {
  tasks: BookingTask[];
  onRunNow: (id: string) => Promise<unknown>;
  onToggleStatus: (id: string, next: 'paused' | 'scheduled') => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onSelectHandoff: (handoff: PaymentHandoff) => void;
}

const BADGE_STYLE: Record<TaskStatus, string> = {
  scheduled: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
  running: 'border-amber-500/50 bg-amber-500/20 text-amber-300',
  held: 'border-emerald-500/50 bg-emerald-500/20 text-emerald-300',
  completed: 'border-emerald-400/60 bg-emerald-500/25 text-emerald-200',
  paused: 'border-zinc-700 bg-zinc-800 text-zinc-400',
  needs_auth: 'border-rose-500/50 bg-rose-500/20 text-rose-300',
  failed: 'border-rose-500/50 bg-rose-500/20 text-rose-300',
  cancelled: 'border-zinc-700 bg-zinc-900 text-zinc-500',
};

export function TasksPanel({
  tasks,
  onRunNow,
  onToggleStatus,
  onDelete,
  onSelectHandoff,
}: TasksPanelProps) {
  return (
    <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Clock className="h-4 w-4 text-amber-400" />
          <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
            Scheduled Booking Tasks ({tasks.length})
          </h2>
        </div>
      </div>

      {tasks.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 p-5 text-center text-xs text-zinc-500">
          No tasks created yet. Configure your movie, date, and custom time range on the left and click{' '}
          <span className="text-amber-300">Create Scheduled Task</span>.
        </div>
      ) : (
        <div className="space-y-2">
          {tasks.map((task) => {
            const slotLabel =
              task.timeWindow === 'custom'
                ? `${formatShowTime12h(task.timeRangeStart || '00:00')} – ${formatShowTime12h(task.timeRangeEnd || '23:59')}`
                : task.timeWindow.toUpperCase();
            return (
              <div
                key={task.id}
                className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/85 p-3 text-xs"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold text-white">{task.label}</span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold uppercase ${BADGE_STYLE[task.status]}`}
                      >
                        {task.status.replace('_', ' ')}
                      </span>
                      {task.preNotifySent && (
                        <span className="rounded bg-sky-500/15 px-1.5 py-0.5 font-mono text-[9px] text-sky-300">
                          T-5m Sent
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-[11px] text-zinc-400">
                      {task.date || task.dateMode} · {slotLabel} · {task.preferredFormat.toUpperCase()} ·{' '}
                      {task.seatCount} seat(s) ({task.zone})
                      {task.maxTotalPaisa > 0 ? ` · Max ${formatBdt(task.maxTotalPaisa)}` : ''}
                    </p>
                    {task.scheduledAt && (
                      <p className="mt-0.5 font-mono text-[10px] text-zinc-500">
                        Start: {new Date(task.scheduledAt).toLocaleString()}
                      </p>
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
                        title="Show QR / Payment Link"
                        className="rounded-lg bg-emerald-500/20 p-1.5 text-emerald-300 hover:bg-emerald-500/30"
                      >
                        <QrCode className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void onRunNow(task.id)}
                      title="Run immediately"
                      className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-amber-300"
                    >
                      <Rocket className="h-3.5 w-3.5" />
                    </button>
                    {task.status === 'paused' || task.status === 'needs_auth' ? (
                      <button
                        type="button"
                        onClick={() => void onToggleStatus(task.id, 'scheduled')}
                        title="Resume task"
                        className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-emerald-300"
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
                          className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-amber-300"
                        >
                          <Pause className="h-3.5 w-3.5" />
                        </button>
                      )
                    )}
                    <button
                      type="button"
                      onClick={() => void onDelete(task.id)}
                      title="Delete task"
                      className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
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
