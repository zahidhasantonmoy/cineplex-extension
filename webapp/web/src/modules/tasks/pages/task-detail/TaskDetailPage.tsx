import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  Film,
  Loader2,
  Pause,
  Play,
  Rocket,
  ShieldAlert,
  Terminal,
  Ticket,
  Trash2,
} from 'lucide-react';
import { DualPaymentDeck } from '@/modules/booking';
import { ApiClientError, apiFetch } from '@/shared/api-client/client';
import { ErrorCenter } from '@/shared/components/ErrorCenter';
import { NotificationCenter } from '@/shared/components/NotificationCenter';
import type {
  AppErrorEvent,
  AppNotificationEvent,
  AuditLogEntry,
  BookingTask,
  TaskStatus,
} from '@/shared/types';
import { formatBdt, formatShowTime12h } from '@/shared/utils/formatters';

interface TaskDetailPageProps {
  taskId: string;
  onBack: () => void;
  onOpenSettings: () => void;
  onSessionExpired: () => void;
}

const STATUS_META: Record<
  TaskStatus,
  { label: string; subtitle: string; badge: string; border: string }
> = {
  scheduled: {
    label: 'Scheduled',
    subtitle: 'Waiting for scheduled launch time (T-5m Telegram alert armed)',
    badge: 'border-sky-500/50 bg-sky-500/15 text-sky-300',
    border: 'border-sky-500/35 bg-sky-950/20',
  },
  running: {
    label: 'Running Live',
    subtitle: 'Actively polling Star Cineplex showtimes & locking seats',
    badge: 'border-amber-400/60 bg-amber-400/20 text-amber-200 animate-live-ring',
    border: 'border-amber-400/45 bg-amber-950/20',
  },
  held: {
    label: 'Seats Locked — Ready to Pay',
    subtitle: 'Your seats are held! Complete payment before the hold timer expires.',
    badge: 'border-emerald-400/60 bg-emerald-500/20 text-emerald-200',
    border: 'border-emerald-500/45 bg-emerald-950/25',
  },
  completed: {
    label: 'Successful / Completed',
    subtitle: 'Booking completed successfully.',
    badge: 'border-emerald-400/70 bg-emerald-500/25 text-emerald-100',
    border: 'border-emerald-500/50 bg-emerald-950/30',
  },
  paused: {
    label: 'Paused',
    subtitle: 'Task is paused and will not run until resumed.',
    badge: 'border-zinc-700 bg-zinc-800/90 text-zinc-300',
    border: 'border-zinc-800 bg-zinc-900/70',
  },
  needs_auth: {
    label: 'Session Expired',
    subtitle: 'Refresh your Star Cineplex session cookie in Settings, then resume.',
    badge: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
    border: 'border-rose-500/45 bg-rose-950/25',
  },
  failed: {
    label: 'Failed',
    subtitle: 'Task encountered an error — review diagnostics below.',
    badge: 'border-rose-500/60 bg-rose-500/20 text-rose-200',
    border: 'border-rose-500/45 bg-rose-950/25',
  },
  cancelled: {
    label: 'Cancelled / Released',
    subtitle: 'Seat hold was released or task was cancelled.',
    badge: 'border-zinc-700 bg-zinc-900 text-zinc-400',
    border: 'border-zinc-800 bg-zinc-900/50',
  },
};

function formatDuration(ms: number): string {
  if (ms <= 0) return 'Now';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  return `${mins}m ${secs}s`;
}

