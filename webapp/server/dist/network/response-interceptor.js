let serverClockOffsetMs = 0;
let kiCholeOffsetMs = 0;
let kiCholeClockSynced = false;
export function getServerNowMs() {
    return Date.now() + serverClockOffsetMs;
}
export function getKiCholeClock() {
    const now = Date.now();
    return {
        serverNowMs: now,
        kiCholeNowMs: now + kiCholeOffsetMs,
        offsetMs: kiCholeOffsetMs,
        synced: kiCholeClockSynced,
    };
}
export function extractSetCookie(res, name) {
    const anyHeaders = res.headers;
    const cookies = anyHeaders.getSetCookie ? anyHeaders.getSetCookie() : [];
    for (const c of cookies) {
        const m = new RegExp(`${name}=([^;]+)`, 'i').exec(c);
        if (m)
            return `${name}=${m[1]}`;
    }
    const single = res.headers.get('set-cookie');
    if (single) {
        const m = new RegExp(`${name}=([^;]+)`, 'i').exec(single);
        if (m)
            return `${name}=${m[1]}`;
    }
    return undefined;
}
export function syncClockFromResponse(res, reqStartMs, reqEndMs) {
    const dateHdr = res.headers.get('date');
    if (!dateHdr)
        return;
    const srvMs = Date.parse(dateHdr);
    if (Number.isNaN(srvMs))
        return;
    const offset = Math.round(srvMs - (reqStartMs + reqEndMs) / 2);
    serverClockOffsetMs = offset;
    kiCholeOffsetMs = offset;
    kiCholeClockSynced = true;
}
export function applyResponseInterceptors(res, ctx) {
    const reqEndMs = Date.now();
    const durationMs = Math.max(0, reqEndMs - ctx.startedAtMs);
    if (ctx.syncClock) {
        syncClockFromResponse(res, ctx.startedAtMs, reqEndMs);
    }
    ctx.logger({
        timestamp: new Date().toISOString(),
        phase: 'response',
        requestId: ctx.requestId,
        method: ctx.method,
        url: ctx.redactedUrl,
        status: res.status,
        durationMs,
        attempt: ctx.attempt,
    });
}
