import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import Fastify from 'fastify';
import { formatShowTime12h } from './core/timeUtils.js';
import { isValidBdPhone, isValidPaymentMethod, isValidUuid } from './core/validators.js';
import { AppDatabase } from './db.js';
import { clearSessionCookie, getAppCredentials, getSessionFromRequest, setSessionCookie, signAppSessionToken, verifyAppLogin, } from './services/appAuth.js';
import { startInteractiveBrowserLogin } from './services/browserAuth.js';
import { cancelPaymentIntent, fetchActiveMovies, fetchHalls, fetchShowAvailability, fetchShows, fetchVenues, releaseSeats, verifyAndExchangeSession, } from './services/cineplexClient.js';
import { EventsHub } from './services/eventsHub.js';
import { TaskScheduler } from './services/scheduler.js';
import { sendTelegramMessage } from './services/telegram.js';
const __dirname = dirname(fileURLToPath(import.meta.url));
const envPath = resolve(__dirname, '../../.env');
if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    try {
        process.loadEnvFile(envPath);
    }
    catch {
        // ignore malformed or unreadable .env
    }
}
const PORT = Number.parseInt(process.env.PORT ?? '4100', 10);
const HOST = process.env.HOST ?? '0.0.0.0';
function maskSecret(val) {
    const s = val.trim();
    if (!s)
        return '';
    if (s.length <= 8)
        return '••••';
    return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}
