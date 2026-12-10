import {
  Bell,
  CheckCircle2,
  ExternalLink,
  Info,
  Sparkles,
  Trash2,
  Unlock,
  X,
  Zap,
} from 'lucide-react';
import type { AppNotificationEvent } from '@/shared/types';

interface NotificationCenterProps {
  notifications: AppNotificationEvent[];
  onDismiss: (id: string) => void;
  onClearAll: () => void;
  onOpenTask?: (taskId: string) => void;
}

function getStyleForNotification(n: AppNotificationEvent) {
  if (n.action === 'SEATS_LOCKED' || n.action === 'PAYMENT_SETTLED' || n.level === 'success') {
    return {
      border: 'border-emerald-500/45 bg-emerald-950/85 text-emerald-100',
      badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/35',
      Icon: CheckCircle2,
      iconColor: 'text-emerald-400',
    };
  }
  if (n.action === 'DUAL_ACCOUNT_FIRE') {
    return {
      border: 'border-violet-500/45 bg-violet-950/85 text-violet-100',
      badge: 'bg-violet-500/20 text-violet-300 border-violet-400/35',
      Icon: Sparkles,
      iconColor: 'text-violet-400',
    };
  }
  if (n.action === 'HOLD_RELEASED' || n.action === 'BACKUP_HOLD_AUTO_RELEASED') {
    return {
      border: 'border-sky-500/45 bg-sky-950/85 text-sky-100',
      badge: 'bg-sky-500/20 text-sky-300 border-sky-400/35',
      Icon: Unlock,
      iconColor: 'text-sky-400',
    };
  }
  if (n.action === 'TASK_TRIGGERED') {
    return {
      border: 'border-amber-400/50 bg-amber-950/85 text-amber-100',
      badge: 'bg-amber-400/20 text-amber-300 border-amber-400/40',
      Icon: Zap,
      iconColor: 'text-amber-400',
    };
  }
  if (n.level === 'warn') {
    return {
      border: 'border-amber-500/40 bg-zinc-900/95 text-amber-100',
      badge: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      Icon: Bell,
      iconColor: 'text-amber-400',
    };
  }
  return {
    border: 'border-zinc-700/80 bg-zinc-900/95 text-zinc-100',
    badge: 'bg-zinc-800 text-zinc-300 border-zinc-700',
    Icon: Info,
    iconColor: 'text-zinc-300',
  };
}

export function NotificationCenter({
  notifications,
  onDismiss,
  onClearAll,
  onOpenTask,
}: NotificationCenterProps) {
  if (notifications.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="top-notification-center"
      className="mx-auto max-w-7xl px-4 pt-3"
    >
      <div className="space-y-2">
        {notifications.length > 1 && (
          <div className="flex items-center justify-between text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1.5 font-mono font-semibold text-zinc-300">
              <Bell className="h-3.5 w-3.5 text-amber-400" />
              Live Activity ({notifications.length})
            </span>
            <button
              type="button"
              onClick={onClearAll}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10px] font-semibold text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-200"
            >
              <Trash2 className="h-3 w-3" />
              Clear All
            </button>
          </div>
        )}

        {notifications.map((n) => {
          const style = getStyleForNotification(n);
          const Icon = style.Icon;
          return (
            <div
              key={n.id}
              className={`animate-card-in flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3.5 py-2.5 shadow-md backdrop-blur-sm ${style.border}`}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${style.iconColor}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold">{n.title}</span>
                    <span
                      className={`rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold uppercase ${style.badge}`}
                    >
                      {n.action.replace(/_/g, ' ')}
                    </span>
                    <span className="font-mono text-[10px] opacity-65">
                      {new Date(n.timestamp).toLocaleTimeString('en-US', {
                        hour12: true,
                        hour: '2-digit',
                        minute: '2-digit',
                        second: '2-digit',
                      })}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] opacity-90">{n.message}</p>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {n.taskId && onOpenTask && (
                  <button
                    type="button"
                    onClick={() => onOpenTask(n.taskId!)}
                    className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-black/25 px-2.5 py-1 text-[10px] font-semibold transition hover:bg-black/45"
                  >
                    <ExternalLink className="h-3 w-3" />
                    Open Task
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onDismiss(n.id)}
                  aria-label="Dismiss notification"
                  className="rounded-md p-1 opacity-75 transition hover:bg-black/25 hover:opacity-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
