import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { selectOptimalSeats } from '../core/seatSelector.js';
import { findBestShowtimeCascade, resolveKeywordMovieIds } from '../core/showMatcher.js';
import { formatShowTime12h } from '../core/timeUtils.js';
import { formatBdt } from '../core/validators.js';
import { fetchActiveMovies, fetchBanglaQrPayload, fetchShowAvailability, fetchShows, fetchVenues, initiateCheckoutPayment, lockSeats, verifyAndExchangeSession, } from './cineplexClient.js';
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
    timer = null;
    isTicking = false;
    constructor(db, events, intervalMs = 5_000) {
        this.db = db;
        this.events = events;
        this.intervalMs = intervalMs;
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
                const scheduledMs = task.scheduledAt ? Date.parse(task.scheduledAt) : nowMs;
                const targetMs = Number.isNaN(scheduledMs) ? nowMs : scheduledMs;
                // 1. T-5 minutes pre-notification
                if (task.status === 'scheduled' &&
                    !task.preNotifySent &&
                    nowMs >= targetMs - 5 * 60_000 &&
                    nowMs < targetMs + 60_000) {
                    const marked = this.updateTask(task, { preNotifySent: true });
                    await this.sendPreStartAlert(marked);
                }
                // 2. Execute when scheduled time arrives
                if (nowMs >= targetMs) {
                    const activeTask = task.status === 'scheduled'
                        ? this.updateTask(task, {
                            status: 'running',
                            statusReason: 'Scheduled time reached — scanning showtimes...',
                        })
                        : task;
                    await this.executeBookingTask(activeTask);
                }
            }
        }
        catch (err) {
            this.log('error', 'SCHEDULER_ERROR', err instanceof Error ? err.message : 'Unexpected scheduler error');
        }
        finally {
            this.isTicking = false;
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
        const msg = `⏰ <b>Task Starting in ~5 Minutes</b>\n` +
            `• Task: <b>${task.label}</b>\n` +
            `• Date: ${task.date || task.dateMode} · Slot: ${describeTimePreference(task)}\n` +
            `• Seats: ${task.seatCount} (${task.zone})\n` +
            `• Auth: ${authLine}`;
        const res = await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, msg);
        if (res.ok) {
            this.log('info', 'T5_NOTIFY', `Sent T-5m Telegram alert for "${task.label}".`, task.id);
        }
        else {
            this.log('warn', 'T5_NOTIFY_FAILED', `Telegram T-5m alert skipped/failed: ${res.error}`, task.id);
        }
    }
    async executeBookingTask(task) {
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
            const { availability, affinityCookie } = await fetchShowAvailability(match.show.id);
            const seatPick = selectOptimalSeats({
                seats: availability.seats,
                pricing: match.show.pricing,
                count: task.seatCount,
                category: task.category,
                zone: task.zone,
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
            const lockRes = await lockSeats({
                showId: match.show.id,
                seatIds: seatPick.seatIds,
                accessToken: session.accessToken,
                affinityCookie,
            });
            this.log('success', 'SEATS_LOCKED', `Locked ${lockRes.seatsLocked.join(', ')} for ${match.show.date} ${formatShowTime12h(match.show.time)} (${match.reason}).`, task.id);
            const venueName = venues.find((v) => v.id === match.show.venueId)?.name?.en ?? 'Star Cineplex';
            let handoff = {
                channel: task.paymentMethod === 'sslcommerz-banglaqr' ? 'banglaqr' : 'sslcommerz',
                url: 'https://starcineplex.com/checkout?lang=en',
                amountPaisa: seatPick.totalPaisa,
                expiresAt: lockRes.expiresAt,
                status: 'Held',
                showId: match.show.id,
                seatIds: lockRes.seatsLocked,
                movieTitle,
                venueName,
                showDate: match.show.date,
                showTime: match.show.time,
            };
            if (settings.kcSessionCookie.trim()) {
                const checkout = await initiateCheckoutPayment({
                    kcSessionCookie: settings.kcSessionCookie,
                    showId: match.show.id,
                    seatIds: lockRes.seatsLocked,
                    lockTicketId: lockRes.ticketId,
                    psp: task.paymentMethod,
                    phone: task.phone || '01700000000',
                    shownTotalPaisa: seatPick.totalPaisa,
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
                            handoff.amountPaisa = qrRes.amountPaisa ?? seatPick.totalPaisa;
                            handoff.expiresAt = qrRes.payByUtc ?? lockRes.expiresAt;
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
            const completedTask = this.updateTask(task, {
                status: 'held',
                statusReason: `Seats locked (${lockRes.seatsLocked.join(', ')}) — ready for payment!`,
                lastError: '',
                handoff,
            });
            this.events.broadcast('handoff_ready', { taskId: completedTask.id, handoff });
            const caption = `🎟️ <b>Seats Locked & Ready to Pay!</b>\n` +
                `• Movie: <b>${movieTitle}</b>\n` +
                `• Venue: ${venueName}\n` +
                `• Show: ${match.show.date} · ${formatShowTime12h(match.show.time)} (${match.show.format})\n` +
                `• Seats: <b>${lockRes.seatsLocked.join(', ')}</b>\n` +
                `• Total: <b>${formatBdt(handoff.amountPaisa ?? seatPick.totalPaisa)}</b>`;
            if (handoff.qrPayload) {
                const tgRes = await sendTelegramQrPhoto(settings.telegramBotToken, settings.telegramChatId, handoff.qrPayload, caption, handoff.url);
                if (tgRes.ok) {
                    this.log('success', 'TELEGRAM_QR_SENT', `Sent Bangla QR image to Telegram.`, task.id);
                }
                else {
                    this.log('warn', 'TELEGRAM_SEND_FAIL', `Telegram QR send failed: ${tgRes.error}`, task.id);
                }
            }
            else {
                const tgRes = await sendTelegramMessage(settings.telegramBotToken, settings.telegramChatId, `${caption}\n• Payment Link: ${handoff.url}`, { label: 'Pay Now (Open Link)', url: handoff.url });
                if (tgRes.ok) {
                    this.log('success', 'TELEGRAM_LINK_SENT', `Sent payment link to Telegram.`, task.id);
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
