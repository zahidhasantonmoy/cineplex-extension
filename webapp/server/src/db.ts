import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AuditLogEntry,
  AuthSessionState,
  BookingTask,
  DefaultBookingPreferences,
  PaymentHandoff,
} from './core/types.js';

export interface StoredSettings {
  kcSessionCookie: string;
  manualAccessToken: string;
  backupKcSessionCookie: string;
  backupAuthState: AuthSessionState;
  telegramBotToken: string;
  telegramChatId: string;
  telegramFromEnv: boolean;
  authState: AuthSessionState;
  defaults: DefaultBookingPreferences;
}

const DEFAULT_AUTH_STATE: AuthSessionState = {
  authenticated: false,
  mode: 'none',
};

export const DEFAULT_BOOKING_PREFS: DefaultBookingPreferences = {
  venueId: '',
  backupVenueIds: [],
  phone: '',
  paymentMethod: 'sslcommerz-banglaqr',
  seatCount: 2,
  zone: 'middle',
  cascadeFallback: true,
  fallbackToAnyCategory: true,
  autoSyncSec: 10,
};

export class AppDatabase {
  private readonly db: DatabaseSync;

  constructor(dataDir: string = process.env.DATA_DIR ?? './data') {
    mkdirSync(dataDir, { recursive: true });
    const dbPath = join(dataDir, 'autobooker.sqlite');
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        payloadJson TEXT NOT NULL,
        scheduledAt TEXT NOT NULL,
        preNotifySent INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        statusReason TEXT NOT NULL DEFAULT '',
        handoffJson TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        taskId TEXT,
        level TEXT NOT NULL,
        action TEXT NOT NULL,
        message TEXT NOT NULL,
        createdAt TEXT NOT NULL
      );
    `);
  }

  private getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  private setSetting(key: string, value: string): void {
    this.db
      .prepare(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
      )
      .run(key, value);
  }

  getSettings(): StoredSettings {
    const rawAuth = this.getSetting('authState');
    let authState = DEFAULT_AUTH_STATE;
    if (rawAuth) {
      try {
        authState = JSON.parse(rawAuth) as AuthSessionState;
      } catch {
        authState = DEFAULT_AUTH_STATE;
      }
    }
    const rawDefaults = this.getSetting('defaults');
    let defaults = DEFAULT_BOOKING_PREFS;
    if (rawDefaults) {
      try {
        defaults = { ...DEFAULT_BOOKING_PREFS, ...(JSON.parse(rawDefaults) as Partial<DefaultBookingPreferences>) };
      } catch {
        defaults = DEFAULT_BOOKING_PREFS;
      }
    }
    const rawBackupAuth = this.getSetting('backupAuthState');
    let backupAuthState = DEFAULT_AUTH_STATE;
    if (rawBackupAuth) {
      try {
        backupAuthState = JSON.parse(rawBackupAuth) as AuthSessionState;
      } catch {
        backupAuthState = DEFAULT_AUTH_STATE;
      }
    }
    const envBot = process.env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
    const envChat = process.env.TELEGRAM_CHAT_ID?.trim() ?? '';
    const envKc = process.env.KC_SESSION_COOKIE?.trim() ?? '';
    const envBackupKc = process.env.BACKUP_KC_SESSION_COOKIE?.trim() ?? '';
    const telegramFromEnv = Boolean(envBot && envChat);
    return {
      kcSessionCookie: this.getSetting('kcSessionCookie')?.trim() || envKc,
      manualAccessToken: this.getSetting('manualAccessToken')?.trim() || '',
      backupKcSessionCookie: this.getSetting('backupKcSessionCookie')?.trim() || envBackupKc,
      backupAuthState,
      telegramBotToken: envBot || this.getSetting('telegramBotToken') || '',
      telegramChatId: envChat || this.getSetting('telegramChatId') || '',
      telegramFromEnv,
      authState,
      defaults,
    };
  }

  updateSettings(patch: Partial<StoredSettings>): StoredSettings {
    if (patch.kcSessionCookie !== undefined) {
      this.setSetting('kcSessionCookie', patch.kcSessionCookie);
    }
    if (patch.manualAccessToken !== undefined) {
      this.setSetting('manualAccessToken', patch.manualAccessToken);
    }
    if (patch.backupKcSessionCookie !== undefined) {
      this.setSetting('backupKcSessionCookie', patch.backupKcSessionCookie);
    }
    if (patch.backupAuthState !== undefined) {
      this.setSetting('backupAuthState', JSON.stringify(patch.backupAuthState));
    }
    if (patch.telegramBotToken !== undefined) {
      this.setSetting('telegramBotToken', patch.telegramBotToken);
    }
    if (patch.telegramChatId !== undefined) {
      this.setSetting('telegramChatId', patch.telegramChatId);
    }
    if (patch.authState !== undefined) {
      this.setSetting('authState', JSON.stringify(patch.authState));
    }
    if (patch.defaults !== undefined) {
      this.setSetting('defaults', JSON.stringify(patch.defaults));
    }
    return this.getSettings();
  }

  private rowToTask(row: Record<string, unknown>): BookingTask {
    const payload = JSON.parse(String(row.payloadJson)) as Omit<
      BookingTask,
      'id' | 'label' | 'scheduledAt' | 'preNotifySent' | 'status' | 'statusReason' | 'handoff' | 'createdAt' | 'updatedAt'
    >;
    let handoff: PaymentHandoff | undefined;
    if (typeof row.handoffJson === 'string' && row.handoffJson.length > 0) {
      try {
        handoff = JSON.parse(row.handoffJson) as PaymentHandoff;
      } catch {
        handoff = undefined;
      }
    }
    return {
      ...payload,
      id: String(row.id),
      label: String(row.label),
      scheduledAt: String(row.scheduledAt),
      preNotifySent: Number(row.preNotifySent) === 1,
      status: String(row.status) as BookingTask['status'],
      statusReason: String(row.statusReason ?? ''),
      handoff,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    };
  }

  listTasks(): BookingTask[] {
    const rows = this.db
      .prepare('SELECT * FROM tasks ORDER BY createdAt DESC')
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.rowToTask(r));
  }

  getTask(id: string): BookingTask | null {
    const row = this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.rowToTask(row) : null;
  }

  saveTask(task: BookingTask): BookingTask {
    const {
      id,
      label,
      scheduledAt,
      preNotifySent,
      status,
      statusReason,
      handoff,
      createdAt,
      updatedAt,
      ...rest
    } = task;

    this.db
      .prepare(
        `INSERT INTO tasks (id, label, payloadJson, scheduledAt, preNotifySent, status, statusReason, handoffJson, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           payloadJson = excluded.payloadJson,
           scheduledAt = excluded.scheduledAt,
           preNotifySent = excluded.preNotifySent,
           status = excluded.status,
           statusReason = excluded.statusReason,
           handoffJson = excluded.handoffJson,
           updatedAt = excluded.updatedAt`
      )
      .run(
        id,
        label,
        JSON.stringify(rest),
        scheduledAt,
        preNotifySent ? 1 : 0,
        status,
        statusReason,
        handoff ? JSON.stringify(handoff) : null,
        createdAt,
        updatedAt
      );
    return task;
  }

  deleteTask(id: string): boolean {
    const info = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
    return info.changes > 0;
  }

  addAuditLog(entry: AuditLogEntry): AuditLogEntry {
    this.db
      .prepare(
        'INSERT INTO audit_logs (id, taskId, level, action, message, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        entry.id,
        entry.taskId ?? null,
        entry.level,
        entry.action,
        entry.message,
        entry.createdAt
      );

    // Keep latest 300 logs
    this.db.exec(`
      DELETE FROM audit_logs WHERE id NOT IN (
        SELECT id FROM audit_logs ORDER BY createdAt DESC LIMIT 300
      );
    `);
    return entry;
  }

  listAuditLogs(limit = 100): AuditLogEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY createdAt DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => ({
      id: String(r.id),
      taskId: r.taskId ? String(r.taskId) : undefined,
      level: String(r.level) as AuditLogEntry['level'],
      action: String(r.action),
      message: String(r.message),
      createdAt: String(r.createdAt),
    }));
  }

  close(): void {
    this.db.close();
  }
}
