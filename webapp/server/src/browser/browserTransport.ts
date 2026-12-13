import type { BrowserContext } from 'playwright';

export interface BrowserTransportResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
}

export type BrowserTransport = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string }
) => Promise<BrowserTransportResponse>;

/** Headers a browser fetch() is not allowed to set — cookies ride along automatically. */
const FORBIDDEN_IN_PAGE_HEADERS = new Set([
  'cookie',
  'host',
  'content-length',
  'connection',
  'origin',
  'referer',
]);

/**
 * Transport that executes HTTP requests from inside the Obscura browser context so the
 * call inherits the real browser network stack, TLS fingerprint, and cookie jar.
 *
 * Used strictly as a rescue path for Cloudflare-blocked auth/checkout calls; the booking
 * hot path (lock-seats etc.) always stays on direct HTTP per the hybrid doctrine.
 */
export function createBrowserTransport(context: BrowserContext): BrowserTransport {
  return async (url, init = {}) => {
    const method = (init.method ?? 'GET').toUpperCase();

    // Preferred: context-level APIRequestContext — shares the cookie jar and the browser
    // process network stack, with no CORS restrictions.
    try {
      if (context.request) {
        const res = await context.request.fetch(url, {
          method,
          headers: init.headers,
          data: init.body,
          timeout: 20_000,
          failOnStatusCode: false,
        });
        const headers: Record<string, string> = {};
        for (const [key, value] of Object.entries(res.headers())) {
          headers[key] = value;
        }
        return { status: res.status(), ok: res.ok(), headers, text: await res.text() };
      }
    } catch {
      // fall through to the in-page fetch below
    }

    // Fallback: fetch from a throwaway page. Navigate to the target origin first so
    // same-origin calls (auth / checkout server actions) carry the full cookie jar.
    const page = await context.newPage();
    try {
      const origin = new URL(url).origin;
      if (!page.url().startsWith(origin)) {
        await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => null);
      }
      const headers = Object.fromEntries(
        Object.entries(init.headers ?? {}).filter(
          ([key]) => !FORBIDDEN_IN_PAGE_HEADERS.has(key.toLowerCase())
        )
      );
      return await page.evaluate(
        async ({ url, method, headers, body }) => {
          const res = await fetch(url, { method, headers, body, credentials: 'include' });
          const headerObj: Record<string, string> = {};
          res.headers.forEach((value, key) => {
            headerObj[key] = value;
          });
          return { status: res.status, ok: res.ok, headers: headerObj, text: await res.text() };
        },
        { url, method, headers, body: init.body }
      );
    } finally {
      await page.close().catch(() => null);
    }
  };
}
