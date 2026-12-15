import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import QRCode from 'qrcode';
import { selectOptimalSeats } from './core/seatSelector.js';
import { formatShowTime12h } from './core/timeUtils.js';
import type { AppSettings, AuthSessionState, BookingTask, DefaultBookingPreferences, PaymentHandoff } from './core/types.js';
import { formatBdt, isValidBdPhone, isValidPaymentMethod, isValidUuid } from './core/validators.js';
import { AppDatabase } from './db.js';
import {
  clearSessionCookie,
  getAppCredentials,
  getSessionFromRequest,
  setSessionCookie,
  signAppSessionToken,
  verifyAppLogin,
} from './services/appAuth.js';
import { startInteractiveBrowserLogin } from './services/browserAuth.js';
import {
  cancelPaymentIntent,
  extendLock,
  fetchActiveMovies,
  fetchBanglaQrPayload,
  fetchHalls,
  fetchSeatMap,
  fetchShowAvailability,
  fetchShows,
  fetchVenues,
  getKiCholeClock,
  initiateCheckoutPayment,
  lockSeats,
  releaseSeats,
  switchBanglaQrToCard,
  verifyAndExchangeSession,
} from './services/cineplexClient.js';
import { centralizedFetch } from './network/fetch-client.js';
import {
  setBrowserTransportProvider,
  setExtraCookieProvider,
  setPrimaryFetchProvider,
} from './network/api-client.js';
import { EventsHub } from './services/eventsHub.js';
import { ObscuraManager } from './services/obscuraManager.js';
import { TaskScheduler } from './services/scheduler.js';
import { sendTelegramMessage, sendTelegramQrPhoto } from './services/telegram.js';
import { TelegramBotController } from './services/telegramBot.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, '../../.env');
if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile(envPath);
  } catch {
    // ignore malformed or unreadable .env
  }
}

const PORT = Number.parseInt(process.env.PORT ?? '4100', 10);
const HOST = process.env.HOST ?? '0.0.0.0';
const APP_PUBLIC_URL = (process.env.APP_PUBLIC_URL?.trim() || `http://localhost:${PORT}`).replace(/\/+$/, '');

function maskSecret(val: string): string {
  const s = val.trim();
  if (!s) return '';
  if (s.length <= 8) return '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function buildPublicSettings(db: AppDatabase): AppSettings {
  const s = db.getSettings();
  return {
    hasKcSessionCookie: s.kcSessionCookie.trim().length > 0,
    hasManualAccessToken: s.manualAccessToken.trim().length > 0,
    hasBackupKcSessionCookie: s.backupKcSessionCookie.trim().length > 0,
    backupAuth: s.backupAuthState,
    telegramBotTokenMasked: maskSecret(s.telegramBotToken),
    telegramChatId: s.telegramChatId,
    telegramConfigured: Boolean(s.telegramBotToken.trim() && s.telegramChatId.trim()),
    telegramFromEnv: s.telegramFromEnv,
    appPublicUrl: APP_PUBLIC_URL,
    appPublicUrlIsHttps: APP_PUBLIC_URL.startsWith('https://'),
    auth: s.authState,
    defaults: s.defaults,
  };
}

