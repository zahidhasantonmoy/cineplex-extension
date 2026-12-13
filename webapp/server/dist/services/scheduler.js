import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { selectOptimalSeats } from '../core/seatSelector.js';
import { findBestShowtimeCascade, resolveKeywordMovieIds } from '../core/showMatcher.js';
import { formatShowTime12h } from '../core/timeUtils.js';
import { formatBdt } from '../core/validators.js';
import { cancelPaymentIntent, CineplexApiError, extendLock, fetchActiveMovies, fetchBanglaQrPayload, fetchPaymentStatus, fetchShowAvailability, fetchShowHoldPolicy, fetchShows, fetchVenues, getKiCholeClock, getServerNowMs, initiateCheckoutPayment, lockSeats, releaseSeats, verifyAndExchangeSession, warmCheckoutActionHash, } from './cineplexClient.js';
import { sendTelegramMessage, sendTelegramQrPhoto } from './telegram.js';
function isTurnstileBlockError(err) {
    return (err instanceof CineplexApiError &&
        (err.code === 'HOLD_TURNSTILE_REQUIRED' || err.message.includes('HOLD_TURNSTILE_REQUIRED')));
}
function describeTimePreference(task) {
    if (task.timeWindow === 'custom') {
        const start = task.timeRangeStart ? formatShowTime12h(task.timeRangeStart) : 'Any';
        const end = task.timeRangeEnd ? formatShowTime12h(task.timeRangeEnd) : 'Any';
        return `${start} – ${end}`;
    }
    return task.timeWindow.toUpperCase();
}
export class TaskScheduler {
    db;
    events;
    intervalMs;
    appPublicUrl;
    obscura;
    timer = null;
    stopped = false;
    isTicking = false;
    activeTaskIds = new Set();
    precisionTimers = new Map();
    clockRefreshedForTask = new Set();
    repeatLockAlertSent = new Set();
    urgentHoldAlertSent = new Set();
    prewarmedCache = null;
    lastPaymentPollByTask = new Map();
    lastSessionKeepAliveMs = 0;
    sessionExpiredAlertSent = false;
    constructor(db, events, intervalMs = 5_000, appPublicUrl = (process.env.APP_PUBLIC_URL?.trim() || 'http://localhost:4100').replace(/\/+$/, ''), obscura = null) {
        this.db = db;
        this.events = events;
        this.intervalMs = intervalMs;
        this.appPublicUrl = appPublicUrl;
        this.obscura = obscura;
    }
    getTaskPageUrl(taskId) {
        return `${this.appPublicUrl}/tasks/${taskId}`;
    }
    start() {
        this.stopped = false;
        if (this.timer)
            return;
        void this.loop();
    }
    stop() {
        this.stopped = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        for (const handle of this.precisionTimers.values()) {
            clearTimeout(handle);
        }
        this.precisionTimers.clear();
    }
    async loop() {
        await this.tick();
        if (this.stopped)
            return;
        const delayMs = this.computeNextDelayMs();
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.loop();
        }, delayMs);
    }
    /** Switch to 300ms burst polling during first 60s of drop, 1s around scheduled window. */
    computeNextDelayMs() {
        const nowMs = getServerNowMs();
        const tasks = this.db.listTasks();
        for (const t of tasks) {
            if (t.status === 'running') {
                const refMs = t.scheduledAt ? Date.parse(t.scheduledAt) : Date.parse(t.updatedAt);
                if (!Number.isNaN(refMs) && nowMs - refMs <= 60_000) {
                    return 300;
                }
                return 1_000;
            }
            if (t.status === 'scheduled' && t.scheduledAt) {
                const target = Date.parse(t.scheduledAt);
                if (!Number.isNaN(target) && nowMs >= target - 30_000 && nowMs <= target + 120_000) {
                    return 1_000;
                }
            }
        }
        return this.intervalMs;
    }
    log(level, action, message, taskId) {
        const entry = this.db.addAuditLog({
            id: randomUUID(),
            taskId,
            level,
            action,
            message,
            createdAt: new Date().toISOString(),
        });
        this.events.broadcast('audit_log', entry);
    }
    emitError(source, code, error, detail) {
        this.events.broadcast('app_error', {
            id: randomUUID(),
            source,
            code,
            error,
            detail,
            timestamp: new Date().toISOString(),
        });
    }
    updateTask(task, patch) {
        const updated = {
            ...task,
            ...patch,
            updatedAt: new Date().toISOString(),
        };
        this.db.saveTask(updated);
        this.events.broadcast('task_updated', updated);
        return updated;
    }
    async runTaskNow(taskId) {
        if (this.activeTaskIds.has(taskId)) {
            return this.db.getTask(taskId);
        }
        const task = this.db.getTask(taskId);
        if (!task)
            return null;
        const running = this.updateTask(task, {
            status: 'running',
            scheduledAt: new Date().toISOString(),
            statusReason: 'Executing immediately...',
        });
        await this.executeBookingTask(running);
        return this.db.getTask(taskId);
    }
    async tick() {
        if (this.isTicking)
            return;
        this.isTicking = true;
        try {
            const nowMs = getKiCholeClock().kiCholeNowMs;
            const tasks = this.db.listTasks();
            for (const task of tasks) {
                if (task.status !== 'scheduled' && task.status !== 'running')
                    continue;
                if (task.status === 'scheduled') {
                    const parsedMs = task.scheduledAt ? Date.parse(task.scheduledAt) : Number.NaN;
                    if (!task.scheduledAt || Number.isNaN(parsedMs)) {
                        this.updateTask(task, {
                            status: 'paused',
                            statusReason: 'Paused: scheduled start time was missing or invalid.',
                        });
                        continue;
                    }
                    // 1. T-5 minutes pre-notification
                    if (!task.preNotifySent &&
                        nowMs >= parsedMs - 5 * 60_000 &&
                        nowMs < parsedMs + 60_000) {
                        const marked = this.updateTask(task, { preNotifySent: true });
                        await this.sendPreStartAlert(marked);
                    }
                    // 2. T-15s Pre-Warming: recalibrate SC HTTP Date clock + warm JWTs, catalog & checkout hash
                    if (!this.clockRefreshedForTask.has(task.id) &&
                        nowMs >= parsedMs - 15_000 &&
                        nowMs < parsedMs) {
                        this.clockRefreshedForTask.add(task.id);
                        const settings = this.db.getSettings();
                        const [primarySession, backupSession, venues, movies] = await Promise.all([
                            verifyAndExchangeSession({
                                kcSessionCookie: settings.kcSessionCookie,
                                manualAccessToken: settings.manualAccessToken,
                            }).catch(() => undefined),
                            settings.backupKcSessionCookie.trim()
                                ? verifyAndExchangeSession({ kcSessionCookie: settings.backupKcSessionCookie }).catch(() => undefined)
                                : Promise.resolve(undefined),
                            fetchVenues().catch(() => undefined),
                            fetchActiveMovies().catch(() => undefined),
                            fetchShows(task.venueId ? { venueId: task.venueId } : undefined).catch(() => null),
                            settings.kcSessionCookie.trim()
                                ? warmCheckoutActionHash(settings.kcSessionCookie)
                                : Promise.resolve(),
                            // Obscura: refresh CF clearance in the browser context + sync cookies into direct HTTP
                            this.obscura?.isEnabled()
                                ? (async () => {
                                    await this.obscura.warmClearance();
                                    await this.obscura.syncCookiesIntoSettings();
                                })().catch(() => undefined)
                                : Promise.resolve(undefined),
                        ]);
                        this.prewarmedCache = {
                            at: Date.now(),
                            primarySession,
                            backupSession,
                            venues,
                            movies,
                        };
                    }
                    // 3. Millisecond-exact pre-launch trigger at [scheduledAt - preFireLeadMs] (default 350ms)
                    const leadMs = Math.max(0, Math.min(3000, Math.round(task.preFireLeadMs ?? 350)));
                    const refreshedNowMs = getKiCholeClock().kiCholeNowMs;
                    const fireAtMs = parsedMs - leadMs;
                    const remainingMs = fireAtMs - refreshedNowMs;
                    if (remainingMs > 10_000) {
                        continue;
                    }
                    if (remainingMs > 0) {
                        // Within 10s of exact fire time: arm a dedicated millisecond-exact setTimeout
                        if (!this.precisionTimers.has(task.id) && !this.activeTaskIds.has(task.id)) {
                            const handle = setTimeout(() => {
                                this.precisionTimers.delete(task.id);
                                if (this.stopped)
                                    return;
                                const latest = this.db.getTask(task.id);
                                if (!latest || latest.status !== 'scheduled' || this.activeTaskIds.has(task.id)) {
                                    return;
                                }
                                const scClock = getKiCholeClock();
                                const scIso = new Date(scClock.kiCholeNowMs).toISOString();
                                this.log('info', 'PRECISION_TRIGGER', `Precision trigger fired at SC ${scIso} (lead: ${leadMs}ms, offset: ${scClock.offsetMs}ms).`, latest.id);
                                const activeTask = this.updateTask(latest, {
                                    status: 'running',
                                    statusReason: `Precision trigger fired (${leadMs}ms lead) — scanning showtimes...`,
                                });
                                void this.executeBookingTask(activeTask);
                            }, remainingMs);
                            this.precisionTimers.set(task.id, handle);
                        }
                        continue;
                    }
                    if (!this.activeTaskIds.has(task.id)) {
                        const existingTimer = this.precisionTimers.get(task.id);
                        if (existingTimer) {
                            clearTimeout(existingTimer);
                            this.precisionTimers.delete(task.id);
                        }
                        const activeTask = this.updateTask(task, {
                            status: 'running',
                            statusReason: `Scheduled time reached (${leadMs}ms lead) — scanning showtimes...`,
                        });
                        await this.executeBookingTask(activeTask);
                    }
                    continue;
                }
                // Running tasks keep polling until seats are locked
                if (!this.activeTaskIds.has(task.id)) {
                    await this.executeBookingTask(task);
                }
            }
            // 3. Auto Payment Confirmation for Held tasks (every 10s per held task)
            await this.pollHeldTaskPayments(tasks, nowMs);
            // 4. Background Session Keep-Alive (every 6 hours)
            await this.checkSessionKeepAlive(nowMs);
        }
        catch (err) {
            this.log('error', 'SCHEDULER_ERROR', err instanceof Error ? err.message : 'Unexpected scheduler error');
        }
        finally {
            this.isTicking = false;
        }
    }
    async releaseSingleHold(hold, settings) {
        if (!hold?.showId || !hold?.ticketId || !hold?.seatIds?.length)
            return;
        const useBackup = hold.usedAccount === 'backup' && Boolean(settings.backupKcSessionCookie.trim());
        const session = await verifyAndExchangeSession(useBackup
            ? { kcSessionCookie: settings.backupKcSessionCookie }
            : {
                kcSessionCookie: settings.kcSessionCookie,
                manualAccessToken: settings.manualAccessToken,
            }).catch(() => ({ accessToken: undefined }));
        if (!session.accessToken)
            return;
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
    }
    async pollHeldTaskPayments(tasks, nowMs) {
        const heldTasks = tasks.filter((t) => t.status === 'held' && (t.handoff || t.backupHandoff));
        if (heldTasks.length === 0)
            return;
        const settings = this.db.getSettings();
        const tokenCache = {};
        const getToken = async (account) => {
            if (tokenCache[account])
                return tokenCache[account];
            const session = await verifyAndExchangeSession(account === 'backup'
                ? { kcSessionCookie: settings.backupKcSessionCookie }
                : {
                    kcSessionCookie: settings.kcSessionCookie,
                    manualAccessToken: settings.manualAccessToken,
                }).catch(() => ({ accessToken: undefined }));
            tokenCache[account] = session.accessToken;
            return session.accessToken;
        };
        for (const task of heldTasks) {
            const lastPoll = this.lastPaymentPollByTask.get(task.id) ?? 0;
            if (nowMs - lastPoll < 10_000)
                continue;
            this.lastPaymentPollByTask.set(task.id, nowMs);
            const slots = [];
            if (task.handoff)
                slots.push({ key: 'handoff', hold: task.handoff });
            if (task.backupHandoff)
                slots.push({ key: 'backupHandoff', hold: task.backupHandoff });
            // Check local expiration & 90s urgent reminder for each slot
            const allExpired = slots.every(({ hold }) => hold.expiresAt && Date.parse(hold.expiresAt) + 30_000 < nowMs);
            if (allExpired) {
                this.updateTask(task, {
                    status: 'cancelled',
                    statusReason: 'Seat hold expired before payment completed.',
                    handoff: task.handoff ? { ...task.handoff, status: 'Expired' } : undefined,
                    backupHandoff: task.backupHandoff ? { ...task.backupHandoff, status: 'Expired' } : undefined,
                });
                this.log('warn', 'HOLD_EXPIRED', `Hold expired for "${task.label}".`, task.id);
                continue;
            }
            // 30s repeat Telegram ping if hold is still awaiting payment
            const heldSinceMs = Date.parse(task.updatedAt);
            const primaryHold = task.handoff ?? task.backupHandoff;
            if (primaryHold &&
                !Number.isNaN(heldSinceMs) &&
                nowMs - heldSinceMs >= 28_000 &&
                !this.repeatLockAlertSent.has(task.id)) {
                this.repeatLockAlertSent.add(task.id);
                const taskUrl = this.getTaskPageUrl(task.id);
                await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🔔 <b>Reminder: Seats Still Held &amp; Waiting for Payment!</b>\n` +
                    `• Task: <b>${task.label}</b>\n` +
                    `• Seats: <b>${primaryHold.seatIds?.join(', ') ?? ''}</b>\n` +
                    `• Pay Link: ${primaryHold.url}\n` +
                    `• Task Page: ${taskUrl}`, [
                    { label: 'Pay Now', url: primaryHold.url },
                    { label: 'Open Task Page', url: taskUrl },
                ]).catch(() => null);
            }
            // 90s urgent Telegram reminder if payment hasn't settled yet
            for (const { key, hold } of slots) {
                if (!hold.expiresAt)
                    continue;
                const msLeft = Date.parse(hold.expiresAt) - nowMs;
                const alertKey = `${task.id}:${key}:${hold.ticketId ?? ''}`;
                if (msLeft > 20_000 && msLeft <= 95_000 && !this.urgentHoldAlertSent.has(alertKey)) {
                    this.urgentHoldAlertSent.add(alertKey);
                    const secsLeft = Math.max(1, Math.round(msLeft / 1000));
                    const taskUrl = this.getTaskPageUrl(task.id);
                    await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `⏳ <b>Hurry — ~${secsLeft}s Left to Pay!</b>\n` +
                        `• Task: <b>${task.label}</b>\n` +
                        `• Seats: <b>${hold.seatIds?.join(', ') ?? ''}</b>\n` +
                        `• Pay Link: ${hold.url}\n` +
                        `• Task Page: ${taskUrl}`, [
                        { label: 'Pay Now', url: hold.url },
                        { label: 'Open Task Page', url: taskUrl },
                    ]).catch(() => null);
                }
            }
            for (const { key, hold } of slots) {
                if (!hold.txnId)
                    continue;
                const account = hold.usedAccount === 'backup' && Boolean(settings.backupKcSessionCookie.trim())
                    ? 'backup'
                    : 'primary';
                const accessToken = await getToken(account);
                if (!accessToken)
                    continue;
                const statusRes = await fetchPaymentStatus({
                    channel: hold.channel,
                    txnId: hold.txnId,
                    accessToken,
                }).catch(() => null);
                const nextStatus = (statusRes?.status ?? '').trim();
                if (!nextStatus)
                    continue;
                const norm = nextStatus.toLowerCase();
                if (norm === 'settled' || norm === 'paid' || norm === 'succeeded' || norm === 'completed') {
                    const otherHold = key === 'handoff' ? task.backupHandoff : task.handoff;
                    if (otherHold) {
                        await this.releaseSingleHold(otherHold, settings);
                        this.log('info', 'BACKUP_HOLD_AUTO_RELEASED', `Auto-released unchosen ${otherHold.usedAccount === 'backup' ? 'Backup (2nd Choice)' : 'Primary (1st Choice)'} hold (${otherHold.seatIds?.join(', ') ?? ''}) after payment settled.`, task.id);
                    }
                    const updatedHandoff = { ...hold, status: 'Settled' };
                    this.updateTask(task, {
                        status: 'completed',
                        statusReason: `Payment confirmed (${nextStatus})!`,
                        handoff: updatedHandoff,
                        backupHandoff: undefined,
                    });
                    this.log('success', 'PAYMENT_SETTLED', `Payment settled for "${task.label}" (${hold.seatIds?.join(', ') ?? ''}).`, task.id);
                    const taskUrl = this.getTaskPageUrl(task.id);
                    await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🎉 <b>Ticket Confirmed &amp; Paid!</b>\n` +
                        `• Task: <b>${task.label}</b>\n` +
                        `• Seats: <b>${hold.seatIds?.join(', ') ?? 'Confirmed'}</b>\n` +
                        `• Total: <b>${hold.amountPaisa ? formatBdt(hold.amountPaisa) : 'Paid'}</b>\n` +
                        `• Task Page: ${taskUrl}`, [{ label: 'Open Task Page', url: taskUrl }]);
                    break;
                }
                else if (norm === 'failed' || norm === 'expired' || norm === 'cancelled') {
                    const otherExists = key === 'handoff' ? Boolean(task.backupHandoff) : Boolean(task.handoff);
                    if (otherExists) {
                        this.updateTask(task, {
                            [key]: undefined,
                            statusReason: `${key === 'backupHandoff' ? 'Backup' : 'Primary'} payment ${nextStatus}; other hold still active.`,
                        });
                    }
                    else {
                        this.updateTask(task, {
                            status: 'cancelled',
                            statusReason: `Payment ${nextStatus}.`,
                            [key]: { ...hold, status: nextStatus },
                        });
                    }
                    this.log('warn', 'PAYMENT_FAILED', `Payment ${nextStatus} for "${task.label}".`, task.id);
                }
            }
        }
    }
    async checkSessionKeepAlive(nowMs) {
        const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
        if (this.lastSessionKeepAliveMs === 0) {
            this.lastSessionKeepAliveMs = nowMs;
            return;
        }
        if (nowMs - this.lastSessionKeepAliveMs < SIX_HOURS_MS)
            return;
        this.lastSessionKeepAliveMs = nowMs;
        const settings = this.db.getSettings();
        if (!settings.kcSessionCookie.trim() && !settings.manualAccessToken.trim())
            return;
        // Obscura piggyback: browse the site to keep CF clearance + session cookies fresh,
        // and pull a fresher browser cookie into settings if the stored one drifted.
        if (this.obscura?.isEnabled()) {
            await this.obscura.warmClearance().catch(() => null);
            await this.obscura.syncCookiesIntoSettings().catch(() => null);
        }
        const session = await verifyAndExchangeSession({
            kcSessionCookie: this.db.getSettings().kcSessionCookie,
            manualAccessToken: this.db.getSettings().manualAccessToken,
        }).catch(() => null);
        if (!session)
            return;
        this.db.updateSettings({ authState: session.authState });
        this.events.broadcast('auth_updated', session.authState);
        if (session.authState.authenticated) {
            this.sessionExpiredAlertSent = false;
            this.log('info', 'SESSION_KEEPALIVE', `Background session check OK (${session.authState.user?.email ?? session.authState.mode}).`);
        }
        else if (!this.sessionExpiredAlertSent) {
            this.sessionExpiredAlertSent = true;
            this.log('warn', 'SESSION_EXPIRED', `Background session check failed: ${session.authState.error ?? 'expired'}.`);
            await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🔐 <b>Early Warning: Star Cineplex Session Expired</b>\n` +
                `Your saved cookie expired during background keep-alive.\n` +
                `Refresh it in Settings before your next scheduled movie drop: ${this.appPublicUrl}/settings`);
        }
    }
    async sendPreStartAlert(task) {
        const settings = this.db.getSettings();
        const session = await verifyAndExchangeSession({
            kcSessionCookie: settings.kcSessionCookie,
            manualAccessToken: settings.manualAccessToken,
        });
        this.db.updateSettings({ authState: session.authState });
        this.events.broadcast('auth_updated', session.authState);
        const authLine = session.authState.authenticated
            ? `✅ Session valid (${session.authState.user?.email ?? session.authState.mode})`
            : `⚠️ <b>Session expired/missing!</b> Paste a fresh token in the dashboard now.`;
        const taskPageUrl = this.getTaskPageUrl(task.id);
        const msg = `⏰ <b>Task Starting in ~5 Minutes</b>\n` +
            `• Task: <b>${task.label}</b>\n` +
            `• Date: ${task.date || task.dateMode} · Slot: ${describeTimePreference(task)}\n` +
            `• Seats: ${task.seatCount} (${task.zone})\n` +
            `• Auth: ${authLine}\n` +
            `• Task Page: ${taskPageUrl}`;
        const res = await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, msg, [
            { label: 'Open Task Page', url: taskPageUrl },
            { label: 'Star Cineplex Live', url: 'https://starcineplex.com/showtimes' },
        ]);
        if (res.ok) {
            this.log('info', 'T5_NOTIFY', `Sent T-5m Telegram alert for "${task.label}".`, task.id);
        }
        else {
            this.log('warn', 'T5_NOTIFY_FAILED', `Telegram T-5m alert skipped/failed: ${res.error}`, task.id);
        }
    }
    async executeBookingTask(task) {
        if (this.activeTaskIds.has(task.id))
            return;
        this.activeTaskIds.add(task.id);
        try {
            await this.executeBookingTaskInner(task);
        }
        finally {
            this.activeTaskIds.delete(task.id);
        }
    }
    async executeBookingTaskInner(task, rescueAttempt = 0) {
        const settings = this.db.getSettings();
        let matchedShowId;
        const warmValid = this.prewarmedCache !== null && Date.now() - this.prewarmedCache.at < 60_000;
        let activeAccount = 'primary';
        let activeCookie = settings.kcSessionCookie;
        let session = warmValid && this.prewarmedCache?.primarySession
            ? this.prewarmedCache.primarySession
            : await verifyAndExchangeSession({
                kcSessionCookie: settings.kcSessionCookie,
                manualAccessToken: settings.manualAccessToken,
            });
        this.db.updateSettings({ authState: session.authState });
        this.events.broadcast('auth_updated', session.authState);
        // Sequential Primary -> Backup Account Failover (strictly 1 active hold max!)
        if ((!session.authState.authenticated || !session.accessToken) && settings.backupKcSessionCookie.trim()) {
            const backupSession = warmValid && this.prewarmedCache?.backupSession
                ? this.prewarmedCache.backupSession
                : await verifyAndExchangeSession({
                    kcSessionCookie: settings.backupKcSessionCookie,
                });
            this.db.updateSettings({ backupAuthState: backupSession.authState });
            if (backupSession.authState.authenticated && backupSession.accessToken) {
                activeAccount = 'backup';
                activeCookie = settings.backupKcSessionCookie;
                session = backupSession;
                this.log('warn', 'ACCOUNT_FAILOVER', `Primary session unavailable — failed over sequentially to Backup Account (${backupSession.authState.user?.email ?? 'backup'}).`, task.id);
            }
        }
        if (!session.authState.authenticated || !session.accessToken) {
            const reason = session.authState.error ?? 'Session token missing or expired.';
            this.updateTask(task, { status: 'needs_auth', statusReason: reason, lastError: reason });
            this.log('warn', 'AUTH_REQUIRED', `Task "${task.label}" paused: ${reason}`, task.id);
            this.emitError('scheduler', 'AUTH_REQUIRED', `Task "${task.label}" needs Star Cineplex session`, reason);
            await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🔐 <b>Action Required: Session Expired</b>\nTask <b>${task.label}</b> paused because your session token is missing/expired.\nOpen the dashboard and paste a fresh token, then click Resume.`);
            return;
        }
        try {
            let [shows, venues] = await Promise.all([
                fetchShows(task.titleKeyword ? undefined : { movieId: task.movieId || undefined }),
                warmValid && this.prewarmedCache?.venues
                    ? Promise.resolve(this.prewarmedCache.venues)
                    : fetchVenues().catch(() => []),
            ]);
            let keywordMovieIds = [];
            let movieTitle = task.label;
            let moviesList = [];
            if (task.titleKeyword?.trim() || task.movieId) {
                moviesList =
                    warmValid && this.prewarmedCache?.movies
                        ? this.prewarmedCache.movies
                        : await fetchActiveMovies().catch(() => []);
                if (task.titleKeyword?.trim()) {
                    keywordMovieIds = resolveKeywordMovieIds(moviesList, task.titleKeyword);
                }
                const matchedMovie = moviesList.find((m) => m.id === task.movieId);
                if (matchedMovie?.title?.en)
                    movieTitle = matchedMovie.title.en;
            }
            const matchOptions = {
                shows,
                movieId: task.movieId,
                keywordMovieIds,
                primaryVenueId: task.venueId,
                backupVenueIds: task.backupVenueIds,
                preferredDate: task.date || undefined,
                dateMode: task.dateMode,
                preferredTimeWindow: task.timeWindow,
                preferredTimeRangeStart: task.timeRangeStart,
                preferredTimeRangeEnd: task.timeRangeEnd,
                preferredFormat: task.preferredFormat,
                formatPriority: task.formatPriority,
                hallFilter: task.hallFilter,
                minSeats: task.seatCount,
                cascadeFallback: task.cascadeFallback,
            };
            let match = findBestShowtimeCascade(matchOptions);
            // Auto-Keyword Safety Net: if Star Cineplex published a new movieId on release day, catch it by movie title!
            if (!match && task.movieId && !task.titleKeyword?.trim() && movieTitle && movieTitle !== task.label) {
                const cleanTitle = movieTitle.replace(/\([^)]*\)/g, '').split(':')[0]?.trim() || movieTitle;
                const freshMovies = await fetchActiveMovies().catch(() => moviesList);
                const autoKwIds = resolveKeywordMovieIds(freshMovies, cleanTitle);
                if (autoKwIds.length > 0) {
                    const allShows = await fetchShows().catch(() => shows);
                    match = findBestShowtimeCascade({
                        ...matchOptions,
                        shows: allShows,
                        keywordMovieIds: autoKwIds,
                    });
                }
            }
            if (!match) {
                this.updateTask(task, {
                    statusReason: `Polling: no bookable show in ${describeTimePreference(task)} yet...`,
                });
                return;
            }
            matchedShowId = match.show.id;
            matchedShowId = match.show.id;
            this.log('info', 'TASK_TRIGGERED', `Triggered "${task.label}" — checking ${match.show.date} ${formatShowTime12h(match.show.time)} (${match.show.format}).`, task.id);
            // Proactive: some high-demand shows enforce Turnstile at lock time — warm the
            // Obscura browser clearance first so the direct lock inherits fresh cookies.
            if (this.obscura?.isEnabled()) {
                try {
                    const policy = await fetchShowHoldPolicy(match.show.id);
                    if (policy.turnstileRequired) {
                        await this.obscura.warmClearance();
                        await this.obscura.syncCookiesIntoSettings().catch(() => null);
                        this.log('warn', 'TURNSTILE_POLICY', 'Show enforces Turnstile at lock — warmed browser clearance via Obscura before firing.', task.id);
                    }
                }
                catch {
                    // hold-policy probe is best-effort only
                }
            }
            // Check if Dual-Account Simultaneous Firing is enabled & Backup Account is ready
            let backupSession = null;
            if (task.useBackupDualFire &&
                activeAccount === 'primary' &&
                settings.backupKcSessionCookie.trim()) {
                const verifiedBackup = warmValid && this.prewarmedCache?.backupSession
                    ? this.prewarmedCache.backupSession
                    : await verifyAndExchangeSession({
                        kcSessionCookie: settings.backupKcSessionCookie,
                    }).catch(() => null);
                if (verifiedBackup) {
                    this.db.updateSettings({ backupAuthState: verifiedBackup.authState });
                    if (verifiedBackup.authState.authenticated && verifiedBackup.accessToken) {
                        backupSession = verifiedBackup;
                    }
                }
            }
            const venueName = venues.find((v) => v.id === match.show.venueId)?.name?.en ?? 'Star Cineplex';
            const lockAndCheckoutForAccount = async (opts) => {
                let { availability: avail, affinityCookie: aff } = opts.initialAvailability;
                let lockRes = opts.preLockedResult ?? null;
                let totalPaisa = 0;
                let pickReason = '';
                if (lockRes) {
                    const lockedUpper = new Set(lockRes.seatsLocked.map((id) => id.toUpperCase()));
                    const matchedSeats = avail.seats.filter((s) => lockedUpper.has(s.seatId.toUpperCase()));
                    const priceMap = new Map(match.show.pricing.map((p) => [p.category.toLowerCase(), p.price]));
                    const fallbackP = match.show.pricing[0]?.price ?? 0;
                    totalPaisa = matchedSeats.reduce((sum, s) => sum + (priceMap.get(s.category.toLowerCase()) ?? fallbackP), 0);
                    pickReason = `Optimistic Blind-Fire locked (${lockRes.seatsLocked.join(', ')})`;
                }
                else {
                    const poolSeats = opts.excludeSeatIds?.size
                        ? avail.seats.filter((s) => !opts.excludeSeatIds.has(s.seatId.toUpperCase()))
                        : avail.seats;
                    const pick = selectOptimalSeats({
                        seats: poolSeats,
                        pricing: match.show.pricing,
                        count: task.seatCount,
                        category: task.category,
                        zone: task.zone,
                        manualSeatIds: opts.primaryPicks,
                        secondarySeatIds: opts.secondaryPicks,
                        fallbackToAnyCategory: task.fallbackToAnyCategory,
                        allowNonContiguous: task.allowNonContiguous,
                        allowSplitWithConfirm: true,
                    });
                    if (!pick) {
                        throw new Error(`No ${task.seatCount} matching seats available`);
                    }
                    if (task.maxTotalPaisa > 0 && pick.totalPaisa > task.maxTotalPaisa) {
                        throw new Error(`Seats cost ${formatBdt(pick.totalPaisa)}, above max budget ${formatBdt(task.maxTotalPaisa)}`);
                    }
                    const excludedSeats = new Set(opts.excludeSeatIds ? Array.from(opts.excludeSeatIds) : []);
                    let candidateSeats = pick.seatIds;
                    totalPaisa = pick.totalPaisa;
                    pickReason = pick.reason;
                    for (let attempt = 1; attempt <= 5; attempt++) {
                        const attemptTicketId = randomUUID();
                        try {
                            lockRes = await lockSeats({
                                showId: match.show.id,
                                seatIds: candidateSeats,
                                accessToken: opts.accessToken,
                                affinityCookie: aff,
                                ticketId: attemptTicketId,
                            });
                            break;
                        }
                        catch (lockErr) {
                            if (isTurnstileBlockError(lockErr)) {
                                throw lockErr;
                            }
                            const status = lockErr instanceof CineplexApiError ? lockErr.status : 0;
                            if (status === 429 && attempt < 5) {
                                const jitter = 150 + Math.floor(Math.random() * 150);
                                await new Promise((r) => setTimeout(r, jitter));
                                continue;
                            }
                            if ((status === 409 || status === 400) && attempt < 5) {
                                candidateSeats.forEach((s) => excludedSeats.add(s.toUpperCase()));
                                const fresh = await fetchShowAvailability(match.show.id);
                                aff = fresh.affinityCookie ?? aff;
                                const remaining = fresh.availability.seats.filter((s) => !excludedSeats.has(s.seatId.toUpperCase()));
                                const nextPick = selectOptimalSeats({
                                    seats: remaining,
                                    pricing: match.show.pricing,
                                    count: task.seatCount,
                                    category: task.category,
                                    zone: task.zone,
                                    manualSeatIds: opts.primaryPicks,
                                    secondarySeatIds: opts.secondaryPicks,
                                    fallbackToAnyCategory: task.fallbackToAnyCategory,
                                    allowNonContiguous: task.allowNonContiguous,
                                    allowSplitWithConfirm: true,
                                });
                                if (!nextPick)
                                    throw lockErr;
                                if (task.maxTotalPaisa > 0 && nextPick.totalPaisa > task.maxTotalPaisa)
                                    throw lockErr;
                                candidateSeats = nextPick.seatIds;
                                totalPaisa = nextPick.totalPaisa;
                                pickReason = nextPick.reason;
                                continue;
                            }
                            throw lockErr;
                        }
                    }
                }
                if (!lockRes) {
                    throw new Error('Seat lock failed after retries.');
                }
                const extendRes = await extendLock({
                    showId: match.show.id,
                    ticketId: lockRes.ticketId,
                    seatIds: lockRes.seatsLocked,
                    accessToken: opts.accessToken,
                    affinityCookie: aff,
                });
                const lockedSeats = extendRes.seatsExtended;
                const handoff = {
                    channel: task.paymentMethod === 'sslcommerz-banglaqr' ? 'banglaqr' : 'sslcommerz',
                    taskId: task.id,
                    ticketId: lockRes.ticketId,
                    url: 'https://starcineplex.com/checkout?lang=en',
                    amountPaisa: totalPaisa,
                    expiresAt: extendRes.extendedUntil,
                    status: 'Held',
                    showId: match.show.id,
                    seatIds: lockedSeats,
                    movieTitle,
                    venueName,
                    showDate: match.show.date,
                    showTime: match.show.time,
                    usedAccount: opts.account,
                    accountEmail: opts.accountEmail,
                    choiceSlot: opts.choiceSlot,
                };
                if (opts.cookie.trim()) {
                    const checkout = await initiateCheckoutPayment({
                        kcSessionCookie: opts.cookie,
                        showId: match.show.id,
                        seatIds: lockedSeats,
                        lockTicketId: lockRes.ticketId,
                        psp: task.paymentMethod,
                        phone: task.phone || '01700000000',
                        shownTotalPaisa: totalPaisa,
                    });
                    if (checkout.ok && checkout.checkoutUrl) {
                        handoff.txnId = checkout.txnId;
                        handoff.url = checkout.checkoutUrl;
                        if (task.paymentMethod === 'sslcommerz-banglaqr' && checkout.txnId) {
                            const qrRes = await fetchBanglaQrPayload({
                                txnId: checkout.txnId,
                                accessToken: opts.accessToken,
                            }).catch(() => ({}));
                            if (qrRes.qrPayload) {
                                handoff.qrPayload = qrRes.qrPayload;
                                handoff.amountPaisa = qrRes.amountPaisa ?? totalPaisa;
                                handoff.expiresAt = qrRes.payByUtc ?? extendRes.extendedUntil;
                                handoff.status = qrRes.status ?? 'Pending';
                                handoff.qrDataUrl = await QRCode.toDataURL(qrRes.qrPayload, {
                                    width: 280,
                                    margin: 2,
                                    color: { dark: '#09090b', light: '#ffffff' },
                                });
                            }
                        }
                    }
                    else {
                        this.log('warn', 'CHECKOUT_FALLBACK', `${opts.account === 'backup' ? 'Backup' : 'Primary'} locked seats, checkout returned: ${checkout.error ?? 'unknown'}.`, task.id);
                    }
                }
                return { handoff, pickReason };
            };
            // Optimistic Blind-Fire: if 1st Choice seats are pre-selected & no budget cap blocks them,
            // fire lockSeats(1st Choice) in parallel with fetchShowAvailability() to save 200-400ms!
            const canBlindFirePrimary = Boolean(task.manualSeatIds?.length && task.manualSeatIds.length >= task.seatCount) &&
                task.maxTotalPaisa === 0;
            const blindSeats = canBlindFirePrimary
                ? task.manualSeatIds.slice(0, task.seatCount)
                : [];
            const [initialAvail, blindLockResult] = await Promise.all([
                fetchShowAvailability(match.show.id),
                canBlindFirePrimary
                    ? lockSeats({
                        showId: match.show.id,
                        seatIds: blindSeats,
                        accessToken: session.accessToken,
                        ticketId: randomUUID(),
                    }).catch((e) => {
                        if (isTurnstileBlockError(e))
                            throw e;
                        return null;
                    })
                    : Promise.resolve(null),
            ]);
            let primaryHandoff;
            let backupHandoff;
            let backupStatusReason;
            if (backupSession?.accessToken) {
                const delayMs = Math.max(0, Math.min(5000, Math.round(task.backupFireDelayMs ?? 150)));
                this.log('info', 'DUAL_ACCOUNT_FIRE', `Firing Primary (1st Choice) + Backup (2nd Choice, +${delayMs}ms stagger) for "${task.label}".`, task.id);
                const primaryIdsSet = new Set((task.manualSeatIds ?? []).map((s) => s.toUpperCase()));
                const secondaryIdsSet = new Set((task.secondarySeatIds ?? []).map((s) => s.toUpperCase()));
                const primaryPromise = lockAndCheckoutForAccount({
                    account: 'primary',
                    choiceSlot: 'primary',
                    accessToken: session.accessToken,
                    cookie: activeCookie,
                    accountEmail: session.authState.user?.email,
                    primaryPicks: task.manualSeatIds,
                    secondaryPicks: undefined,
                    excludeSeatIds: secondaryIdsSet.size > 0 ? secondaryIdsSet : undefined,
                    initialAvailability: initialAvail,
                    preLockedResult: blindLockResult,
                });
                const backupPromise = (async () => {
                    if (delayMs > 0) {
                        await new Promise((r) => setTimeout(r, delayMs));
                    }
                    return lockAndCheckoutForAccount({
                        account: 'backup',
                        choiceSlot: 'secondary',
                        accessToken: backupSession.accessToken,
                        cookie: settings.backupKcSessionCookie,
                        accountEmail: backupSession.authState.user?.email,
                        primaryPicks: task.secondarySeatIds?.length ? task.secondarySeatIds : undefined,
                        secondaryPicks: undefined,
                        excludeSeatIds: primaryIdsSet.size > 0 ? primaryIdsSet : undefined,
                        initialAvailability: initialAvail,
                    });
                })();
                const [pRes, bRes] = await Promise.allSettled([primaryPromise, backupPromise]);
                if (pRes.status === 'fulfilled') {
                    primaryHandoff = pRes.value.handoff;
                    this.log('success', 'SEATS_LOCKED', `1st Choice (Primary) locked ${primaryHandoff.seatIds?.join(', ')} — ${pRes.value.pickReason}.`, task.id);
                }
                else {
                    this.log('warn', 'PRIMARY_LOCK_FAILED', `Primary (1st Choice) did not lock: ${pRes.reason instanceof Error ? pRes.reason.message : 'failed'}.`, task.id);
                }
                if (bRes.status === 'fulfilled') {
                    backupHandoff = bRes.value.handoff;
                    this.log('success', 'SEATS_LOCKED', `2nd Choice (Backup) locked ${backupHandoff.seatIds?.join(', ')} — ${bRes.value.pickReason}.`, task.id);
                }
                else {
                    backupStatusReason =
                        bRes.reason instanceof Error ? bRes.reason.message : 'Backup lock failed';
                    this.log('warn', 'BACKUP_LOCK_FAILED', `Backup (2nd Choice) did not lock: ${backupStatusReason}`, task.id);
                }
                // If only Backup succeeded, promote it to primary handoff slot so single-hold flows still work cleanly
                if (!primaryHandoff && backupHandoff) {
                    primaryHandoff = backupHandoff;
                    backupHandoff = undefined;
                }
                if (!primaryHandoff) {
                    const turnstileErr = pRes.status === 'rejected' && isTurnstileBlockError(pRes.reason)
                        ? pRes.reason
                        : bRes.status === 'rejected' && isTurnstileBlockError(bRes.reason)
                            ? bRes.reason
                            : null;
                    if (turnstileErr) {
                        throw turnstileErr;
                    }
                    this.updateTask(task, {
                        statusReason: `Both accounts waiting for ${task.seatCount} seats...`,
                    });
                    return;
                }
            }
            else {
                // Single-account mode: 1st Choice -> 2nd Choice -> Next Side -> Next Front -> Best Auto-Pick
                try {
                    const singleRes = await lockAndCheckoutForAccount({
                        account: activeAccount,
                        choiceSlot: 'primary',
                        accessToken: session.accessToken,
                        cookie: activeCookie,
                        accountEmail: session.authState.user?.email,
                        primaryPicks: task.manualSeatIds,
                        secondaryPicks: task.secondarySeatIds,
                        initialAvailability: initialAvail,
                        preLockedResult: blindLockResult,
                    });
                    primaryHandoff = singleRes.handoff;
                    this.log('success', 'SEATS_LOCKED', `Locked & extended ${primaryHandoff.seatIds?.join(', ')} (${singleRes.pickReason}).`, task.id);
                }
                catch (singleErr) {
                    const msg = singleErr instanceof Error ? singleErr.message : 'Waiting for seats';
                    if (msg.includes('No ') || msg.includes('above max budget')) {
                        this.updateTask(task, { statusReason: `${msg} (${match.show.date} ${match.show.time})` });
                        return;
                    }
                    throw singleErr;
                }
            }
            const handoff = primaryHandoff;
            const lockedSeats = handoff.seatIds ?? [];
            const totalPaisa = handoff.amountPaisa ?? 0;
            const statusReason = backupHandoff
                ? `Dual Holds Locked! 1st: ${lockedSeats.join(', ')} | 2nd: ${backupHandoff.seatIds?.join(', ') ?? ''} — pick one to pay!`
                : `Seats locked (${lockedSeats.join(', ')}) — ready for payment!`;
            const completedTask = this.updateTask(task, {
                status: 'held',
                statusReason,
                lastError: '',
                handoff,
                backupHandoff,
                backupStatusReason,
            });
            this.events.broadcast('handoff_ready', {
                taskId: completedTask.id,
                handoff,
                backupHandoff,
            });
            const taskPageUrl = this.getTaskPageUrl(completedTask.id);
            const liveSiteUrl = `https://starcineplex.com/shows/${match.show.id}/seats`;
            const dualLine = backupHandoff
                ? `\n• 2nd Choice (Backup): <b>${backupHandoff.seatIds?.join(', ')}</b> (${formatBdt(backupHandoff.amountPaisa ?? 0)})\n• 2nd Payment Link: ${backupHandoff.url}`
                : '';
            const caption = `🎟️ <b>${backupHandoff ? 'Dual Seats Locked — Pick One to Pay!' : 'Seats Locked & Ready to Pay!'}</b>\n` +
                `• Movie: <b>${movieTitle}</b>\n` +
                `• Venue: ${venueName}\n` +
                `• Show: ${match.show.date} · ${formatShowTime12h(match.show.time)} (${match.show.format})\n` +
                `• 1st Choice Seats: <b>${lockedSeats.join(', ')}</b>\n` +
                `• Total: <b>${formatBdt(handoff.amountPaisa ?? totalPaisa)}</b>\n` +
                `• Payment Link: ${handoff.url}${dualLine}\n` +
                `• Live Site: ${liveSiteUrl}\n` +
                `• Task Page: ${taskPageUrl}`;
            const telegramButtons = [
                { label: backupHandoff ? 'Pay 1st Choice' : 'Pay Now (Open Payment)', url: handoff.url },
                ...(backupHandoff ? [{ label: 'Pay 2nd Choice', url: backupHandoff.url }] : []),
                { label: 'Open Task Page', url: taskPageUrl },
            ];
            if (handoff.qrPayload) {
                const tgRes = await sendTelegramQrPhoto(settings.telegramBotToken, settings.telegramChatId, handoff.qrPayload, caption, telegramButtons);
                if (tgRes.ok) {
                    this.log('success', 'TELEGRAM_QR_SENT', `Sent Bangla QR image + live links to Telegram.`, task.id);
                }
                else {
                    this.log('warn', 'TELEGRAM_SEND_FAIL', `Telegram QR send failed: ${tgRes.error}`, task.id);
                }
            }
            else {
                const tgRes = await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, caption, telegramButtons);
                if (tgRes.ok) {
                    this.log('success', 'TELEGRAM_LINK_SENT', `Sent payment link + live links to Telegram.`, task.id);
                }
                else {
                    this.log('warn', 'TELEGRAM_SEND_FAIL', `Telegram link send failed: ${tgRes.error}`, task.id);
                }
            }
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : 'Booking execution failed';
            if (isTurnstileBlockError(err)) {
                if (this.obscura?.isEnabled() && rescueAttempt < 1) {
                    this.events.broadcast('turnstile_challenge_started', {
                        taskId: task.id,
                        showId: matchedShowId,
                    });
                    this.log('warn', 'TURNSTILE_RESCUE_STARTED', `Turnstile challenge detected — opening Obscura browser window for verification.`, task.id);
                    await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🛡️ <b>Security Check Required</b>\nTask <b>${task.label}</b> hit <code>HOLD_TURNSTILE_REQUIRED</code>. Complete the verification in the opened browser window to auto-retry.`).catch(() => null);
                    const rescue = await this.obscura.rescueTurnstile({
                        taskId: task.id,
                        showId: matchedShowId,
                    });
                    if (rescue.ok) {
                        this.events.broadcast('turnstile_challenge_resolved', {
                            taskId: task.id,
                            showId: matchedShowId,
                        });
                        this.log('success', 'TURNSTILE_RESCUE_RESOLVED', `Turnstile verified (${rescue.status}) — retrying seat lock once.`, task.id);
                        const latestTask = this.db.getTask(task.id) ?? task;
                        await this.executeBookingTaskInner(latestTask, rescueAttempt + 1);
                        return;
                    }
                    this.events.broadcast('turnstile_challenge_failed', {
                        taskId: task.id,
                        showId: matchedShowId,
                        error: rescue.error,
                    });
                    this.log('warn', 'TURNSTILE_RESCUE_FAILED', `Turnstile rescue did not complete (${rescue.status}): ${rescue.error ?? 'unknown'}`, task.id);
                }
                const reason = 'Paused: Star Cineplex requested a Turnstile security check (HOLD_TURNSTILE_REQUIRED). Complete security verification on starcineplex.com before resuming.';
                this.log('warn', 'TURNSTILE_REQUIRED', reason, task.id);
                this.emitError('scheduler', 'HOLD_TURNSTILE_REQUIRED', `Task "${task.label}" paused — Security check required`, reason);
                this.updateTask(task, { status: 'paused', statusReason: reason, lastError: msg });
                await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🛡️ <b>Security Check Required (Task Paused)</b>\nTask <b>${task.label}</b> was paused because Star Cineplex returned <code>HOLD_TURNSTILE_REQUIRED</code>.\nOpen starcineplex.com to complete the security check, refresh your cookie if needed, then resume.`).catch(() => null);
                return;
            }
            this.log('error', 'EXEC_ERROR', msg, task.id);
            this.emitError('scheduler', 'EXEC_ERROR', `Task "${task.label}" execution error`, msg);
            this.updateTask(task, { statusReason: `Retrying after error: ${msg}`, lastError: msg });
        }
    }
}
