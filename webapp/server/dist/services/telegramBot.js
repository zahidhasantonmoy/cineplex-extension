import { randomUUID } from 'node:crypto';
import { cancelPaymentIntent, fetchShows, getKiCholeClock, releaseSeats, verifyAndExchangeSession, } from './cineplexClient.js';
import { centralizedFetch } from '../network/fetch-client.js';
import { sendTelegramMessage } from './telegram.js';
/**
 * Lightweight two-way Telegram bot controller using getUpdates long-polling.
 * Strictly authorized to TELEGRAM_CHAT_ID only.
 * Commands: /status, /readiness, /release <shortId>, /pause <shortId>, /resume <shortId>, /help
 */
export class TelegramBotController {
    db;
    events;
    appPublicUrl;
    running = false;
    offset = 0;
    timer = null;
    constructor(db, events, appPublicUrl) {
        this.db = db;
        this.events = events;
        this.appPublicUrl = appPublicUrl;
    }
    start() {
        const s = this.db.getSettings();
        if (!s.telegramBotToken.trim() || !s.telegramChatId.trim())
            return;
        if (this.running)
            return;
        this.running = true;
        this.scheduleNext(1500);
    }
    stop() {
        this.running = false;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
    }
    scheduleNext(delayMs) {
        if (!this.running)
            return;
        this.timer = setTimeout(() => {
            void this.pollOnce();
        }, delayMs);
    }
    async pollOnce() {
        if (!this.running)
            return;
        const s = this.db.getSettings();
        const token = s.telegramBotToken.trim();
        const allowedChatId = s.telegramChatId.trim();
        if (!token || !allowedChatId) {
            this.scheduleNext(15_000);
            return;
        }
        try {
            const qs = new URLSearchParams({
                timeout: '10',
                allowed_updates: JSON.stringify(['message']),
            });
            if (this.offset > 0)
                qs.set('offset', String(this.offset));
            const res = await centralizedFetch(`https://api.telegram.org/bot${token}/getUpdates?${qs.toString()}`, { timeoutMs: 15_000, retries: 1 });
            if (!res.ok) {
                this.scheduleNext(10_000);
                return;
            }
            const data = (await res.json().catch(() => ({})));
            if (data.ok && Array.isArray(data.result)) {
                for (const upd of data.result) {
                    this.offset = Math.max(this.offset, upd.update_id + 1);
                    const chatId = String(upd.message?.chat?.id ?? '');
                    const text = (upd.message?.text ?? '').trim();
                    if (chatId !== allowedChatId || !text.startsWith('/'))
                        continue;
                    await this.handleCommand(token, allowedChatId, text);
                }
            }
            this.scheduleNext(1500);
        }
        catch {
            this.scheduleNext(8_000);
        }
    }
    findTaskByPrefix(prefix) {
        const p = prefix.trim().toLowerCase();
        if (!p)
            return undefined;
        return this.db
            .listTasks()
            .find((t) => t.id.toLowerCase().startsWith(p) || t.label.toLowerCase().includes(p));
    }
    async handleCommand(token, chatId, rawText) {
        const [cmdRaw, ...rest] = rawText.split(/\s+/);
        const cmd = cmdRaw.toLowerCase().split('@')[0];
        const arg = rest.join(' ').trim();
        if (cmd === '/help' || cmd === '/start') {
            await sendTelegramMessage(token, chatId, `🤖 <b>Star Cineplex Auto-Booker Bot</b>\n` +
                `• <code>/status</code> — Active holds, scheduled drops &amp; session\n` +
                `• <code>/readiness</code> — Live auth, API latency &amp; SC clock check\n` +
                `• <code>/release &lt;id&gt;</code> — Release seat hold\n` +
                `• <code>/pause &lt;id&gt;</code> — Pause scheduled/running task\n` +
                `• <code>/resume &lt;id&gt;</code> — Resume paused task\n` +
                `• Dashboard: ${this.appPublicUrl}`);
            return;
        }
        if (cmd === '/readiness') {
            const s = this.db.getSettings();
            const t0 = Date.now();
            const [primarySession, backupSession, showsRes] = await Promise.all([
                verifyAndExchangeSession({
                    kcSessionCookie: s.kcSessionCookie,
                    manualAccessToken: s.manualAccessToken,
                }).catch(() => null),
                s.backupKcSessionCookie.trim()
                    ? verifyAndExchangeSession({ kcSessionCookie: s.backupKcSessionCookie }).catch(() => null)
                    : Promise.resolve(null),
                fetchShows().catch(() => null),
            ]);
            const latencyMs = Date.now() - t0;
            const clock = getKiCholeClock();
            const tasks = this.db.listTasks();
            const schedCount = tasks.filter((t) => t.status === 'scheduled' || t.status === 'running').length;
            const heldCount = tasks.filter((t) => t.status === 'held').length;
            const lines = [
                `🛡️ <b>Pre-Drop Readiness Report</b>`,
                `• Primary Auth: ${primarySession?.authState.authenticated
                    ? `✅ ${primarySession.authState.user?.email ?? 'Active'}`
                    : '⚠️ Expired / Missing'}`,
                `• Backup Auth: ${!s.backupKcSessionCookie.trim()
                    ? '➖ Not configured'
                    : backupSession?.authState.authenticated
                        ? `✅ ${backupSession.authState.user?.email ?? 'Active'}`
                        : '⚠️ Expired'}`,
                `• Ki Chole API: ${Array.isArray(showsRes)
                    ? `✅ ${showsRes.length} live shows (${latencyMs}ms)`
                    : '❌ Unreachable'}`,
                `• SC Clock Sync: ${clock.synced ? `✅ Offset ${clock.offsetMs >= 0 ? '+' : ''}${clock.offsetMs}ms` : '⚠️ Not synced yet'}`,
                `• Tasks: <b>${schedCount}</b> scheduled/running · <b>${heldCount}</b> held`,
                `• Dashboard: ${this.appPublicUrl}`,
            ];
            await sendTelegramMessage(token, chatId, lines.join('\n'));
            return;
        }
        if (cmd === '/status') {
            const s = this.db.getSettings();
            const tasks = this.db.listTasks();
            const held = tasks.filter((t) => t.status === 'held');
            const sched = tasks.filter((t) => t.status === 'scheduled' || t.status === 'running');
            const lines = [
                `📊 <b>Auto-Booker Status</b>`,
                `• Auth: ${s.authState.authenticated ? `✅ ${s.authState.user?.email ?? 'Active'}` : '⚠️ Expired / Needed'}`,
                `• Active Holds: <b>${held.length}</b>`,
                ...held.map((t) => `  🎟️ <code>${t.id.slice(0, 8)}</code> ${t.label} (${t.handoff?.seatIds?.join(', ') ?? ''})`),
                `• Scheduled / Running: <b>${sched.length}</b>`,
                ...sched
                    .slice(0, 5)
                    .map((t) => `  ⏰ <code>${t.id.slice(0, 8)}</code> ${t.label} [${t.status}]`),
            ];
            await sendTelegramMessage(token, chatId, lines.join('\n'));
            return;
        }
        if (cmd === '/release') {
            const task = arg
                ? this.findTaskByPrefix(arg)
                : this.db.listTasks().find((t) => t.status === 'held');
            if (!task) {
                await sendTelegramMessage(token, chatId, '❌ No matching held task found. Use <code>/status</code>.');
                return;
            }
            const h = task.handoff;
            if (h?.showId && h?.ticketId && h?.seatIds?.length) {
                const s = this.db.getSettings();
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
                statusReason: 'Hold released via Telegram bot',
                handoff: undefined,
                updatedAt: new Date().toISOString(),
            };
            this.db.saveTask(updated);
            this.events.broadcast('task_updated', updated);
            const entry = this.db.addAuditLog({
                id: randomUUID(),
                taskId: task.id,
                level: 'info',
                action: 'TG_HOLD_RELEASED',
                message: `Released hold for "${task.label}" via Telegram.`,
                createdAt: new Date().toISOString(),
            });
            this.events.broadcast('audit_log', entry);
            await sendTelegramMessage(token, chatId, `✅ Released hold for <b>${task.label}</b>.`);
            return;
        }
        if (cmd === '/pause' || cmd === '/resume') {
            const task = this.findTaskByPrefix(arg);
            if (!task) {
                await sendTelegramMessage(token, chatId, `❌ Task not found. Pass an ID prefix from <code>/status</code> (e.g. <code>${cmd} ab12cd34</code>).`);
                return;
            }
            const nextStatus = cmd === '/pause' ? 'paused' : 'scheduled';
            const updated = {
                ...task,
                status: nextStatus,
                statusReason: nextStatus === 'paused' ? 'Paused via Telegram' : 'Resumed via Telegram',
                updatedAt: new Date().toISOString(),
            };
            this.db.saveTask(updated);
            this.events.broadcast('task_updated', updated);
            await sendTelegramMessage(token, chatId, `${nextStatus === 'paused' ? '⏸️ Paused' : '▶️ Resumed'} <b>${task.label}</b> (<code>${task.id.slice(0, 8)}</code>).`);
        }
    }
}
