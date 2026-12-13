import { Terminal } from 'lucide-react';
import type { AuditLogEntry } from '@/shared/types';

interface AuditLogPanelProps {
  logs: AuditLogEntry[];
}

const LEVEL_COLORS: Record<AuditLogEntry['level'], string> = {
  info: 'text-zinc-300',
  success: 'text-emerald-300',
  warn: 'text-amber-300',
  error: 'text-rose-300',
};

export function AuditLogPanel({ logs }: AuditLogPanelProps) {
  return (
    <section className="space-y-2 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
      <div className="flex items-center gap-2">
        <Terminal className="h-4 w-4 text-amber-400" />
        <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
          Live Worker Log
        </h2>
      </div>
      <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950 p-2.5 font-mono text-[11px]">
        {logs.length === 0 ? (
          <p className="text-zinc-500">Waiting for worker activity...</p>
        ) : (
          logs.map((entry) => (
            <div key={entry.id} className="flex items-start gap-2 leading-snug">
              <span className="shrink-0 text-zinc-600">
                {new Date(entry.createdAt).toLocaleTimeString([], {
                  hour: '2-digit',
                  minute: '2-digit',
                  second: '2-digit',
                })}
              </span>
              <span className={`shrink-0 font-bold ${LEVEL_COLORS[entry.level]}`}>
                [{entry.action}]
              </span>
              <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere] text-zinc-300">
                {entry.message}
              </span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
