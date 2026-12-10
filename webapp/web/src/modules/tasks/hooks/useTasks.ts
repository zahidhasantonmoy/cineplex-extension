import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/shared/api-client/client';
import type {
  AppErrorEvent,
  AuditLogEntry,
  AuthSessionState,
  BookingTask,
  PaymentHandoff,
} from '@/shared/types';

export function useTasks(
  onAuthUpdated?: (auth: AuthSessionState) => void,
  onError?: (err: AppErrorEvent) => void
) {
  const [tasks, setTasks] = useState<BookingTask[]>([]);
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [activeHandoff, setActiveHandoff] = useState<PaymentHandoff | null>(null);
  const [loading, setLoading] = useState(true);

  const refresh = useCallback(async () => {
    try {
      const [tRes, lRes] = await Promise.all([
        apiFetch<{ tasks: BookingTask[] }>('/api/tasks'),
        apiFetch<{ logs: AuditLogEntry[] }>('/api/audit-logs'),
      ]);
      setTasks(tRes.tasks);
      setLogs(lRes.logs);
      const heldWithHandoff = tRes.tasks.find((t) => t.status === 'held' && t.handoff);
      if (heldWithHandoff?.handoff) {
        setActiveHandoff(heldWithHandoff.handoff);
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
        if (updated.handoff) {
          setActiveHandoff(updated.handoff);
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
        const { handoff } = JSON.parse((ev as MessageEvent).data) as { handoff: PaymentHandoff };
        if (handoff) setActiveHandoff(handoff);
      } catch {
        // ignore
      }
    });

    es.addEventListener('audit_log', (ev) => {
      try {
        const entry = JSON.parse((ev as MessageEvent).data) as AuditLogEntry;
        setLogs((prev) => [entry, ...prev].slice(0, 120));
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
  }, [onAuthUpdated, onError]);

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

  const releaseHold = useCallback(async (id: string) => {
    const res = await apiFetch<{ task: BookingTask }>(`/api/tasks/${id}/release`, {
      method: 'POST',
      body: '{}',
    });
    setTasks((prev) => prev.map((t) => (t.id === id ? res.task : t)));
    setActiveHandoff((curr) => (curr?.taskId === id ? null : curr));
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
    setActiveHandoff,
    createTask,
    runTaskNow,
    toggleTaskStatus,
    releaseHold,
    deleteTask,
  };
}
