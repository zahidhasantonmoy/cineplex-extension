import { SITE_BASE } from '../core/types.js';
import { NetworkApiError, parseUpstreamErrorCode, isRetryableHttpStatus } from './error-handler.js';
import { FetchClient } from './fetch-client.js';
import { extractSetCookie } from './response-interceptor.js';
let extraCookieProvider = null;
let browserTransportProvider = null;
export function setExtraCookieProvider(provider) {
    extraCookieProvider = provider;
}
export function setBrowserTransportProvider(provider) {
    browserTransportProvider = provider;
}
export function appendExtraCookies(cookieHeader) {
    const extra = extraCookieProvider?.() ?? '';
    if (!extra)
        return cookieHeader;
    return `${cookieHeader}; ${extra}`;
}
const BROWSER_FALLBACK_HOST = 'starcineplex.com';
function isBrowserFallbackCandidate(url, method) {
    try {
        const parsed = new URL(url);
        if (parsed.hostname.toLowerCase() !== BROWSER_FALLBACK_HOST)
            return false;
        const m = (method ?? 'GET').toUpperCase();
        if (parsed.pathname.startsWith('/api/auth/'))
            return true;
        if (parsed.pathname.startsWith('/checkout') && m === 'POST')
            return true;
        return false;
    }
    catch {
        return false;
    }
}
function looksLikeCloudflareBlock(res, bodyText) {
    if (res.headers.get('cf-mitigated') === 'challenge')
        return true;
    const server = res.headers.get('server') ?? '';
    if (!server.toLowerCase().includes('cloudflare'))
        return false;
    const marker = bodyText.slice(0, 4000).toLowerCase();
    return (marker.includes('just a moment') ||
        marker.includes('attention required') ||
        marker.includes('cf-chl') ||
        marker.includes('challenge-platform'));
}
export class ApiClient {
    fetchClient;
    defaultHeaders;
    constructor(fetchClient, defaultHeaders = {
        Accept: 'application/json',
        Origin: SITE_BASE,
        Referer: `${SITE_BASE}/`,
    }) {
        this.fetchClient = fetchClient;
        this.defaultHeaders = defaultHeaders;
    }
    async requestRaw(url, init = {}) {
        const headers = {
            ...this.defaultHeaders,
            ...init.headers,
        };
        const res = await this.fetchClient.request(url, { ...init, headers });
        // Cloudflare rescue: for allowlisted site calls blocked by a challenge, retry once
        // through the Obscura browser transport (inherits the real browser stack + cookies).
        if (!res.ok &&
            (res.status === 403 || res.status === 503) &&
            isBrowserFallbackCandidate(url, init.method)) {
            const transport = browserTransportProvider?.() ?? null;
            if (transport) {
                const probe = await res.clone().text().catch(() => '');
                if (looksLikeCloudflareBlock(res, probe)) {
                    try {
                        const browserRes = await transport(url, {
                            method: init.method,
                            headers,
                            body: typeof init.body === 'string' ? init.body : undefined,
                        });
                        if (browserRes.ok) {
                            return new Response(browserRes.text, {
                                status: browserRes.status,
                                statusText: 'OK',
                                headers: browserRes.headers,
                            });
                        }
                    }
                    catch {
                        // fall through and surface the original direct response below
                    }
                }
            }
        }
        return res;
    }
    async requestJson(url, init = {}) {
        const res = await this.requestRaw(url, {
            syncClock: true,
            ...init,
        });
        const affinityCookie = extractSetCookie(res, 'kichole_inv_aff');
        if (!res.ok) {
            const text = await res.text().catch(() => '');
            const errCode = parseUpstreamErrorCode(text);
            const pathname = (() => {
                try {
                    return new URL(url).pathname;
                }
                catch {
                    return url;
                }
            })();
            throw new NetworkApiError(`API ${res.status} (${pathname}): ${text.slice(0, 160)}`, res.status, errCode, pathname, isRetryableHttpStatus(res.status));
        }
        const data = (await res.json());
        return {
            data,
            affinityCookie,
            status: res.status,
            headers: res.headers,
        };
    }
}
export const cineplexFetchClient = new FetchClient({
    defaultHeaders: {
        Accept: 'application/json',
        Origin: SITE_BASE,
        Referer: `${SITE_BASE}/`,
    },
});
export const cineplexApiClient = new ApiClient(cineplexFetchClient);
