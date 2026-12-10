import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/shared/api-client/client';
import type {
  AppErrorEvent,
  AppNotificationEvent,
  AuditLogEntry,
  AuthSessionState,
  BookingTask,
  PaymentHandoff,
} from '@/shared/types';

const NOTIFICATION_TITLES: Record<string, string> = {
  TASK_CREATED: 'Task Scheduled',
  TASK_TRIGGERED: 'Task Triggered',
  DUAL_ACCOUNT_FIRE: 'Dual-Account Firing',
  SEATS_LOCKED: 'Seats Locked',
  HOLD_RELEASED: 'Seat Released',
  BACKUP_HOLD_AUTO_RELEASED: 'Other Hold Auto-Released',
  PAYMENT_SETTLED: 'Payment Confirmed!',
  SWITCHED_TO_CARD: 'Switched to SSLCommerz Card',
  RELOCK_NEXT: 'Re-Locked Next Best Seats',
  ACCOUNT_FAILOVER: 'Backup Account Failover',
  HOLD_EXPIRED: 'Seat Hold Expired',
  PRIMARY_LOCK_FAILED: 'Primary Lock Retry/Notice',
  BACKUP_LOCK_FAILED: 'Backup Account Notice',
};

export function useTasks(
  onAuthUpdated?: (auth: AuthSessionState) => void,
  onError?: (err: AppErrorEvent) => void,
  onNotify?: (notification: AppNotificationEvent) => void
) {
  const [tasks, setTasks] = useState<BookingTask[]>([]);
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [activeHandoff, setActiveHandoff] = useState<PaymentHandoff | null>(null);
  const [activeBackupHandoff, setActiveBackupHandoff] = useState<PaymentHandoff | null>(null);
  const [activeBackupReason, setActiveBackupReason] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [tRes, lRes] = await Promise.all([
        apiFetch<{ tasks: BookingTask[] }>('/api/tasks'),
        apiFetch<{ logs: AuditLogEntry[] }>('/api/audit-logs'),
      ]);
      setTasks(tRes.tasks);
      setLogs(lRes.logs);
      const heldWithHandoff = tRes.tasks.find((t) => t.status === 'held' && (t.handoff || t.backupHandoff));
      if (heldWithHandoff) {
        setActiveHandoff(heldWithHandoff.handoff ?? null);
        setActiveBackupHandoff(heldWithHandoff.backupHandoff ?? null);
        setActiveBackupReason(heldWithHandoff.backupStatusReason);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const es = new EventSource('/api/events');

    es.addEventListener('task_updated', (ev) => {
      try {
        const updated = JSON.parse((ev as MessageEvent).data) as BookingTask;
        setTasks((prev) => {
          const idx = prev.findIndex((t) => t.id === updated.id);
          if (idx === -1) return [updated, ...prev];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
        if (updated.handoff || updated.backupHandoff) {
          setActiveHandoff(updated.handoff ?? null);
          setActiveBackupHandoff(updated.backupHandoff ?? null);
          setActiveBackupReason(updated.backupStatusReason);
        } else if (updated.status === 'cancelled' || updated.status === 'completed') {
          setActiveHandoff((curr) => (curr?.taskId === updated.id ? null : curr));
          setActiveBackupHandoff((curr) => (curr?.taskId === updated.id ? null : curr));
        }
      } catch {
        // ignore parse errors
      }
    });

    es.addEventListener('task_deleted', (ev) => {
      try {
        const { id } = JSON.parse((ev as MessageEvent).data) as { id: string };
        setTasks((prev) => prev.filter((t) => t.id !== id));
      } catch {
        // ignore
      }
    });

    es.addEventListener('handoff_ready', (ev) => {
      try {
        const { handoff, backupHandoff } = JSON.parse((ev as MessageEvent).data) as {
          handoff?: PaymentHandoff;
          backupHandoff?: PaymentHandoff;
        };
        if (handoff) setActiveHandoff(handoff);
        if (backupHandoff !== undefined) setActiveBackupHandoff(backupHandoff ?? null);
      } catch {
        // ignore
      }
    });

    es.addEventListener('audit_log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as AuditLogEntry;
        setLogs((prev) => [entry, ...prev].slice(0, 120));
        const title = NOTIFICATION_TITLES[entry.action];
        if (title && onNotify) {
          onNotify({
            id: entry.id,
            level: entry.level,
            action: entry.action,
            title,
            message: entry.message,
            taskId: entry.taskId,
            timestamp: entry.createdAt,
          });
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('auth_updated', (ev) => {
      try {
        const auth = JSON.parse((ev as MessageEvent).data) as AuthSessionState;
        onAuthUpdated?.(auth);
      } catch {
        // ignore
      }
    });

    es.addEventListener('app_error', (ev) => {
      try {
        const errEv = JSON.parse((ev as MessageEvent).data) as AppErrorEvent;
        onError?.(errEv);
      } catch {
        // ignore
      }
    });

    return () => {
      es.close();
    };
  }, [onAuthUpdated, onError, onNotify]);

  const createTask = useCallback(async (payload: Partial<BookingTask>) => {
    const res = await apiFetch<{ task: BookingTask; telegramWarning?: string }>('/api/tasks', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)]);
    return res;
  }, []);

  const runTaskNow = useCallback(async (id: string) => {
    const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/run-now`, {
      method: 'POST',
      body: '{}',
    });
    setTasks((prev) => prev.map((t) => (t.id === id ? res.task : t)));
    if (res.task.handoff) setActiveHandoff(res.task.handoff);
    return res.task;
  }, []);

  const toggleTaskStatus = useCallback(async (id: string, status: 'paused' | 'scheduled') => {
    const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/status`, {
      method: 'POST',
      body: JSON.stringify({ status }),
    });
    setTasks((prev) => prev.map((t) => (t.id === id ? res.task : t)));
    return res.task;
  }, []);

  const releaseHold = useCallback(async (id: string, account?: 'primary' | 'backup') => {
    const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/release`, {
      method: 'POST',
      body: JSON.stringify(account ? { account } : {}),
    });
    setTasks((prev) => prev.map((t) => (t.id === id ? res.task : t)));
    setActiveHandoff((curr) => (curr?.taskId === id ? (res.task.handoff ?? null) : curr));
    setActiveBackupHandoff((curr) =>
      curr?.taskId === id ? (res.task.backupHandoff ?? null) : curr
    );
    return res.task;
  }, []);

  const switchToCard = useCallback(async (id: string, account?: 'primary' | 'backup') => {
    const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/switch-to-card`, {
      method: 'POST',
      body: JSON.stringify(account ? { account } : {}),
    });
    setTasks((prev) => prev.map((t) => (t.id === id ? res.task : t)));
    setActiveHandoff(res.task.handoff ?? null);
    setActiveBackupHandoff(res.task.backupHandoff ?? null);
    return res.task;
  }, []);

  const deleteTask = useCallback(async (id: string) => {
    await apiFetch<{ ok: boolean }>(`/api/tasks/${id}`, { method: 'DELETE' });
    setTasks((prev) => prev.filter((t) => t.id !== id));
  }, []);

  return {
    tasks,
    logs,
    loading,
    activeHandoff,
    activeBackupHandoff,
    activeBackupReason,
    setActiveHandoff,
    setActiveBackupHandoff,
    createTask,
    runTaskNow,
    toggleTaskStatus,
    releaseHold,
    switchToCard,
    deleteTask,
  };
}