async function main(): Promise<void> {
  const app = Fastify({ logger: false });
  await app.register(cors, { origin: true, credentials: true });

  const db = new AppDatabase(process.env.DATA_DIR ?? resolve(__dirname, '../../data'));
  const events = new EventsHub();
  const obscuraManager = new ObscuraManager({
    db,
    emit: (event, data) => events.broadcast(event, data),
  });
  setExtraCookieProvider(() => obscuraManager.getExtraCookieHeader());
  setBrowserTransportProvider(() => obscuraManager.getBrowserTransport());
  setPrimaryFetchProvider(() => Promise.resolve(obscuraManager.getPrimaryFetch()));
  const scheduler = new TaskScheduler(db, events, 5_000, APP_PUBLIC_URL, obscuraManager);
  const telegramBot = new TelegramBotController(db, events, APP_PUBLIC_URL);

  const emitError = (source: string, code: string, error: string, detail: string) => {
    events.broadcast('app_error', {
      id: randomUUID(),
      source,
      code,
      error,
      detail,
      timestamp: new Date().toISOString(),
    });
  };

  // Global error handler — always explain why an error happened
  app.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number; status?: number }).statusCode ??
      (err as { status?: number }).status ??
      500;
    const code = (err as { code?: string }).code ?? 'INTERNAL_ERROR';
    const detail = err instanceof Error ? err.message : 'Unexpected server error';
    const message = `${req.method} ${req.url} failed (${status})`;

    const logEntry = db.addAuditLog({
      id: randomUUID(),
      level: 'error',
      action: code,
      message: `${message}: ${detail}`,
      createdAt: new Date().toISOString(),
    });
    events.broadcast('audit_log', logEntry);
    // Avoid double-reporting GET /api/catalog/* errors (the client handles them directly via reportClientError)
    if (!(req.method === 'GET' && req.url.startsWith('/api/catalog/'))) {
      emitError('api', code, message, detail);
    }

    return reply.code(status).send({
      error: message,
      detail,
      code,
      source: 'api',
      timestamp: new Date().toISOString(),
    });
  });

  // App Login Gate Middleware
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (req.url === '/api/health' || req.url.startsWith('/api/app-auth/')) return;

    const session = getSessionFromRequest(req);
    if (!session.valid) {
      return reply.code(401).send({
        error: 'App login required',
        detail: 'Your web dashboard session has expired or you are not signed in. Please log in with your .env credentials.',
        code: 'APP_LOGIN_REQUIRED',
        source: 'app-auth',
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.get('/api/health', async () => ({
    ok: true,
    service: 'star-cineplex-vps-autobooker',
    now: new Date().toISOString(),
  }));

  // --- App Login Routes (.env credentials) ---
  app.get('/api/app-auth/me', async (req) => {
    const session = getSessionFromRequest(req);
    const { usingDefault } = getAppCredentials();
    return {
      authenticated: session.valid,
      username: session.username,
      usingDefaultCredentials: usingDefault,
    };
  });

  app.post<{ Body: { username?: string; password?: string } }>(
    '/api/app-auth/login',
    async (req, reply) => {
      const username = req.body?.username ?? '';
      const password = req.body?.password ?? '';
      if (!username.trim() || !password) {
        return reply.code(400).send({
          error: 'Missing credentials',
          detail: 'Enter both username and password configured in .env.',
          code: 'INVALID_INPUT',
        });
      }
      if (!verifyAppLogin(username, password)) {
        return reply.code(401).send({
          error: 'Invalid username or password',
          detail: 'Credentials did not match APP_USERNAME / APP_PASSWORD in .env.',
          code: 'BAD_CREDENTIALS',
        });
      }
      const token = signAppSessionToken(username.trim());
      setSessionCookie(reply, token);
      return { ok: true, username: username.trim() };
    }
  );

  app.post('/api/app-auth/logout', async (_req, reply) => {
    clearSessionCookie(reply);
    return { ok: true };
  });

  // --- Catalog Proxy ---
  app.get('/api/server-time', async () => getKiCholeClock());

  app.get('/api/catalog/bootstrap', async () => {
    const [venues, halls, movies, shows] = await Promise.all([
      fetchVenues(),
      fetchHalls(),
      fetchActiveMovies(),
      fetchShows(),
    ]);
    return { venues, halls, movies, shows, clock: getKiCholeClock() };
  });

  app.get<{ Querystring: { movieId?: string; venueId?: string } }>(
    '/api/catalog/shows',
    async (req) => {
      const shows = await fetchShows({
        movieId: req.query.movieId,
        venueId: req.query.venueId,
      });
      return { shows };
    }
  );

  app.get<{ Params: { showId: string } }>(
    '/api/catalog/shows/:showId/availability',
    async (req, reply) => {
      if (!isValidUuid(req.params.showId)) {
        return reply.code(400).send({
          error: 'Invalid showId UUID',
          detail: `Received "${req.params.showId}", expected a valid UUID.`,
          code: 'INVALID_SHOW_ID',
        });
      }
      const { availability } = await fetchShowAvailability(req.params.showId);
      return availability;
    }
  );

  app.get<{ Params: { seatMapId: string } }>(
    '/api/catalog/seat-maps/:seatMapId',
    async (req, reply) => {
      if (!isValidUuid(req.params.seatMapId)) {
        return reply.code(400).send({
          error: 'Invalid seatMapId UUID',
          detail: `Received "${req.params.seatMapId}", expected a valid UUID.`,
          code: 'INVALID_SEAT_MAP_ID',
        });
      }
      return fetchSeatMap(req.params.seatMapId);
    }
  );

  app.get('/api/readiness', async () => {
    const s = db.getSettings();
    const t0 = Date.now();
    const [session, showsRes] = await Promise.all([
      verifyAndExchangeSession({
        kcSessionCookie: s.kcSessionCookie,
        manualAccessToken: s.manualAccessToken,
      }).catch((): { authState: AuthSessionState } => ({
        authState: { authenticated: false, mode: 'none', error: 'Auth check failed', lastCheckedAt: new Date().toISOString() },
      })),
      fetchShows().catch(() => null),
    ]);
    const apiLatencyMs = Date.now() - t0;

    db.updateSettings({ authState: session.authState });
    events.broadcast('auth_updated', session.authState);

    const items = [
      {
        id: 'sc-auth',
        label: 'Star Cineplex Session',
        ok: Boolean(session.authState.authenticated),
        detail: session.authState.authenticated
          ? `Active (${session.authState.user?.email ?? session.authState.mode})`
          : session.authState.error ?? 'Missing or expired — sign in via Settings',
      },
      {
        id: 'kc-cookie',
        label: 'Auto-Checkout Cookie (__Host-kc_session)',
        ok: Boolean(s.kcSessionCookie.trim()),
        detail: s.kcSessionCookie.trim()
          ? 'Present (Bangla QR & SSLCommerz link auto-generation enabled)'
          : 'Missing — needed to auto-generate QR / SSLCommerz link',
      },
      {
        id: 'telegram',
        label: 'Telegram Alerts & Bot Commands',
        ok: Boolean(s.telegramBotToken.trim() && s.telegramChatId.trim()),
        detail:
          s.telegramBotToken.trim() && s.telegramChatId.trim()
            ? 'Configured (.env) · /status /readiness /release /pause /resume active'
            : 'Not configured — add TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID in webapp/.env',
      },
      {
        id: 'kichole-api',
        label: 'Ki Chole Live API',
        ok: Array.isArray(showsRes),
        detail: Array.isArray(showsRes)
          ? `Reachable (${showsRes.length} live shows · ${apiLatencyMs}ms)`
          : 'Unreachable — check server internet connection',
      },
      {
        id: 'public-url',
        label: 'Public HTTPS URL (Telegram Buttons)',
        ok: APP_PUBLIC_URL.startsWith('https://'),
        detail: APP_PUBLIC_URL.startsWith('https://')
          ? `${APP_PUBLIC_URL} (inline buttons enabled)`
          : `${APP_PUBLIC_URL} (localhost: links appear in text; use HTTPS domain for tappable inline buttons)`,
      },
    ];

    return {
      ok: items.filter((i) => i.id !== 'public-url').every((i) => i.ok),
      apiLatencyMs,
      checkedAt: new Date().toISOString(),
      items,
    };
  });

  app.post('/api/system/benchmark', async () => {
    const samples: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      await centralizedFetch('https://api.kichole.com/catalog/api/venues', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        retries: 1,
        timeoutMs: 8_000,
      }).catch(() => null);
      samples.push(Math.max(1, Date.now() - t0));
    }
    const minMs = Math.min(...samples);
    const maxMs = Math.max(...samples);
    const avgMs = Math.round(samples.reduce((a, b) => a + b, 0) / samples.length);
    const jitterMs = Math.max(0, maxMs - minMs);
    const recommendedLeadMs = Math.max(
      100,
      Math.min(1500, Math.round(avgMs / 2 + jitterMs + 80))
    );
    return {
      samples,
      minMs,
      avgMs,
      maxMs,
      jitterMs,
      recommendedLeadMs,
      checkedAt: new Date().toISOString(),
    };
  });

  // --- Settings & Star Cineplex Session Token ---
  app.get('/api/settings', async () => buildPublicSettings(db));

  app.post<{
    Body: {
      kcSessionCookie?: string;
      manualAccessToken?: string;
      clearAuth?: boolean;
    };
  }>('/api/auth/session', async (req) => {
    if (req.body?.clearAuth) {
      const cleared = db.updateSettings({
        kcSessionCookie: '',
        manualAccessToken: '',
        authState: { authenticated: false, mode: 'none', lastCheckedAt: new Date().toISOString() },
      });
      events.broadcast('auth_updated', cleared.authState);
      return buildPublicSettings(db);
    }

    const current = db.getSettings();
    const nextCookie =
      req.body?.kcSessionCookie !== undefined ? req.body.kcSessionCookie.trim() : current.kcSessionCookie;
    const nextBearer =
      req.body?.manualAccessToken !== undefined
        ? req.body.manualAccessToken.trim()
        : current.manualAccessToken;

    const { authState } = await verifyAndExchangeSession({
      kcSessionCookie: nextCookie,
      manualAccessToken: nextBearer,
    });

    db.updateSettings({
      kcSessionCookie: nextCookie,
      manualAccessToken: nextBearer,
      authState,
    });

    const logEntry = db.addAuditLog({
      id: randomUUID(),
      level: authState.authenticated ? 'success' : 'warn',
      action: 'AUTH_UPDATE',
      message: authState.authenticated
        ? `Session verified (${authState.user?.email ?? authState.mode})`
        : authState.error ?? 'Session verification failed',
      createdAt: new Date().toISOString(),
    });
    events.broadcast('audit_log', logEntry);
    events.broadcast('auth_updated', authState);

    return buildPublicSettings(db);
  });

  app.post<{ Body: { backupKcSessionCookie?: string; clearBackupAuth?: boolean } }>(
    '/api/auth/backup-session',
    async (req) => {
      if (req.body?.clearBackupAuth) {
        db.updateSettings({
          backupKcSessionCookie: '',
          backupAuthState: { authenticated: false, mode: 'none', lastCheckedAt: new Date().toISOString() },
        });
        return buildPublicSettings(db);
      }
      const nextCookie = (req.body?.backupKcSessionCookie ?? '').trim();
      const { authState } = await verifyAndExchangeSession({ kcSessionCookie: nextCookie });
      db.updateSettings({
        backupKcSessionCookie: nextCookie,
        backupAuthState: authState,
      });
      const logEntry = db.addAuditLog({
        id: randomUUID(),
        level: authState.authenticated ? 'success' : 'warn',
        action: 'BACKUP_AUTH_UPDATE',
        message: authState.authenticated
          ? `Backup failover account verified (${authState.user?.email ?? 'cookie'})`
          : authState.error ?? 'Backup account verification failed',
        createdAt: new Date().toISOString(),
      });
      events.broadcast('audit_log', logEntry);
      return buildPublicSettings(db);
    }
  );

  app.post('/api/auth/browser-login', async (_req, reply) => {
    const result = await startInteractiveBrowserLogin(
      async (kcSessionCookie) => {
        const { authState } = await verifyAndExchangeSession({ kcSessionCookie });
        db.updateSettings({ kcSessionCookie, authState });
        const logEntry = db.addAuditLog({
          id: randomUUID(),
          level: authState.authenticated ? 'success' : 'warn',
          action: 'AUTH_BROWSER_CAPTURED',
          message: authState.authenticated
            ? `Captured __Host-kc_session via browser sign-in (${authState.user?.email ?? 'authenticated'})`
            : authState.error ?? 'Captured cookie could not be verified',
          createdAt: new Date().toISOString(),
        });
        events.broadcast('audit_log', logEntry);
        events.broadcast('auth_updated', authState);
      },
      (errMsg) => {
        const logEntry = db.addAuditLog({
          id: randomUUID(),
          level: 'warn',
          action: 'AUTH_BROWSER_FAILED',
          message: errMsg,
          createdAt: new Date().toISOString(),
        });
        events.broadcast('audit_log', logEntry);
        emitError('auth', 'BROWSER_LOGIN_FAILED', 'Browser Sign-In did not complete', errMsg);
      },
      { obscuraManager }
    );

    if (!result.started) {
      emitError('auth', 'BROWSER_LOGIN_UNAVAILABLE', 'Cannot start browser sign-in', result.error ?? 'Unavailable');
      return reply.code(400).send({
        ok: false,
        error: 'Cannot start browser sign-in',
        detail: result.error,
        code: 'BROWSER_LOGIN_UNAVAILABLE',
      });
    }

    return {
      ok: true,
      message: 'Browser window opened. Sign in on Star Cineplex — your 30-day session cookie will be captured automatically.',
    };
  });

  app.post<{ Body: Partial<DefaultBookingPreferences> }>('/api/settings/defaults', async (req) => {
    const current = db.getSettings();
    const b = req.body ?? {};
    const nextDefaults: DefaultBookingPreferences = {
      ...current.defaults,
      ...(b.venueId !== undefined ? { venueId: b.venueId } : {}),
      ...(Array.isArray(b.backupVenueIds) ? { backupVenueIds: b.backupVenueIds } : {}),
      ...(b.phone !== undefined ? { phone: b.phone.trim() } : {}),
      ...(isValidPaymentMethod(b.paymentMethod) ? { paymentMethod: b.paymentMethod } : {}),
      ...(b.seatCount !== undefined
        ? { seatCount: Math.max(1, Math.min(10, Number(b.seatCount) || 2)) }
        : {}),
      ...(b.zone !== undefined ? { zone: b.zone } : {}),
      ...(b.cascadeFallback !== undefined ? { cascadeFallback: Boolean(b.cascadeFallback) } : {}),
      ...(b.fallbackToAnyCategory !== undefined
        ? { fallbackToAnyCategory: Boolean(b.fallbackToAnyCategory) }
        : {}),
      ...(b.autoSyncSec !== undefined
        ? { autoSyncSec: Math.max(5, Math.min(120, Number(b.autoSyncSec) || 10)) }
        : {}),
    };
    db.updateSettings({ defaults: nextDefaults });
    return buildPublicSettings(db);
  });

  app.post('/api/settings/telegram/test', async (_req, reply) => {
    const s = db.getSettings();
    if (!s.telegramBotToken.trim() || !s.telegramChatId.trim()) {
      const detail =
        'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing in webapp/.env. Add both variables and restart the server.';
      emitError('telegram', 'TELEGRAM_NOT_CONFIGURED', 'Telegram secrets missing in .env', detail);
      return reply.code(400).send({
        ok: false,
        error: 'Telegram secrets missing in .env',
        detail,
        code: 'TELEGRAM_NOT_CONFIGURED',
      });
    }
    const res = await sendTelegramMessage(
      s.telegramBotToken,
      s.telegramChatId,
      `✅ <b>Star Cineplex VPS Auto-Booker</b>\nTelegram connection verified from .env! You will receive task creation, T-5m, and QR/payment alerts here.`
    );
    if (!res.ok) {
      emitError('telegram', 'TELEGRAM_SEND_FAILED', 'Telegram test alert failed', res.error ?? 'Unknown error');
      return reply.code(400).send({
        ok: false,
        error: 'Telegram test alert failed',
        detail: res.error,
        code: 'TELEGRAM_SEND_FAILED',
      });
    }
    return { ok: true };
  });

  // --- Tasks CRUD & Execution ---
  app.get('/api/tasks', async () => ({ tasks: db.listTasks() }));

  app.get<{ Params: { id: string } }>('/api/tasks/:id', async (req, reply) => {
    const task = db.getTask(req.params.id);
    if (!task) {
      return reply.code(404).send({
        error: 'Task not found',
        detail: `No task exists with ID ${req.params.id}.`,
        code: 'TASK_NOT_FOUND',
      });
    }
    const logs = db.listAuditLogs(200).filter((l) => l.taskId === task.id);
    return { task, logs };
  });

  app.post<{ Body: Partial<BookingTask> }>('/api/tasks', async (req, reply) => {
    const b = req.body ?? {};
    const phone = typeof b.phone === 'string' ? b.phone.trim() : '';
    if (phone && !isValidBdPhone(phone)) {
      return reply.code(400).send({
        error: 'Invalid BD phone number',
        detail: 'Phone must match 01[3-9]XXXXXXXX (11 digits) or be left blank.',
        code: 'INVALID_PHONE',
      });
    }
    const requestedStatus = b.status ?? 'scheduled';
    const rawScheduledAt = typeof b.scheduledAt === 'string' ? b.scheduledAt.trim() : '';
    if (requestedStatus === 'scheduled') {
      const parsedMs = rawScheduledAt ? Date.parse(rawScheduledAt) : Number.NaN;
      if (!rawScheduledAt || Number.isNaN(parsedMs) || parsedMs <= Date.now() + 10_000) {
        return reply.code(400).send({
          error: 'Future schedule time required',
          detail:
            'Pick a Start At date & time at least 15 seconds in the future, or switch to Book Now (Instant).',
          code: 'INVALID_SCHEDULE_TIME',
        });
      }
    }
    const paymentMethod = isValidPaymentMethod(b.paymentMethod)
      ? b.paymentMethod
      : 'sslcommerz-banglaqr';

    const now = new Date().toISOString();
    const task: BookingTask = {
      id: b.id && typeof b.id === 'string' ? b.id : randomUUID(),
      label: (b.label ?? 'Movie Booking Task').trim() || 'Movie Booking Task',
      venueId: b.venueId ?? '',
      backupVenueIds: Array.isArray(b.backupVenueIds) ? b.backupVenueIds : [],
      movieId: b.movieId ?? '',
      titleKeyword: (b.titleKeyword ?? '').trim(),
      date: b.date ?? '',
      dateMode: b.dateMode ?? 'exact',
      timeWindow: b.timeWindow ?? 'any',
      timeRangeStart: b.timeRangeStart ?? '14:00',
      timeRangeEnd: b.timeRangeEnd ?? '21:00',
      preferredFormat: b.preferredFormat ?? 'any',
      formatPriority: Array.isArray(b.formatPriority) ? b.formatPriority : undefined,
      hallFilter: b.hallFilter ?? '',
      category: b.category ?? 'any',
      seatCount: Math.max(1, Math.min(10, Number(b.seatCount ?? 2))),
      zone: b.zone ?? 'middle',
      manualSeatIds: Array.isArray(b.manualSeatIds) && b.manualSeatIds.length > 0 ? b.manualSeatIds : undefined,
      secondarySeatIds:
        Array.isArray(b.secondarySeatIds) && b.secondarySeatIds.length > 0
          ? b.secondarySeatIds
          : undefined,
      useBackupDualFire: Boolean(b.useBackupDualFire),
      backupFireDelayMs: Math.max(0, Math.min(5000, Number(b.backupFireDelayMs ?? 150))),
      allowNonContiguous: Boolean(b.allowNonContiguous),
      fallbackToAnyCategory: b.fallbackToAnyCategory ?? true,
      cascadeFallback: b.cascadeFallback ?? true,
      maxTotalPaisa: Math.max(0, Number(b.maxTotalPaisa ?? 0)),
      phone,
      paymentMethod,
      scheduledAt: b.scheduledAt ?? '',
      preFireLeadMs: Math.max(0, Math.min(3000, Math.round(Number(b.preFireLeadMs ?? 350)))),
      preNotifySent: false,
      status: b.status ?? 'scheduled',
      statusReason: b.scheduledAt
        ? `Scheduled for ${new Date(b.scheduledAt).toLocaleString()}`
        : 'Waiting to run...',
      createdAt: now,
      updatedAt: now,
    };

    db.saveTask(task);
    events.broadcast('task_updated', task);

    const slotDesc =
      task.timeWindow === 'custom'
        ? `${formatShowTime12h(task.timeRangeStart)} – ${formatShowTime12h(task.timeRangeEnd)}`
        : task.timeWindow.toUpperCase();

    const entry = db.addAuditLog({
      id: randomUUID(),
      taskId: task.id,
      level: 'info',
      action: 'TASK_CREATED',
      message: `Task "${task.label}" created (${slotDesc}).`,
      createdAt: now,
    });
    events.broadcast('audit_log', entry);

    // Send Telegram notification on task creation
    const s = db.getSettings();
    let telegramWarning: string | undefined;
    const taskPageUrl = `${APP_PUBLIC_URL}/tasks/${task.id}`;
    const liveSiteUrl = 'https://starcineplex.com/showtimes';
    if (s.telegramBotToken.trim() && s.telegramChatId.trim()) {
      const msg =
        `🆕 <b>New Booking Task Created</b>\n` +
        `• Task: <b>${task.label}</b>\n` +
        `• Date: ${task.date || task.dateMode} · Slot: ${slotDesc}\n` +
        `• Seats: ${task.seatCount} (${task.zone})\n` +
        `• Start: ${task.scheduledAt ? new Date(task.scheduledAt).toLocaleString() : 'Immediate'}\n` +
        `• Task Page: ${taskPageUrl}\n` +
        `• Live Site: ${liveSiteUrl}`;
      const tgRes = await sendTelegramMessage(s.telegramBotToken, s.telegramChatId, msg, [
        { label: 'Open Task Page', url: taskPageUrl },
        { label: 'Star Cineplex Live', url: liveSiteUrl },
      ]);
      if (!tgRes.ok) {
        telegramWarning = `Task created, but Telegram notification failed: ${tgRes.error}`;
        emitError('telegram', 'TELEGRAM_CREATE_NOTIFY_FAIL', 'Task creation Telegram alert failed', tgRes.error ?? 'Unknown error');
      }
    } else {
      telegramWarning = 'Task created, but Telegram is not configured in webapp/.env (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).';
    }

    return { task, telegramWarning };
  });

  app.post<{ Params: { id: string } }>('/api/tasks/:id/run-now', async (req, reply) => {
    const task = await scheduler.runTaskNow(req.params.id);
    if (!task) {
      return reply.code(404).send({
        error: 'Task not found',
        detail: `No task exists with ID ${req.params.id}.`,
        code: 'TASK_NOT_FOUND',
      });
    }
    return { task };
  });

  app.post<{ Params: { id: string }; Body: { status: 'paused' | 'scheduled' } }>(
    '/api/tasks/:id/status',
    async (req, reply) => {
      const task = db.getTask(req.params.id);
      if (!task) {
        return reply.code(404).send({
          error: 'Task not found',
          detail: `No task exists with ID ${req.params.id}.`,
          code: 'TASK_NOT_FOUND',
        });
      }
      const nextStatus = req.body?.status === 'paused' ? 'paused' : 'scheduled';
      const updated: BookingTask = {
        ...task,
        status: nextStatus,
        statusReason: nextStatus === 'paused' ? 'Paused by user' : 'Resumed by user',
        updatedAt: new Date().toISOString(),
      };
      db.saveTask(updated);
      events.broadcast('task_updated', updated);
      return { task: updated };
    }
  );

  app.post<{ Params: { id: string }; Body?: { account?: 'primary' | 'backup' | 'all' } }>(
    '/api/tasks/:id/release',
    async (req, reply) => {
      const task = db.getTask(req.params.id);
      if (!task) {
        return reply.code(404).send({
          error: 'Task not found',
          detail: `No task exists with ID ${req.params.id}.`,
          code: 'TASK_NOT_FOUND',
        });
      }

      const targetAccount = req.body?.account ?? 'all';
      const s = db.getSettings();

      const releaseOne = async (hold: PaymentHandoff | undefined) => {
        if (!hold?.showId || !hold?.ticketId || !hold?.seatIds?.length) return;
        const useBackup = hold.usedAccount === 'backup' && Boolean(s.backupKcSessionCookie.trim());
        const session = await verifyAndExchangeSession(
          useBackup
            ? { kcSessionCookie: s.backupKcSessionCookie }
            : {
                kcSessionCookie: s.kcSessionCookie,
                manualAccessToken: s.manualAccessToken,
              }
        );
        if (!session.accessToken) return;
        if (hold.txnId) {
          await cancelPaymentIntent({
            txnId: hold.txnId,
            ticketId: hold.ticketId,
            accessToken: session.accessToken,
          });
        }
        await releaseSeats({
          showId: hold.showId,
          ticketId: hold.ticketId,
          seatIds: hold.seatIds,
          accessToken: session.accessToken,
        }).catch(() => null);
      };

      let nextHandoff = task.handoff;
      let nextBackupHandoff = task.backupHandoff;
      const releasedLabels: string[] = [];

      if (targetAccount === 'backup') {
        if (task.backupHandoff) {
          await releaseOne(task.backupHandoff);
          releasedLabels.push(`2nd Choice (${task.backupHandoff.seatIds?.join(', ') ?? ''})`);
          nextBackupHandoff = undefined;
        }
      } else if (targetAccount === 'primary') {
        if (task.handoff) {
          await releaseOne(task.handoff);
          releasedLabels.push(`1st Choice (${task.handoff.seatIds?.join(', ') ?? ''})`);
          // Promote backup hold to main slot if it's still active
          nextHandoff = nextBackupHandoff;
          nextBackupHandoff = undefined;
        }
      } else {
        if (task.handoff) {
          await releaseOne(task.handoff);
          releasedLabels.push(task.handoff.seatIds?.join(', ') ?? '');
          nextHandoff = undefined;
        }
        if (task.backupHandoff) {
          await releaseOne(task.backupHandoff);
          releasedLabels.push(task.backupHandoff.seatIds?.join(', ') ?? '');
          nextBackupHandoff = undefined;
        }
      }

      const stillHasHold = Boolean(nextHandoff || nextBackupHandoff);
      const releasedSummary = releasedLabels.filter(Boolean).join(' & ');
      const updated: BookingTask = {
        ...task,
        status: stillHasHold ? 'held' : 'cancelled',
        statusReason: stillHasHold
          ? `Released ${releasedSummary}; remaining hold still active for payment.`
          : `Seat hold released${releasedSummary ? ` (${releasedSummary})` : ''}`,
        handoff: nextHandoff,
        backupHandoff: nextBackupHandoff,
        updatedAt: new Date().toISOString(),
      };
      db.saveTask(updated);
      events.broadcast('task_updated', updated);
      const logEntry = db.addAuditLog({
        id: randomUUID(),
        taskId: task.id,
        level: 'info',
        action: 'HOLD_RELEASED',
        message: `Seat released for "${task.label}"${releasedSummary ? `: ${releasedSummary}` : ''}.`,
        createdAt: new Date().toISOString(),
      });
      events.broadcast('audit_log', logEntry);
      return { task: updated };
    }
  );

  app.post<{ Params: { id: string }; Body?: { account?: 'primary' | 'backup' } }>(
    '/api/tasks/:id/switch-to-card',
    async (req, reply) => {
      const task = db.getTask(req.params.id);
      const targetSlot = req.body?.account === 'backup' && task?.backupHandoff ? 'backup' : 'primary';
      const h = targetSlot === 'backup' ? task?.backupHandoff : task?.handoff;
      if (!task || !h) {
        return reply.code(404).send({
          error: 'Active hold not found',
          detail: 'Task has no active Bangla QR hold to switch.',
          code: 'HOLD_NOT_FOUND',
        });
      }
      if (!h.txnId || !h.ticketId || !h.showId || !h.seatIds?.length) {
        return reply.code(400).send({
          error: 'Cannot switch payment channel',
          detail: 'Missing transaction ID or lock ticket ID on this hold.',
          code: 'INVALID_HOLD_STATE',
        });
      }
      const s = db.getSettings();
      const useBackup = h.usedAccount === 'backup' && Boolean(s.backupKcSessionCookie.trim());
      const activeCookie = useBackup ? s.backupKcSessionCookie : s.kcSessionCookie;
      const session = await verifyAndExchangeSession(
        useBackup
          ? { kcSessionCookie: s.backupKcSessionCookie }
          : {
              kcSessionCookie: s.kcSessionCookie,
              manualAccessToken: s.manualAccessToken,
            }
      );
      if (!session.accessToken || !activeCookie.trim()) {
        return reply.code(401).send({
          error: 'Session cookie required',
          detail: 'Valid __Host-kc_session cookie is needed to switch Bangla QR to SSLCommerz.',
          code: 'AUTH_REQUIRED',
        });
      }

      const switched = await switchBanglaQrToCard({
        txnId: h.txnId,
        lockTicketId: h.ticketId,
        accessToken: session.accessToken,
        kcSessionCookie: activeCookie,
        showId: h.showId,
        seatIds: h.seatIds,
        phone: task.phone || '01700000000',
        shownTotalPaisa: h.amountPaisa ?? 0,
      });

      if (!switched.ok || !switched.checkoutUrl) {
        return reply.code(400).send({
          error: 'Switch to SSLCommerz failed',
          detail: switched.error ?? 'Could not switch payment channel.',
          code: 'SWITCH_FAILED',
        });
      }

      const nextHandoff = {
        ...h,
        channel: 'sslcommerz' as const,
        txnId: switched.txnId ?? h.txnId,
        url: switched.checkoutUrl,
        qrPayload: undefined,
        qrDataUrl: undefined,
        status: 'Pending',
      };
      const updated: BookingTask = {
        ...task,
        paymentMethod: 'sslcommerz',
        statusReason: `Switched ${targetSlot === 'backup' ? '2nd Choice' : '1st Choice'} Bangla QR → SSLCommerz Card Link (hold kept)!`,
        handoff: targetSlot === 'primary' ? nextHandoff : task.handoff,
        backupHandoff: targetSlot === 'backup' ? nextHandoff : task.backupHandoff,
        updatedAt: new Date().toISOString(),
      };
      db.saveTask(updated);
      events.broadcast('task_updated', updated);
      events.broadcast('handoff_ready', {
        taskId: updated.id,
        handoff: updated.handoff,
        backupHandoff: updated.backupHandoff,
      });
      const logEntry = db.addAuditLog({
        id: randomUUID(),
        taskId: task.id,
        level: 'success',
        action: 'SWITCHED_TO_CARD',
        message: `Switched Bangla QR to SSLCommerz link while keeping seat hold (${h.seatIds.join(', ')}).`,
        createdAt: new Date().toISOString(),
      });
      events.broadcast('audit_log', logEntry);

      const taskPageUrl = `${APP_PUBLIC_URL}/tasks/${updated.id}`;
      if (s.telegramBotToken.trim() && s.telegramChatId.trim()) {
        await sendTelegramMessage(
          s.telegramBotToken,
          s.telegramChatId,
          `💳 <b>Switched to SSLCommerz Link (Hold Kept!)</b>\n• Task: <b>${updated.label}</b>\n• Seats: <b>${h.seatIds.join(', ')}</b>\n• Payment Link: ${nextHandoff.url}\n• Task Page: ${taskPageUrl}`,
          [
            { label: 'Pay Now (SSLCommerz)', url: nextHandoff.url },
            { label: 'Open Task Page', url: taskPageUrl },
          ]
        );
      }

      return { task: updated };
    }
  );

  app.post<{ Params: { id: string } }>('/api/tasks/:id/relock-next', async (req, reply) => {
    const task = db.getTask(req.params.id);
    if (!task || !task.handoff) {
      return reply.code(404).send({
        error: 'Active hold not found',
        detail: 'Task has no active seat hold to release and re-lock.',
        code: 'HOLD_NOT_FOUND',
      });
    }
    const oldHandoff = task.handoff;
    if (!oldHandoff.showId || !oldHandoff.ticketId || !oldHandoff.seatIds?.length) {
      return reply.code(400).send({
        error: 'Invalid hold state',
        detail: 'Missing showId, ticketId, or seatIds on this hold.',
        code: 'INVALID_HOLD_STATE',
      });
    }

    const s = db.getSettings();
    const useBackup = oldHandoff.usedAccount === 'backup' && Boolean(s.backupKcSessionCookie.trim());
    const activeCookie = useBackup ? s.backupKcSessionCookie : s.kcSessionCookie;
    const session = await verifyAndExchangeSession(
      useBackup
        ? { kcSessionCookie: s.backupKcSessionCookie }
        : { kcSessionCookie: s.kcSessionCookie, manualAccessToken: s.manualAccessToken }
    );
    if (!session.accessToken) {
      return reply.code(401).send({
        error: 'Session expired',
        detail: 'Refresh your Star Cineplex session cookie in Settings and retry.',
        code: 'AUTH_REQUIRED',
      });
    }

    // 1. Release current hold first (strictly 1 active hold max!)
    if (oldHandoff.txnId) {
      await cancelPaymentIntent({
        txnId: oldHandoff.txnId,
        ticketId: oldHandoff.ticketId,
        accessToken: session.accessToken,
      });
    }
    await releaseSeats({
      showId: oldHandoff.showId,
      ticketId: oldHandoff.ticketId,
      seatIds: oldHandoff.seatIds,
      accessToken: session.accessToken,
    }).catch(() => null);

    // 2. Fetch fresh availability & exclude rejected seats
    const [shows, { availability, affinityCookie }] = await Promise.all([
      fetchShows().catch(() => []),
      fetchShowAvailability(oldHandoff.showId),
    ]);
    const show = shows.find((sh) => sh.id === oldHandoff.showId);
    const rejected = new Set(oldHandoff.seatIds.map((x) => x.toUpperCase()));
    const remaining = availability.seats.filter((seat) => !rejected.has(seat.seatId.toUpperCase()));
    const nextPick = selectOptimalSeats({
      seats: remaining,
      pricing: show?.pricing ?? [],
      count: task.seatCount,
      category: task.category,
      zone: task.zone,
      fallbackToAnyCategory: task.fallbackToAnyCategory,
      allowNonContiguous: task.allowNonContiguous,
      allowSplitWithConfirm: true,
    });

    if (!nextPick) {
      const releasedTask: BookingTask = {
        ...task,
        status: 'cancelled',
        statusReason: `Released ${oldHandoff.seatIds.join(', ')}, but no other matching seats were open.`,
        handoff: undefined,
        updatedAt: new Date().toISOString(),
      };
      db.saveTask(releasedTask);
      events.broadcast('task_updated', releasedTask);
      return reply.code(409).send({
        error: 'No other matching seats available',
        detail: `Released ${oldHandoff.seatIds.join(', ')}, but no alternative ${task.seatCount}-seat cluster is currently open.`,
        code: 'NO_ALTERNATIVE_SEATS',
      });
    }

    // 3. Lock & extend the new seats
    const newTicketId = randomUUID();
    const lockRes = await lockSeats({
      showId: oldHandoff.showId,
      seatIds: nextPick.seatIds,
      accessToken: session.accessToken,
      affinityCookie,
      ticketId: newTicketId,
    });
    const extendRes = await extendLock({
      showId: oldHandoff.showId,
      ticketId: lockRes.ticketId,
      seatIds: lockRes.seatsLocked,
      accessToken: session.accessToken,
      affinityCookie,
    });
    const newSeats = extendRes.seatsExtended;
    const totalPaisa = nextPick.totalPaisa || oldHandoff.amountPaisa || 0;

    const nextHandoff: PaymentHandoff = {
      ...oldHandoff,
      ticketId: lockRes.ticketId,
      txnId: undefined,
      url: 'https://starcineplex.com/checkout?lang=en',
      qrPayload: undefined,
      qrDataUrl: undefined,
      amountPaisa: totalPaisa,
      expiresAt: extendRes.extendedUntil,
      status: 'Held',
      seatIds: newSeats,
    };

    if (activeCookie.trim()) {
      const checkout = await initiateCheckoutPayment({
        kcSessionCookie: activeCookie,
        showId: oldHandoff.showId,
        seatIds: newSeats,
        lockTicketId: lockRes.ticketId,
        psp: task.paymentMethod,
        phone: task.phone || '01700000000',
        shownTotalPaisa: totalPaisa,
      });
      if (checkout.ok && checkout.checkoutUrl) {
        nextHandoff.txnId = checkout.txnId;
        nextHandoff.url = checkout.checkoutUrl;
        if (task.paymentMethod === 'sslcommerz-banglaqr' && checkout.txnId) {
          const qrRes = await fetchBanglaQrPayload({
            txnId: checkout.txnId,
            accessToken: session.accessToken,
          }).catch(() => ({} as { qrPayload?: string; amountPaisa?: number; payByUtc?: string; status?: string }));
          if (qrRes.qrPayload) {
            nextHandoff.qrPayload = qrRes.qrPayload;
            nextHandoff.amountPaisa = qrRes.amountPaisa ?? totalPaisa;
            nextHandoff.expiresAt = qrRes.payByUtc ?? extendRes.extendedUntil;
            nextHandoff.status = qrRes.status ?? 'Pending';
            nextHandoff.qrDataUrl = await QRCode.toDataURL(qrRes.qrPayload, {
              width: 280,
              margin: 2,
              color: { dark: '#09090b', light: '#ffffff' },
            });
          }
        }
      }
    }

    const updated: BookingTask = {
      ...task,
      status: 'held',
      statusReason: `Re-locked next best seats (${newSeats.join(', ')}) — ready for payment!`,
      handoff: nextHandoff,
      updatedAt: new Date().toISOString(),
    };
    db.saveTask(updated);
    events.broadcast('task_updated', updated);
    events.broadcast('handoff_ready', { taskId: updated.id, handoff: nextHandoff });
    const logEntry = db.addAuditLog({
      id: randomUUID(),
      taskId: task.id,
      level: 'success',
      action: 'RELOCKED_NEXT_BEST',
      message: `Released ${oldHandoff.seatIds.join(', ')} and locked next best seats (${newSeats.join(', ')}).`,
      createdAt: new Date().toISOString(),
    });
    events.broadcast('audit_log', logEntry);

    const taskPageUrl = `${APP_PUBLIC_URL}/tasks/${updated.id}`;
    if (s.telegramBotToken.trim() && s.telegramChatId.trim()) {
      const cap =
        `🔄 <b>Re-Locked Next Best Seats!</b>\n• Task: <b>${updated.label}</b>\n• New Seats: <b>${newSeats.join(', ')}</b>\n• Total: <b>${formatBdt(nextHandoff.amountPaisa ?? totalPaisa)}</b>\n• Payment Link: ${nextHandoff.url}\n• Task Page: ${taskPageUrl}`;
      const btns = [
        { label: 'Pay Now', url: nextHandoff.url },
        { label: 'Open Task Page', url: taskPageUrl },
      ];
      if (nextHandoff.qrPayload) {
        await sendTelegramQrPhoto(s.telegramBotToken, s.telegramChatId, nextHandoff.qrPayload, cap, btns);
      } else {
        await sendTelegramMessage(s.telegramBotToken, s.telegramChatId, cap, btns);
      }
    }

    return { task: updated };
  });

  app.delete<{ Params: { id: string } }>('/api/tasks/:id', async (req) => {
    const deleted = db.deleteTask(req.params.id);
    if (deleted) events.broadcast('task_deleted', { id: req.params.id });
    return { ok: deleted };
  });

  app.get('/api/audit-logs', async () => ({ logs: db.listAuditLogs(100) }));

  app.get('/api/events', async (req, reply) => {
    const id = randomUUID();
    events.addClient(id, reply);
    req.raw.on('close', () => {
      events.removeClient(id);
    });
    return reply;
  });

  // --- Obscura Browser Flow Status & Controls ---
  app.get('/api/obscura/status', async () => obscuraManager.status());

  app.post('/api/obscura/warm', async () => {
    const warm = await obscuraManager.warmClearance();
    const sync = warm.ok
      ? await obscuraManager.syncCookiesIntoSettings().catch(() => ({ updatedKc: false, cookieCount: 0 }))
      : { updatedKc: false, cookieCount: 0 };
    return { status: obscuraManager.status(), warm, sync };
  });

  app.post('/api/obscura/sync', async () => {
    const sync = await obscuraManager.syncCookiesIntoSettings();
    return { status: obscuraManager.status(), sync };
  });

  app.post<{ Params: { taskId: string }; Body: { showId?: string } }>(
    '/api/obscura/rescue/:taskId',
    async (req, reply) => {
      const task = db.getTask(req.params.taskId);
      if (!task) {
        return reply.code(404).send({
          error: 'Task not found',
          detail: `No task exists with ID ${req.params.taskId}.`,
          code: 'TASK_NOT_FOUND',
        });
      }

      let body: { showId?: string } = {};
      try {
        body = ((await req.body) ?? {}) as { showId?: string };
      } catch {
        body = {};
      }
      const showId =
        body.showId?.trim() || task.handoff?.showId || task.lastMatchedShowId || undefined;

      events.broadcast('turnstile_challenge_started', {
        taskId: task.id,
        showId,
      });

      const rescue = await obscuraManager.rescueTurnstile({
        taskId: task.id,
        showId,
      });

      if (!rescue.ok) {
        events.broadcast('turnstile_challenge_failed', {
          taskId: task.id,
          showId,
          error: rescue.error,
        });
        return reply.code(400).send({
          ok: false,
          rescue,
          error: rescue.error ?? 'Turnstile verification did not complete.',
        });
      }

      events.broadcast('turnstile_challenge_resolved', {
        taskId: task.id,
        showId,
      });
      const resumed = db.saveTask({
        ...task,
        status: 'scheduled',
        statusReason: 'Turnstile verified — auto-resuming...',
        lastError: undefined,
        updatedAt: new Date().toISOString(),
      });
      events.broadcast('task_updated', resumed);
      const triggered = await scheduler.runTaskNow(task.id);
      return { ok: true, rescue, task: triggered ?? resumed };
    }
  );

  // Accept human-captured CF/affinity cookies (e.g. a cf_clearance copied from the
  // DevTools of a browser that completed the check) and feed them into the direct-HTTP
  // envelope. No token fabrication — only carries cookies a human already obtained.
  app.post<{
    Body: { cookies?: Array<{ name: string; value: string }> };
  }>('/api/obscura/envelope', async (req, reply) => {
    let body: { cookies?: Array<{ name: string; value: string }> } = {};
    try {
      body = ((await req.body) ?? {}) as {
        cookies?: Array<{ name: string; value: string }>;
      };
    } catch {
      body = {};
    }
    const cookies = Array.isArray(body.cookies)
      ? body.cookies.filter(
          (c) => c && typeof c.name === 'string' && typeof c.value === 'string'
        )
      : [];
    const accepted = await obscuraManager.injectEnvelopeCookies(cookies);
    if (accepted === 0) {
      return reply.code(400).send({
        ok: false,
        error:
          'No accepted cookies. Supported names: cf_clearance, __cf_bm, kichole_inv_aff.',
      });
    }
    return { ok: true, accepted, status: obscuraManager.status() };
  });

  const webDistDir = resolve(__dirname, '../../web/dist');
  if (existsSync(join(webDistDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: webDistDir,
      prefix: '/',
    });
    app.setNotFoundHandler((_req, reply) => {
      return reply.sendFile('index.html');
    });
  }

  // Auto-verify .env KC_SESSION_COOKIE on startup if present
  const bootSettings = db.getSettings();
  if (bootSettings.kcSessionCookie) {
    const { authState } = await verifyAndExchangeSession({
      kcSessionCookie: bootSettings.kcSessionCookie,
    });
    db.updateSettings({ authState });
    console.log(
      `Startup SC session check: ${authState.authenticated ? `Active (${authState.user?.email ?? authState.mode})` : authState.error}`
    );
  }

  scheduler.start();
  telegramBot.start();

  if (obscuraManager.isEnabled()) {
    void obscuraManager
      .getContext()
      .then(() => obscuraManager.seedCookiesFromSettings())
      .then(() => obscuraManager.warmClearance())
      .then(() => obscuraManager.syncCookiesIntoSettings())
      .then(() => {
        obscuraManager.startPeriodicWarm(20 * 60_000);
        const logEntry = db.addAuditLog({
          id: randomUUID(),
          level: 'info',
          action: 'OBSCURA_WARM_STARTUP',
          message: `Obscura persistent context ready (${obscuraManager.getMode()}, transport=${obscuraManager.getTransportMode()}).`,
          createdAt: new Date().toISOString(),
        });
        events.broadcast('audit_log', logEntry);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const logEntry = db.addAuditLog({
          id: randomUUID(),
          level: 'warn',
          action: 'OBSCURA_STARTUP_WARN',
          message: `Obscura startup warm failed (falling back to direct HTTP): ${msg}`,
          createdAt: new Date().toISOString(),
        });
        events.broadcast('audit_log', logEntry);
      });
  }

  const shutdown = async () => {
    telegramBot.stop();
    scheduler.stop();
    await obscuraManager.close();
    await app.close();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ port: PORT, host: HOST });
  console.log(`Star Cineplex VPS Auto-Booker server listening on http://${HOST}:${PORT}`);
}

void main();