export function TaskDetailPage({
  taskId,
  onBack,
  onOpenSettings,
  onSessionExpired,
}: TaskDetailPageProps) {
  const [task, setTask] = useState<BookingTask | null>(null);
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errors, setErrors] = useState<AppErrorEvent[]>([]);
  const [notifications, setNotifications] = useState<AppNotificationEvent[]>([]);
  const [copiedLink, setCopiedLink] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const pushClientError = useCallback(
    (source: string, err: unknown) => {
      if (err instanceof ApiClientError) {
        if (err.code === 'APP_LOGIN_REQUIRED' || err.status === 401) {
          onSessionExpired();
          return;
        }
        setErrors((prev) => [
          {
            id: crypto.randomUUID(),
            source,
            code: err.code,
            error: err.message,
            detail: err.detail,
            timestamp: new Date().toISOString(),
          },
          ...prev,
        ]);
      } else {
        const msg = err instanceof Error ? err.message : 'Unexpected error';
        setErrors((prev) => [
          {
            id: crypto.randomUUID(),
            source,
            code: 'CLIENT_ERROR',
            error: msg,
            detail: msg,
            timestamp: new Date().toISOString(),
          },
          ...prev,
        ]);
      }
    },
    [onSessionExpired]
  );

  const loadTask = useCallback(async () => {
    try {
      const res = await apiFetch<{ task: BookingTask; logs: AuditLogEntry[] }>(
        `/api/tasks/${encodeURIComponent(taskId)}`
      );
      setTask(res.task);
      setLogs(res.logs);
    } catch (err) {
      pushClientError('task-detail', err);
    } finally {
      setLoading(false);
    }
  }, [taskId, pushClientError]);

  useEffect(() => {
    void loadTask();
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [loadTask]);

  useEffect(() => {
    const es = new EventSource('/api/events');
    es.addEventListener('task_updated', (ev) => {
      try {
        const updated = JSON.parse((ev as MessageEvent).data) as BookingTask;
        if (updated.id === taskId) setTask(updated);
      } catch {
        // ignore
      }
    });
    es.addEventListener('audit_log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as AuditLogEntry;
        if (entry.taskId === taskId) {
          setLogs((prev) => [entry, ...prev].slice(0, 100));
          const note: AppNotificationEvent = {
            id: entry.id,
            level: entry.level,
            action: entry.action,
            title: entry.action.replace(/_/g, ' '),
            message: entry.message,
            taskId: entry.taskId,
            timestamp: entry.createdAt,
          };
          setNotifications((prev) => [note, ...prev.filter((n) => n.id !== note.id)].slice(0, 4));
          window.setTimeout(() => {
            setNotifications((prev) => prev.filter((n) => n.id !== note.id));
          }, 9000);
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('app_error', (ev) => {
      try {
        const errEv = JSON.parse((ev as MessageEvent).data) as AppErrorEvent;
        setErrors((prev) => [errEv, ...prev].slice(0, 8));
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [taskId]);

  const handleRunNow = async () => {
    if (!task) return;
    setBusyAction('run');
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${task.id}/run-now`, {
        method: 'POST',
      });
      setTask(res.task);
    } catch (err) {
      pushClientError('run-task', err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleStatus = async (next: 'paused' | 'scheduled') => {
    if (!task) return;
    setBusyAction('toggle');
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${task.id}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: next }),
      });
      setTask(res.task);
    } catch (err) {
      pushClientError('toggle-task', err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleReleaseHold = async (id: string, account?: 'primary' | 'backup') => {
    setBusyAction(account ? `release-${account}` : 'release');
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/release`, {
        method: 'POST',
        body: JSON.stringify(account ? { account } : {}),
      });
      setTask(res.task);
    } catch (err) {
      pushClientError('release-hold', err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchToCard = async (id: string, account?: 'primary' | 'backup') => {
    setBusyAction(account ? `switch-${account}` : 'switch');
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/switch-to-card`, {
        method: 'POST',
        body: JSON.stringify(account ? { account } : {}),
      });
      setTask(res.task);
    } catch (err) {
      pushClientError('switch-to-card', err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleRelockNext = async (id: string) => {
    setBusyAction('relock');
    try {
      const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/relock-next`, {
        method: 'POST',
      });
      setTask(res.task);
    } catch (err) {
      pushClientError('relock-next', err);
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async () => {
    if (!task) return;
    setBusyAction('delete');
    try {
      await apiFetch(`/api/tasks/${task.id}`, { method: 'DELETE' });
      onBack();
    } catch (err) {
      pushClientError('delete-task', err);
      setBusyAction(null);
    }
  };

  const liveSiteUrl = useMemo(() => {
    if (task?.handoff?.showId) {
      return `https://starcineplex.com/shows/${task.handoff.showId}/seats`;
    }
    return 'https://starcineplex.com/showtimes';
  }, [task]);

  const handleCopyTaskUrl = async () => {
    await navigator.clipboard.writeText(window.location.href).catch(() => null);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-zinc-950 text-xs text-zinc-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin text-amber-400" />
        Loading task page...
      </div>
    );
  }

  if (!task) {
    return (
      <div className="mx-auto max-w-2xl space-y-4 p-6">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-2 text-xs font-semibold text-zinc-200 hover:border-amber-400 hover:text-amber-300"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Back to Dashboard
        </button>
        <div className="rounded-2xl border border-rose-500/40 bg-rose-950/30 p-6 text-center">
          <AlertTriangle className="mx-auto h-8 w-8 text-rose-400" />
          <h1 className="mt-2 text-sm font-bold text-white">Task Not Found</h1>
          <p className="mt-1 text-xs text-zinc-400">
            This task may have been deleted or the ID is invalid.
          </p>
        </div>
      </div>
    );
  }

  const meta = STATUS_META[task.status];
  const scheduledRemainingMs =
    task.status === 'scheduled' && task.scheduledAt ? Date.parse(task.scheduledAt) - nowMs : 0;
  const holdRemainingMs =
    task.status === 'held' && task.handoff?.expiresAt
      ? Date.parse(task.handoff.expiresAt) - nowMs
      : 0;

  const slotLabel =
    task.timeWindow === 'custom'
      ? `${formatShowTime12h(task.timeRangeStart || '00:00')} – ${formatShowTime12h(task.timeRangeEnd || '23:59')}`
      : task.timeWindow.toUpperCase();

  return (
    <div className="min-h-screen bg-zinc-950 text-zinc-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 border-b border-zinc-800/80 bg-zinc-950/90 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onBack}
              className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-amber-400 hover:text-amber-300"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Dashboard
            </button>
            <div className="flex items-center gap-2">
              <Ticket className="h-4 w-4 text-amber-400" />
              <span className="font-mono text-xs text-zinc-400">Task #{task.id.slice(0, 8)}</span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopyTaskUrl()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-zinc-200 transition hover:border-amber-400 hover:text-amber-300"
            >
              {copiedLink ? (
                <Check className="h-3.5 w-3.5 text-emerald-400" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              {copiedLink ? 'Link Copied' : 'Copy Task Link'}
            </button>
            <a
              href={liveSiteUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-1.5 text-xs font-semibold text-amber-300 transition hover:bg-amber-400 hover:text-zinc-950"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Star Cineplex Live
            </a>
          </div>
        </div>
      </header>

      <NotificationCenter
        notifications={notifications}
        onDismiss={(id) => setNotifications((prev) => prev.filter((n) => n.id !== id))}
        onClearAll={() => setNotifications([])}
      />

      <ErrorCenter
        errors={errors}
        onDismiss={(id) => setErrors((prev) => prev.filter((e) => e.id !== id))}
        onClearAll={() => setErrors([])}
        onOpenSettings={onOpenSettings}
      />

      <main className="mx-auto max-w-5xl space-y-5 p-4">
        {/* Hero Status Card */}
        <section className={`animate-step-in rounded-2xl border p-5 ${meta.border}`}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[10px] font-bold uppercase ${meta.badge}`}
                >
                  {task.status === 'completed' || task.status === 'held' ? (
                    <CheckCircle2 className="h-3 w-3" />
                  ) : task.status === 'needs_auth' || task.status === 'failed' ? (
                    <ShieldAlert className="h-3 w-3" />
                  ) : (
                    <Clock className="h-3 w-3" />
                  )}
                  {meta.label}
                </span>
                {task.preNotifySent && (
                  <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[10px] text-sky-300">
                    T-5m Telegram Sent
                  </span>
                )}
              </div>
              <h1 className="text-lg font-bold tracking-tight text-white">{task.label}</h1>
              <p className="text-xs text-zinc-300">{task.statusReason || meta.subtitle}</p>
            </div>

            {/* Live Countdown Box */}
            {task.status === 'scheduled' && task.scheduledAt && (
              <div className="rounded-xl border border-sky-500/35 bg-zinc-950/80 px-4 py-2.5 text-right">
                <p className="font-mono text-[10px] tracking-wider text-sky-300 uppercase">
                  Starts In
                </p>
                <p className="font-mono text-lg font-bold text-white">
                  {formatDuration(scheduledRemainingMs)}
                </p>
                <p className="font-mono text-[10px] text-zinc-400">
                  {new Date(task.scheduledAt).toLocaleString()}
                </p>
              </div>
            )}

            {task.status === 'held' && task.handoff?.expiresAt && (
              <div className="rounded-xl border border-emerald-500/40 bg-zinc-950/80 px-4 py-2.5 text-right">
                <p className="font-mono text-[10px] tracking-wider text-emerald-300 uppercase">
                  Hold Expires In
                </p>
                <p className="font-mono text-lg font-bold text-emerald-300">
                  {holdRemainingMs > 0 ? formatDuration(holdRemainingMs) : 'Expired'}
                </p>
              </div>
            )}
          </div>

          {task.lastError && (
            <div className="mt-3 rounded-xl border border-rose-500/40 bg-rose-950/40 px-3 py-2 text-xs text-rose-200">
              <strong>Last Error:</strong> {task.lastError}
            </div>
          )}

          {/* Action Buttons */}
          <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-800/70 pt-4">
            {task.status !== 'held' && task.status !== 'completed' && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleRunNow()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 px-3.5 py-2 text-xs font-bold text-zinc-950 transition hover:bg-amber-300 disabled:opacity-50"
              >
                {busyAction === 'run' ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Rocket className="h-3.5 w-3.5" />
                )}
                Run Now
              </button>
            )}

            {(task.status === 'paused' || task.status === 'needs_auth') && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleToggleStatus('scheduled')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
              >
                <Play className="h-3.5 w-3.5" />
                Resume
              </button>
            )}

            {(task.status === 'scheduled' || task.status === 'running') && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void handleToggleStatus('paused')}
                className="inline-flex items-center gap-1.5 rounded-xl border border-zinc-700 bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-zinc-200 transition hover:border-amber-400 hover:text-amber-300"
              >
                <Pause className="h-3.5 w-3.5" />
                Pause
              </button>
            )}

            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void handleDelete()}
              className="ml-auto inline-flex items-center gap-1.5 rounded-xl border border-rose-500/35 bg-rose-950/30 px-3 py-2 text-xs font-semibold text-rose-300 transition hover:bg-rose-900/40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete Task
            </button>
          </div>
        </section>

        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Full-width Dual Payment Deck when BOTH holds are active */}
          {task.handoff && task.backupHandoff && (
            <div className="lg:col-span-12">
              <DualPaymentDeck
                primaryHandoff={task.handoff}
                backupHandoff={task.backupHandoff}
                backupStatusReason={task.backupStatusReason}
                releasingAccount={
                  busyAction === 'release-primary'
                    ? 'primary'
                    : busyAction === 'release-backup'
                      ? 'backup'
                      : busyAction === 'release'
                        ? 'all'
                        : null
                }
                switchingAccount={
                  busyAction === 'switch-primary'
                    ? 'primary'
                    : busyAction === 'switch-backup'
                      ? 'backup'
                      : null
                }
                relocking={busyAction === 'relock'}
                onSwitchToCard={handleSwitchToCard}
                onRelockNext={handleRelockNext}
                onReleaseHold={handleReleaseHold}
              />
            </div>
          )}

          {/* Payment Handoff (Left / Top) */}
          <div className="space-y-4 lg:col-span-6">
            {task.handoff && !task.backupHandoff ? (
              <div className="animate-card-in">
                <DualPaymentDeck
                  primaryHandoff={task.handoff}
                  backupStatusReason={task.backupStatusReason}
                  releasingAccount={busyAction?.startsWith('release') ? 'primary' : null}
                  switchingAccount={busyAction?.startsWith('switch') ? 'primary' : null}
                  relocking={busyAction === 'relock'}
                  onSwitchToCard={handleSwitchToCard}
                  onRelockNext={handleRelockNext}
                  onReleaseHold={handleReleaseHold}
                />
              </div>
            ) : !task.handoff && !task.backupHandoff ? (
              <section className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/50 p-6 text-center">
                <Film className="mx-auto h-7 w-7 text-zinc-600" />
                <p className="mt-2 text-xs font-semibold text-zinc-300">
                  Payment QR / Link will appear here once seats lock
                </p>
                <p className="mt-1 text-[11px] text-zinc-500">
                  Telegram will also receive the Payment Link, Star Cineplex Live link, and this Task Page link.
                </p>
              </section>
            ) : null}

            {/* Booking Configuration Summary */}
            <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
              <div className="flex items-center gap-2">
                <Calendar className="h-4 w-4 text-amber-400" />
                <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
                  Task Configuration
                </h2>
              </div>
              <dl className="grid grid-cols-2 gap-2.5 text-xs">
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
                  <dt className="text-[10px] text-zinc-500">Date &amp; Targeting</dt>
                  <dd className="mt-0.5 font-semibold text-zinc-100">
                    {task.date || task.dateMode}
                  </dd>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
                  <dt className="text-[10px] text-zinc-500">Time Slot</dt>
                  <dd className="mt-0.5 font-semibold text-zinc-100">{slotLabel}</dd>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
                  <dt className="text-[10px] text-zinc-500">Seats &amp; Zone</dt>
                  <dd className="mt-0.5 font-semibold text-zinc-100">
                    {task.seatCount} seat(s) · {task.zone} · {task.category}
                  </dd>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
                  <dt className="text-[10px] text-zinc-500">Payment Mode</dt>
                  <dd className="mt-0.5 font-semibold text-amber-300">
                    {task.paymentMethod === 'sslcommerz-banglaqr' ? 'Bangla QR' : 'SSLCommerz Link'}
                  </dd>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
                  <dt className="text-[10px] text-zinc-500">Format &amp; Budget</dt>
                  <dd className="mt-0.5 font-semibold text-zinc-100">
                    {task.preferredFormat.toUpperCase()} ·{' '}
                    {task.maxTotalPaisa > 0 ? formatBdt(task.maxTotalPaisa) : 'No cap'}
                  </dd>
                </div>
                <div className="rounded-xl border border-zinc-800 bg-zinc-950/80 p-2.5">
                  <dt className="text-[10px] text-zinc-500">Manual Seats</dt>
                  <dd className="mt-0.5 font-mono text-[11px] text-zinc-100">
                    {task.manualSeatIds?.length ? task.manualSeatIds.join(', ') : 'Auto Optimal'}
                  </dd>
                </div>
              </dl>
            </section>
          </div>

          {/* Per-Task Activity Timeline (Right) */}
          <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4 lg:col-span-6">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Terminal className="h-4 w-4 text-amber-400" />
                <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
                  Task Activity Timeline ({logs.length})
                </h2>
              </div>
            </div>

            {logs.length === 0 ? (
              <p className="rounded-xl border border-dashed border-zinc-800 bg-zinc-950/60 p-5 text-center text-xs text-zinc-500">
                No activity events recorded for this task yet.
              </p>
            ) : (
              <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                {logs.map((entry) => (
                  <div
                    key={entry.id}
                    className="rounded-xl border border-zinc-800/80 bg-zinc-950/85 p-2.5 font-mono text-[11px]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[9px] font-bold uppercase ${
                          entry.level === 'error'
                            ? 'bg-rose-500/20 text-rose-300'
                            : entry.level === 'success'
                              ? 'bg-emerald-500/20 text-emerald-300'
                              : entry.level === 'warn'
                                ? 'bg-amber-500/20 text-amber-300'
                                : 'bg-sky-500/15 text-sky-300'
                        }`}
                      >
                        {entry.action}
                      </span>
                      <span className="text-[10px] text-zinc-500">
                        {new Date(entry.createdAt).toLocaleTimeString()}
                      </span>
                    </div>
                    <p className="mt-1 font-sans text-xs text-zinc-200">{entry.message}</p>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