function buildPublicSettings(db) {
    const s = db.getSettings();
    return {
        hasKcSessionCookie: s.kcSessionCookie.trim().length > 0,
        hasManualAccessToken: s.manualAccessToken.trim().length > 0,
        telegramBotTokenMasked: maskSecret(s.telegramBotToken),
        telegramChatId: s.telegramChatId,
        telegramConfigured: Boolean(s.telegramBotToken.trim() && s.telegramChatId.trim()),
        telegramFromEnv: s.telegramFromEnv,
        auth: s.authState,
        defaults: s.defaults,
    };
}
async function main() {
    const app = Fastify({ logger: false });
    await app.register(cors, { origin: true, credentials: true });
    const db = new AppDatabase(process.env.DATA_DIR ?? resolve(__dirname, '../../data'));
    const events = new EventsHub();
    const scheduler = new TaskScheduler(db, events, 5_000);
    const emitError = (source, code, error, detail) => {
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
        const status = err.statusCode ??
            err.status ??
            500;
        const code = err.code ?? 'INTERNAL_ERROR';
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
        emitError('api', code, message, detail);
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
        if (!req.url.startsWith('/api/'))
            return;
        if (req.url === '/api/health' || req.url.startsWith('/api/app-auth/'))
            return;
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
    app.post('/api/app-auth/login', async (req, reply) => {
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
    });
    app.post('/api/app-auth/logout', async (_req, reply) => {
        clearSessionCookie(reply);
        return { ok: true };
    });
    // --- Catalog Proxy ---
    app.get('/api/catalog/bootstrap', async () => {
        const [venues, halls, movies, shows] = await Promise.all([
            fetchVenues(),
            fetchHalls(),
            fetchActiveMovies(),
            fetchShows(),
        ]);
        return { venues, halls, movies, shows };
    });
    app.get('/api/catalog/shows', async (req) => {
        const shows = await fetchShows({
            movieId: req.query.movieId,
            venueId: req.query.venueId,
        });
        return { shows };
    });
    app.get('/api/catalog/shows/:showId/availability', async (req, reply) => {
        if (!isValidUuid(req.params.showId)) {
            return reply.code(400).send({
                error: 'Invalid showId UUID',
                detail: `Received "${req.params.showId}", expected a valid UUID.`,
                code: 'INVALID_SHOW_ID',
            });
        }
        const { availability } = await fetchShowAvailability(req.params.showId);
        return availability;
    });
    // --- Settings & Star Cineplex Session Token ---
    app.get('/api/settings', async () => buildPublicSettings(db));
    app.post('/api/auth/session', async (req) => {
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
        const nextCookie = req.body?.kcSessionCookie !== undefined ? req.body.kcSessionCookie.trim() : current.kcSessionCookie;
        const nextBearer = req.body?.manualAccessToken !== undefined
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
    app.post('/api/auth/browser-login', async (_req, reply) => {
        const result = await startInteractiveBrowserLogin(async (kcSessionCookie) => {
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
        }, (errMsg) => {
            const logEntry = db.addAuditLog({
                id: randomUUID(),
                level: 'warn',
                action: 'AUTH_BROWSER_FAILED',
                message: errMsg,
                createdAt: new Date().toISOString(),
            });
            events.broadcast('audit_log', logEntry);
            emitError('auth', 'BROWSER_LOGIN_FAILED', 'Browser Sign-In did not complete', errMsg);
        });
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
    app.post('/api/settings/defaults', async (req) => {
        const current = db.getSettings();
        const b = req.body ?? {};
        const nextDefaults = {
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
            const detail = 'TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing in webapp/.env. Add both variables and restart the server.';
            emitError('telegram', 'TELEGRAM_NOT_CONFIGURED', 'Telegram secrets missing in .env', detail);
            return reply.code(400).send({
                ok: false,
                error: 'Telegram secrets missing in .env',
                detail,
                code: 'TELEGRAM_NOT_CONFIGURED',
            });
        }
        const res = await sendTelegramMessage(s.telegramBotToken, s.telegramChatId, `✅ <b>Star Cineplex VPS Auto-Booker</b>\nTelegram connection verified from .env! You will receive task creation, T-5m, and QR/payment alerts here.`);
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
    app.post('/api/tasks', async (req, reply) => {
        const b = req.body ?? {};
        const phone = typeof b.phone === 'string' ? b.phone.trim() : '';
        if (phone && !isValidBdPhone(phone)) {
            return reply.code(400).send({
                error: 'Invalid BD phone number',
                detail: 'Phone must match 01[3-9]XXXXXXXX (11 digits) or be left blank.',
                code: 'INVALID_PHONE',
            });
        }
        const paymentMethod = isValidPaymentMethod(b.paymentMethod)
            ? b.paymentMethod
            : 'sslcommerz-banglaqr';
        const now = new Date().toISOString();
        const task = {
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
            allowNonContiguous: Boolean(b.allowNonContiguous),
            fallbackToAnyCategory: b.fallbackToAnyCategory ?? true,
            cascadeFallback: b.cascadeFallback ?? true,
            maxTotalPaisa: Math.max(0, Number(b.maxTotalPaisa ?? 0)),
            phone,
            paymentMethod,
            scheduledAt: b.scheduledAt ?? '',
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
        const slotDesc = task.timeWindow === 'custom'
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
        let telegramWarning;
        if (s.telegramBotToken.trim() && s.telegramChatId.trim()) {
            const msg = `🆕 <b>New Booking Task Created</b>\n` +
                `• Task: <b>${task.label}</b>\n` +
                `• Date: ${task.date || task.dateMode} · Slot: ${slotDesc}\n` +
                `• Seats: ${task.seatCount} (${task.zone})\n` +
                `• Start: ${task.scheduledAt ? new Date(task.scheduledAt).toLocaleString() : 'Immediate'}`;
            const tgRes = await sendTelegramMessage(s.telegramBotToken, s.telegramChatId, msg);
            if (!tgRes.ok) {
                telegramWarning = `Task created, but Telegram notification failed: ${tgRes.error}`;
                emitError('telegram', 'TELEGRAM_CREATE_NOTIFY_FAIL', 'Task creation Telegram alert failed', tgRes.error ?? 'Unknown error');
            }
        }
        else {
            telegramWarning = 'Task created, but Telegram is not configured in webapp/.env (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID).';
        }
        return { task, telegramWarning };
    });
    app.post('/api/tasks/:id/run-now', async (req, reply) => {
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
    app.post('/api/tasks/:id/status', async (req, reply) => {
        const task = db.getTask(req.params.id);
        if (!task) {
            return reply.code(404).send({
                error: 'Task not found',
                detail: `No task exists with ID ${req.params.id}.`,
                code: 'TASK_NOT_FOUND',
            });
        }
        const nextStatus = req.body?.status === 'paused' ? 'paused' : 'scheduled';
        const updated = {
            ...task,
            status: nextStatus,
            statusReason: nextStatus === 'paused' ? 'Paused by user' : 'Resumed by user',
            updatedAt: new Date().toISOString(),
        };
        db.saveTask(updated);
        events.broadcast('task_updated', updated);
        return { task: updated };
    });
    app.post('/api/tasks/:id/release', async (req, reply) => {
        const task = db.getTask(req.params.id);
        if (!task) {
            return reply.code(404).send({
                error: 'Task not found',
                detail: `No task exists with ID ${req.params.id}.`,
                code: 'TASK_NOT_FOUND',
            });
        }
        const h = task.handoff;
        if (h?.showId && h?.ticketId && h?.seatIds?.length) {
            const s = db.getSettings();
            const session = await verifyAndExchangeSession({
                kcSessionCookie: s.kcSessionCookie,
                manualAccessToken: s.manualAccessToken,
            });
            if (session.accessToken) {
                if (h.txnId) {
                    await cancelPaymentIntent({
                        txnId: h.txnId,
                        ticketId: h.ticketId,
                        accessToken: session.accessToken,
                    });
                }
                await releaseSeats({
                    showId: h.showId,
                    ticketId: h.ticketId,
                    seatIds: h.seatIds,
                    accessToken: session.accessToken,
                }).catch(() => null);
            }
        }
        const updated = {
            ...task,
            status: 'cancelled',
            statusReason: 'Hold released by user',
            handoff: undefined,
            updatedAt: new Date().toISOString(),
        };
        db.saveTask(updated);
        events.broadcast('task_updated', updated);
        const logEntry = db.addAuditLog({
            id: randomUUID(),
            taskId: task.id,
            level: 'info',
            action: 'HOLD_RELEASED',
            message: `Released hold for "${task.label}".`,
            createdAt: new Date().toISOString(),
        });
        events.broadcast('audit_log', logEntry);
        return { task: updated };
    });
    app.delete('/api/tasks/:id', async (req) => {
        const deleted = db.deleteTask(req.params.id);
        if (deleted)
            events.broadcast('task_deleted', { id: req.params.id });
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
        console.log(`Startup SC session check: ${authState.authenticated ? `Active (${authState.user?.email ?? authState.mode})` : authState.error}`);
    }
    scheduler.start();
    const shutdown = async () => {
        scheduler.stop();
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
