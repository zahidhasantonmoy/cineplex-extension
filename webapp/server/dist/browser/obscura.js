import { redactUrl } from '../network/request-interceptor.js';
/**
 * ObscuraBrowserSession manages an isolated browser context connected over CDP
 * to the Obscura runtime (via obscura-node or an external OBSCURA_CDP_URL).
 *
 * Direct HTTP API requests must NOT be forced through CDP; this class is strictly
 * for browser-level rendering, session isolation, and legitimate user verification.
 */
export class ObscuraBrowserSession {
    options;
    obscuraHandle = null;
    browser = null;
    context = null;
    closed = false;
    constructor(options = {}) {
        this.options = options;
    }
    async connect() {
        if (this.context && !this.closed) {
            return this.context;
        }
        const { chromium } = await import('playwright');
        let endpoint = this.options.cdpUrl?.trim() || process.env.OBSCURA_CDP_URL?.trim() || '';
        if (!endpoint) {
            const { loadObscura } = await import('obscura-node');
            const launchFlags = {};
            if (this.options.stealth ?? process.env.OBSCURA_STEALTH !== 'false') {
                launchFlags.stealth = true;
            }
            if (this.options.proxyUrl?.trim()) {
                launchFlags.proxy = this.options.proxyUrl.trim();
            }
            const handle = (await loadObscura(launchFlags));
            this.obscuraHandle = handle;
            endpoint = handle.wsEndpoint;
        }
        const timeout = this.options.timeoutMs ?? 20_000;
        this.browser = await chromium.connectOverCDP(endpoint, { timeout });
        this.closed = false;
        // Create an isolated context when supported, or fall back to the default CDP context
        const existingContexts = this.browser.contexts();
        this.context =
            existingContexts.length > 0
                ? existingContexts[0]
                : await this.browser.newContext({
                    viewport: { width: 1280, height: 800 },
                });
        return this.context;
    }
    async newPage() {
        const ctx = await this.connect();
        const page = await ctx.newPage();
        if (this.options.monitorNetwork !== false) {
            this.attachNetworkMonitors(page);
        }
        return page;
    }
    attachNetworkMonitors(page) {
        const emit = this.options.onNetworkEvent;
        page.on('request', (req) => {
            const safeUrl = redactUrl(req.url());
            const payload = {
                type: 'request',
                method: req.method(),
                url: safeUrl,
                resourceType: req.resourceType(),
            };
            if (emit) {
                emit(payload);
            }
            else if (process.env.NETWORK_LOG_LEVEL === 'debug') {
                console.log(`[obscura:cdp] -> ${payload.method} ${payload.url} (${payload.resourceType})`);
            }
        });
        page.on('response', (res) => {
            const safeUrl = redactUrl(res.url());
            const payload = {
                type: 'response',
                method: res.request().method(),
                url: safeUrl,
                status: res.status(),
                resourceType: res.request().resourceType(),
            };
            if (emit) {
                emit(payload);
            }
            else if (process.env.NETWORK_LOG_LEVEL === 'debug') {
                console.log(`[obscura:cdp] <- ${payload.status} ${payload.method} ${payload.url}`);
            }
        });
        page.on('requestfailed', (req) => {
            const safeUrl = redactUrl(req.url());
            const payload = {
                type: 'requestfailed',
                method: req.method(),
                url: safeUrl,
                resourceType: req.resourceType(),
                errorText: req.failure()?.errorText ?? 'unknown',
            };
            if (emit) {
                emit(payload);
            }
            else if (process.env.NETWORK_LOG_LEVEL === 'debug') {
                console.warn(`[obscura:cdp] !! ${payload.method} ${payload.url}: ${payload.errorText}`);
            }
        });
    }
    /**
     * Detects whether a Cloudflare Turnstile challenge is present on the current page.
     * Never fabricates, replays, or bypasses tokens.
     */
    async detectTurnstileChallenge(page) {
        if (page.isClosed()) {
            return { detected: false, hasResponseToken: false, expired: false };
        }
        return page.evaluate(() => {
            const iframe = document.querySelector('iframe[src*="challenges.cloudflare.com"], iframe[title*="Cloudflare" i], iframe[title*="Turnstile" i]');
            const container = document.querySelector('.cf-turnstile, [data-sitekey]');
            const tokenInput = document.querySelector('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]');
            const bodyText = (document.body?.innerText ?? '').toLowerCase();
            const expired = bodyText.includes('verification expired') ||
                bodyText.includes('challenge expired');
            const tokenValue = tokenInput?.value?.trim() ?? '';
            return {
                detected: Boolean(iframe || container || tokenInput),
                hasResponseToken: tokenValue.length > 0,
                expired,
            };
        });
    }
    /**
     * Waits for an authorized user to complete a legitimate Turnstile verification
     * in the active browser page, handling expiration, rejection, and timeouts.
     */
    async waitForTurnstileVerification(page, timeoutMs = 120_000) {
        const initial = await this.detectTurnstileChallenge(page);
        if (!initial.detected) {
            return { status: 'not_present', detected: false };
        }
        if (initial.hasResponseToken) {
            return {
                status: 'verified',
                detected: true,
                verifiedAt: new Date().toISOString(),
            };
        }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (page.isClosed()) {
                return {
                    status: 'failed',
                    detected: true,
                    error: 'Browser page closed before Turnstile verification completed.',
                };
            }
            const state = await this.detectTurnstileChallenge(page).catch(() => null);
            if (!state) {
                return {
                    status: 'failed',
                    detected: true,
                    error: 'Unable to read Turnstile state during navigation.',
                };
            }
            if (state.expired) {
                return {
                    status: 'expired',
                    detected: true,
                    error: 'Cloudflare Turnstile challenge expired. User must re-verify.',
                };
            }
            if (state.hasResponseToken || !state.detected) {
                return {
                    status: 'verified',
                    detected: true,
                    verifiedAt: new Date().toISOString(),
                };
            }
            await new Promise((r) => setTimeout(r, 750));
        }
        return {
            status: 'timeout',
            detected: true,
            error: `Turnstile verification timed out after ${Math.round(timeoutMs / 1000)}s.`,
        };
    }
    async extractCookies(targetUrl) {
        if (!this.context)
            return [];
        const filtered = await this.context.cookies(targetUrl).catch(() => []);
        if (filtered.length > 0) {
            return filtered.map((c) => ({ name: c.name, value: c.value }));
        }
        const all = await this.context.cookies().catch(() => []);
        let host = '';
        try {
            host = new URL(targetUrl).hostname.toLowerCase();
        }
        catch {
            host = '';
        }
        return all
            .filter((c) => !host || !c.domain || c.domain.toLowerCase().includes(host.replace(/^www\./, '')))
            .map((c) => ({ name: c.name, value: c.value }));
    }
    async close() {
        if (this.closed)
            return;
        this.closed = true;
        try {
            await this.browser?.close().catch(() => null);
        }
        finally {
            this.browser = null;
            this.context = null;
            if (this.obscuraHandle) {
                await this.obscuraHandle.close().catch(() => null);
                this.obscuraHandle = null;
            }
        }
    }
}
export async function createObscuraSession(options = {}) {
    const session = new ObscuraBrowserSession(options);
    await session.connect();
    return session;
}
