import { SITE_BASE } from '../core/types.js';
import type { BrowserTransport } from '../browser/browserTransport.js';
import { NetworkApiError, parseUpstreamErrorCode, isRetryableHttpStatus } from './error-handler.js';
import { FetchClient, type FetchClientRequestInit } from './fetch-client.js';
import { extractSetCookie } from './response-interceptor.js';

export interface ApiJsonResponse<T> {
  data: T;
  affinityCookie?: string;
  status: number;
  headers: Headers;
}

/**
 * Provider hook for the Obscura cookie envelope (cf_clearance, __cf_bm, kichole_inv_aff)
 * harvested from the browser jar. Appended to direct-HTTP Cookie headers so Cloudflare
 * clearance rides along; the kc session itself is never duplicated here.
 */
export type ExtraCookieProvider = () => string;

/**
 * Provider hook for the browser-stack transport. Used ONLY as a one-shot rescue for
 * Cloudflare-blocked allowlisted calls (auth/token, auth/refresh, auth/me, checkout
 * server action) — the booking hot path is excluded by isBrowserFallbackCandidate.
 */
export type BrowserTransportProvider = () => BrowserTransport | null;

export type ObscuraTransportMode = 'primary' | 'rescue' | 'off';

export function getObscuraTransportMode(): ObscuraTransportMode {
  const raw = (process.env.OBSCURA_TRANSPORT ?? 'rescue').trim().toLowerCase();
  if (raw === 'primary' || raw === 'off') return raw;
  return 'rescue';
}

/**
 * Provider hook for the primary fetch implementation (used when OBSCURA_TRANSPORT=primary).
 */
export type PrimaryFetchProvider = () => Promise<typeof fetch | null>;

let extraCookieProvider: ExtraCookieProvider | null = null;
let browserTransportProvider: BrowserTransportProvider | null = null;
let primaryFetchProvider: PrimaryFetchProvider | null = null;

export function setExtraCookieProvider(provider: ExtraCookieProvider | null): void {
  extraCookieProvider = provider;
}

export function setBrowserTransportProvider(provider: BrowserTransportProvider | null): void {
  browserTransportProvider = provider;
}

export function setPrimaryFetchProvider(provider: PrimaryFetchProvider | null): void {
  primaryFetchProvider = provider;
}

export function appendExtraCookies(cookieHeader: string): string {
  const extra = extraCookieProvider?.() ?? '';
  if (!extra) return cookieHeader;
  return `${cookieHeader}; ${extra}`;
}

const BROWSER_FALLBACK_HOST = 'starcineplex.com';

function isBrowserFallbackCandidate(url: string, method?: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.hostname.toLowerCase() !== BROWSER_FALLBACK_HOST) return false;
    const m = (method ?? 'GET').toUpperCase();
    if (parsed.pathname.startsWith('/api/auth/')) return true;
    if (parsed.pathname.startsWith('/checkout') && m === 'POST') return true;
    return false;
  } catch {
    return false;
  }
}

function looksLikeCloudflareBlock(res: Response, bodyText: string): boolean {
  if (res.headers.get('cf-mitigated') === 'challenge') return true;
  const server = res.headers.get('server') ?? '';
  if (!server.toLowerCase().includes('cloudflare')) return false;
  const marker = bodyText.slice(0, 4000).toLowerCase();
  return (
    marker.includes('just a moment') ||
    marker.includes('attention required') ||
    marker.includes('cf-chl') ||
    marker.includes('challenge-platform')
  );
}

export class ApiClient {
  constructor(
    private readonly fetchClient: FetchClient,
    private readonly defaultHeaders: Record<string, string> = {
      Accept: 'application/json',
      Origin: SITE_BASE,
      Referer: `${SITE_BASE}/`,
    }
  ) {}

  async requestRaw(url: string, init: FetchClientRequestInit = {}): Promise<Response> {
    const mode = getObscuraTransportMode();
    const rawHeaders = {
      ...this.defaultHeaders,
      ...(init.headers as Record<string, string> | undefined),
    };
    const headers =
      mode === 'primary'
        ? Object.fromEntries(
            Object.entries(rawHeaders).filter(([k]) => k.toLowerCase() !== 'cookie')
          )
        : rawHeaders;
    const res = await this.fetchClient.request(url, { ...init, headers });

    // Cloudflare rescue: for allowlisted site calls blocked by a challenge, retry once
    // through the Obscura browser transport (inherits the real browser stack + cookies).
    if (
      mode === 'rescue' &&
      !res.ok &&
      (res.status === 403 || res.status === 503) &&
      isBrowserFallbackCandidate(url, init.method)
    ) {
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
          } catch {
            // fall through and surface the original direct response below
          }
        }
      }
    }

    return res;
  }

  async requestJson<T>(
    url: string,
    init: FetchClientRequestInit = {}
  ): Promise<ApiJsonResponse<T>> {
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
        } catch {
          return url;
        }
      })();
      throw new NetworkApiError(
        `API ${res.status} (${pathname}): ${text.slice(0, 160)}`,
        res.status,
        errCode,
        pathname,
        isRetryableHttpStatus(res.status)
      );
    }

    const data = (await res.json()) as T;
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
  fetchImpl: async (input, init) => {
    if (getObscuraTransportMode() === 'primary' && primaryFetchProvider) {
      const primaryFetch = await primaryFetchProvider().catch(() => null);
      if (primaryFetch) {
        return primaryFetch(input, init);
      }
    }
    return globalThis.fetch(input, init);
  },
});

export const cineplexApiClient = new ApiClient(cineplexFetchClient);
