import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { selectOptimalSeats } from '../core/seatSelector.js';
import { findBestShowtimeCascade, resolveKeywordMovieIds } from '../core/showMatcher.js';
import { formatShowTime12h } from '../core/timeUtils.js';
import { formatBdt } from '../core/validators.js';
import { CineplexApiError, extendLock, fetchActiveMovies, fetchBanglaQrPayload, fetchPaymentStatus, fetchShowAvailability, fetchShows, fetchVenues, initiateCheckoutPayment, lockSeats, verifyAndExchangeSession, } from './cineplexClient.js';
import { sendTelegramMessage, sendTelegramQrPhoto } from './telegram.js';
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
    timer = null;
    isTicking = false;
    activeTaskIds = new Set();
    lastPaymentPollByTask = new Map();
    lastSessionKeepAliveMs = 0;
    sessionExpiredAlertSent = false;
    constructor(db, events, intervalMs = 5_000, appPublicUrl = (process.env.APP_PUBLIC_URL?.trim() || 'http://localhost:4100').replace(/\/+$/, '')) {
        this.db = db;
        this.events = events;
        this.intervalMs = intervalMs;
        this.appPublicUrl = appPublicUrl;
    }
    getTaskPageUrl(taskId) {
        return `${this.appPublicUrl}/tasks/${taskId}`;
    }
    start() {
        if (this.timer)
            return;
        this.timer = setInterval(() => {
            void this.tick();
        }, this.intervalMs);
        void this.tick();
    }
    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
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
            const nowMs = Date.now();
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
                    // 2. Wait strictly until scheduled time arrives
                    if (nowMs < parsedMs) {
                        continue;
                    }
                    if (!this.activeTaskIds.has(task.id)) {
                        const activeTask = this.updateTask(task, {
                            status: 'running',
                            statusReason: 'Scheduled time reached — scanning showtimes...',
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
    async pollHeldTaskPayments(tasks, nowMs) {
        const heldTasks = tasks.filter((t) => t.status === 'held' && t.handoff);
        if (heldTasks.length === 0)
            return;
        const settings = this.db.getSettings();
        let accessToken;
        for (const task of heldTasks) {
            const h = task.handoff;
            const lastPoll = this.lastPaymentPollByTask.get(task.id) ?? 0;
            if (nowMs - lastPoll < 10_000)
                continue;
            this.lastPaymentPollByTask.set(task.id, nowMs);
            // Auto-expire locally if hold deadline passed by > 30s
            if (h.expiresAt && Date.parse(h.expiresAt) + 30_000 < nowMs) {
                this.updateTask(task, {
                    status: 'cancelled',
                    statusReason: 'Seat hold expired before payment completed.',
                    handoff: { ...h, status: 'Expired' },
                });
                this.log('warn', 'HOLD_EXPIRED', `Hold expired for "${task.label}".`, task.id);
                continue;
            }
            if (!h.txnId)
                continue;
            if (!accessToken) {
                const session = await verifyAndExchangeSession({
                    kcSessionCookie: settings.kcSessionCookie,
                    manualAccessToken: settings.manualAccessToken,
                }).catch(() => ({ accessToken: undefined }));
                accessToken = session.accessToken;
            }
            if (!accessToken)
                continue;
            const statusRes = await fetchPaymentStatus({
                channel: h.channel,
                txnId: h.txnId,
                accessToken,
            }).catch(() => null);
            const nextStatus = (statusRes?.status ?? '').trim();
            if (!nextStatus)
                continue;
            const norm = nextStatus.toLowerCase();
            if (norm === 'settled' || norm === 'paid' || norm === 'succeeded' || norm === 'completed') {
                const updatedHandoff = { ...h, status: 'Settled' };
                this.updateTask(task, {
                    status: 'completed',
                    statusReason: `Payment confirmed (${nextStatus})!`,
                    handoff: updatedHandoff,
                });
                this.log('success', 'PAYMENT_SETTLED', `Payment settled for "${task.label}" (${h.seatIds?.join(', ') ?? ''}).`, task.id);
                const taskUrl = this.getTaskPageUrl(task.id);
                await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🎉 <b>Ticket Confirmed &amp; Paid!</b>\n` +
                    `• Task: <b>${task.label}</b>\n` +
                    `• Seats: <b>${h.seatIds?.join(', ') ?? 'Confirmed'}</b>\n` +
                    `• Total: <b>${h.amountPaisa ? formatBdt(h.amountPaisa) : 'Paid'}</b>\n` +
                    `• Task Page: ${taskUrl}`, [{ label: 'Open Task Page', url: taskUrl }]);
            }
            else if (norm === 'failed' || norm === 'expired' || norm === 'cancelled') {
                this.updateTask(task, {
                    status: 'cancelled',
                    statusReason: `Payment ${nextStatus}.`,
                    handoff: { ...h, status: nextStatus },
                });
                this.log('warn', 'PAYMENT_FAILED', `Payment ${nextStatus} for "${task.label}".`, task.id);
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
        const session = await verifyAndExchangeSession({
            kcSessionCookie: settings.kcSessionCookie,
            manualAccessToken: settings.manualAccessToken,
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
    async executeBookingTaskInner(task) {
        const settings = this.db.getSettings();
        const session = await verifyAndExchangeSession({
            kcSessionCookie: settings.kcSessionCookie,
            manualAccessToken: settings.manualAccessToken,
        });
        this.db.updateSettings({ authState: session.authState });
        this.events.broadcast('auth_updated', session.authState);
        if (!session.authState.authenticated || !session.accessToken) {
            const reason = session.authState.error ?? 'Session token missing or expired.';
            this.updateTask(task, { status: 'needs_auth', statusReason: reason, lastError: reason });
            this.log('warn', 'AUTH_REQUIRED', `Task "${task.label}" paused: ${reason}`, task.id);
            this.emitError('scheduler', 'AUTH_REQUIRED', `Task "${task.label}" needs Star Cineplex session`, reason);
            await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `🔐 <b>Action Required: Session Expired</b>\nTask <b>${task.label}</b> paused because your session token is missing/expired.\nOpen the dashboard and paste a fresh token, then click Resume.`);
            return;
        }
        try {
            const [shows, venues] = await Promise.all([
                fetchShows(task.titleKeyword ? undefined : { movieId: task.movieId || undefined }),
                fetchVenues().catch(() => []),
            ]);
            let keywordMovieIds = [];
            let movieTitle = task.label;
            if (task.titleKeyword?.trim() || task.movieId) {
                const movies = await fetchActiveMovies().catch(() => []);
                if (task.titleKeyword?.trim()) {
                    keywordMovieIds = resolveKeywordMovieIds(movies, task.titleKeyword);
                }
                const matchedMovie = movies.find((m) => m.id === task.movieId);
                if (matchedMovie?.title?.en)
                    movieTitle = matchedMovie.title.en;
            }
            const match = findBestShowtimeCascade({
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
            });
            if (!match) {
                this.updateTask(task, {
                    statusReason: `Polling: no bookable show in ${describeTimePreference(task)} yet...`,
                });
                return;
            }
            let { availability, affinityCookie } = await fetchShowAvailability(match.show.id);
            let seatPick = selectOptimalSeats({
                seats: availability.seats,
                pricing: match.show.pricing,
                count: task.seatCount,
                category: task.category,
                zone: task.zone,
                manualSeatIds: task.manualSeatIds,
                fallbackToAnyCategory: task.fallbackToAnyCategory,
                allowNonContiguous: task.allowNonContiguous,
                allowSplitWithConfirm: true,
            });
            if (!seatPick) {
                this.updateTask(task, {
                    statusReason: `Show found (${match.show.date} ${match.show.time}), waiting for ${task.seatCount} seats...`,
                });
                return;
            }
            if (task.maxTotalPaisa > 0 && seatPick.totalPaisa > task.maxTotalPaisa) {
                this.updateTask(task, {
                    statusReason: `Seats cost ${formatBdt(seatPick.totalPaisa)}, above max budget ${formatBdt(task.maxTotalPaisa)}.`,
                });
                return;
            }
            // 5-attempt resilient lock loop (handles 409/400 seat-steal & 429 bursts like the extension)
            const ticketId = randomUUID();
            const excludedSeats = new Set();
            let candidateSeats = seatPick.seatIds;
            let totalPaisa = seatPick.totalPaisa;
            let lockRes = null;
            for (let attempt = 1; attempt <= 5; attempt++) {
                try {
                    lockRes = await lockSeats({
                        showId: match.show.id,
                        seatIds: candidateSeats,
                        accessToken: session.accessToken,
                        affinityCookie,
                        ticketId,
                    });
                    break;
                }
                catch (lockErr) {
                    const status = lockErr instanceof CineplexApiError ? lockErr.status : 0;
                    if (status === 429 && attempt < 5) {
                        await new Promise((r) => setTimeout(r, 400));
                        continue;
                    }
                    if ((status === 409 || status === 400) && attempt < 5 && !task.manualSeatIds?.length) {
                        candidateSeats.forEach((s) => excludedSeats.add(s.toUpperCase()));
                        const fresh = await fetchShowAvailability(match.show.id);
                        affinityCookie = fresh.affinityCookie ?? affinityCookie;
                        const remaining = fresh.availability.seats.filter((s) => !excludedSeats.has(s.seatId.toUpperCase()));
                        const nextPick = selectOptimalSeats({
                            seats: remaining,
                            pricing: match.show.pricing,
                            count: task.seatCount,
                            category: task.category,
                            zone: task.zone,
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
                        continue;
                    }
                    throw lockErr;
                }
            }
            if (!lockRes) {
                throw new Error('Seat lock failed after retries.');
            }
            const extendRes = await extendLock({
                showId: match.show.id,
                ticketId: lockRes.ticketId,
                seatIds: lockRes.seatsLocked,
                accessToken: session.accessToken,
                affinityCookie,
            });
            const lockedSeats = extendRes.seatsExtended;
            this.log('success', 'SEATS_LOCKED', `Locked & extended ${lockedSeats.join(', ')} for ${match.show.date} ${formatShowTime12h(match.show.time)} (${match.reason}).`, task.id);
            const venueName = venues.find((v) => v.id === match.show.venueId)?.name?.en ?? 'Star Cineplex';
            let handoff = {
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
            };
            if (settings.kcSessionCookie.trim()) {
                const checkout = await initiateCheckoutPayment({
                    kcSessionCookie: settings.kcSessionCookie,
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
                            accessToken: session.accessToken,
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
                    this.log('warn', 'CHECKOUT_FALLBACK', `Seats locked, checkout initiation returned: ${checkout.error ?? 'unknown'}. Complete on starcineplex.com/checkout.`, task.id);
                }
            }
            else {
                this.log('warn', 'CHECKOUT_COOKIE_REQUIRED', 'Seats locked via Bearer token, but __Host-kc_session cookie is needed to auto-generate Bangla QR / SSLCommerz link. Opening /checkout fallback.', task.id);
            }
            const completedTask = this.updateTask(task, {
                status: 'held',
                statusReason: `Seats locked (${lockedSeats.join(', ')}) — ready for payment!`,
                lastError: '',
                handoff,
            });
            this.events.broadcast('handoff_ready', { taskId: completedTask.id, handoff });
            const taskPageUrl = this.getTaskPageUrl(completedTask.id);
            const liveSiteUrl = `https://starcineplex.com/shows/${match.show.id}/seats`;
            const caption = `🎟️ <b>Seats Locked & Ready to Pay!</b>\n` +
                `• Movie: <b>${movieTitle}</b>\n` +
                `• Venue: ${venueName}\n` +
                `• Show: ${match.show.date} · ${formatShowTime12h(match.show.time)} (${match.show.format})\n` +
                `• Seats: <b>${lockedSeats.join(', ')}</b>\n` +
                `• Total: <b>${formatBdt(handoff.amountPaisa ?? totalPaisa)}</b>\n` +
                `• Payment Link: ${handoff.url}\n` +
                `• Live Site: ${liveSiteUrl}\n` +
                `• Task Page: ${taskPageUrl}`;
            const telegramButtons = [
                { label: 'Pay Now (Open Payment)', url: handoff.url },
                { label: 'Open Star Cineplex Live', url: liveSiteUrl },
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
            this.log('error', 'EXEC_ERROR', msg, task.id);
            this.emitError('scheduler', 'EXEC_ERROR', `Task "${task.label}" execution error`, msg);
            this.updateTask(task, { statusReason: `Retrying after error: ${msg}`, lastError: msg });
        }
    }
}
