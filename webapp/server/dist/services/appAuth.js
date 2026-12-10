import { createHmac, timingSafeEqual } from 'node:crypto';
export const APP_SESSION_COOKIE = 'sc_app_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export function getAppCredentials() {
    const envUser = process.env.APP_USERNAME?.trim();
    const envPass = process.env.APP_PASSWORD?.trim();
    const username = envUser || 'admin';
    const password = envPass || 'changeme123';
    const usingDefault = !envUser || !envPass;
    const secret = process.env.APP_AUTH_SECRET?.trim() ||
        createHmac('sha256', 'sc-autobooker-fallback').update(`${username}:${password}`).digest('hex');
    return { username, password, usingDefault, secret };
}
function safeEqualString(a, b) {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length)
        return false;
    return timingSafeEqual(bufA, bufB);
}
export function verifyAppLogin(username, password) {
    const creds = getAppCredentials();
    return safeEqualString(username.trim(), creds.username) && safeEqualString(password, creds.password);
}
export function signAppSessionToken(username) {
    const { secret } = getAppCredentials();
    const exp = Date.now() + SESSION_TTL_MS;
    const payload = Buffer.from(JSON.stringify({ u: username, exp }), 'utf8').toString('base64url');
    const sig = createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
}
export function verifyAppSessionToken(token) {
    if (!token)
        return { valid: false };
    const parts = token.split('.');
    if (parts.length !== 2)
        return { valid: false };
    const [payload, sig] = parts;
    const { secret } = getAppCredentials();
    const expectedSig = createHmac('sha256', secret).update(payload).digest('base64url');
    if (!safeEqualString(sig, expectedSig))
        return { valid: false };
    try {
        const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!parsed.u || !parsed.exp || Date.now() > parsed.exp) {
            return { valid: false };
        }
        return { valid: true, username: parsed.u };
    }
    catch {
        return { valid: false };
    }
}
export function parseCookieHeader(cookieHeader) {
    const out = {};
    if (!cookieHeader)
        return out;
    for (const part of cookieHeader.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0)
            continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        out[k] = decodeURIComponent(v);
    }
    return out;
}
export function getSessionFromRequest(req) {
    const cookies = parseCookieHeader(req.headers.cookie);
    return verifyAppSessionToken(cookies[APP_SESSION_COOKIE]);
}
export function setSessionCookie(reply, token) {
    const maxAge = Math.floor(SESSION_TTL_MS / 1000);
    reply.header('Set-Cookie', `${APP_SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}
export function clearSessionCookie(reply) {
    reply.header('Set-Cookie', `${APP_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}
