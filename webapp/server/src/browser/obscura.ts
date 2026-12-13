import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import { redactUrl } from '../network/request-interceptor.js';

export type TurnstileStatus =
  | 'not_present'
  | 'pending'
  | 'verified'
  | 'expired'
  | 'failed'
  | 'timeout';

export interface TurnstileWaitResult {
  status: TurnstileStatus;
  detected: boolean;
  token?: string;
  verifiedAt?: string;
  error?: string;
}

export interface ObscuraConnectOptions {
  cdpUrl?: string;
  stealth?: boolean;
  proxyUrl?: string;
  storageDir?: string;
  timeoutMs?: number;
  monitorNetwork?: boolean;
  onNetworkEvent?: (event: {
    type: 'request' | 'response' | 'requestfailed';
    method: string;
    url: string;
    status?: number;
    resourceType?: string;
    errorText?: string;
  }) => void;
}

interface ObscuraServerHandle {
  wsEndpoint: string;
  close: () => Promise<void>;
}

/**
 * ObscuraBrowserSession manages an isolated browser context connected over CDP
 * to the Obscura runtime (via obscura-node or an external OBSCURA_CDP_URL).
 *
 * Direct HTTP API requests must NOT be forced through CDP; this class is strictly
 * for browser-level rendering, session isolation, and legitimate user verification.
 */
export class ObscuraBrowserSession {
  private obscuraHandle: ObscuraServerHandle | null = null;
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private closed = false;

  constructor(private readonly options: ObscuraConnectOptions = {}) {}

  async connect(): Promise<BrowserContext> {
    if (this.context && !this.closed) {
      return this.context;
    }

    const { chromium } = await import('playwright');
    let endpoint =
      this.options.cdpUrl?.trim() || process.env.OBSCURA_CDP_URL?.trim() || '';

    if (!endpoint) {
      const { loadObscura } = await import('obscura-node');
      const launchFlags: Record<string, unknown> = {};
      if (this.options.stealth ?? process.env.OBSCURA_STEALTH !== 'false') {
        launchFlags.stealth = true;
      }
      if (this.options.proxyUrl?.trim()) {
        launchFlags.proxy = this.options.proxyUrl.trim();
      }
      const handle = (await loadObscura(launchFlags)) as ObscuraServerHandle;
      this.obscuraHandle = handle;
      endpoint = handle.wsEndpoint;
    }

    const timeout = this.options.timeoutMs ?? 20_000;
    this.browser = await chromium.connectOverCDP(endpoint, { timeout });
    this.closed = false;

    // Create an isolated persistent-identity context when supported, or reuse default CDP context
    const existingContexts = this.browser.contexts();
    if (existingContexts.length > 0) {
      this.context = existingContexts[0];
    } else {
      const stateFile = this.getStorageStatePath();
      this.context = await this.browser.newContext({
        viewport: { width: 1280, height: 800 },
        locale: 'en-BD',
        timezoneId: 'Asia/Dhaka',
        ...(stateFile && existsSync(stateFile) ? { storageState: stateFile } : {}),
      });
    }

    return this.context;
  }

  private getStorageStatePath(): string | null {
    const baseDir =
      this.options.storageDir?.trim() ||
      process.env.OBSCURA_STORAGE_DIR?.trim() ||
      resolve(process.env.DATA_DIR ?? './data', 'obscura-profile');
    try {
      mkdirSync(baseDir, { recursive: true });
      return join(baseDir, 'storage-state.json');
    } catch {
      return null;
    }
  }

  async saveStorageState(): Promise<void> {
    if (!this.context) return;
    const stateFile = this.getStorageStatePath();
    if (!stateFile) return;
    await this.context.storageState({ path: stateFile }).catch(() => null);
  }

  async newPage(): Promise<Page> {
    const ctx = await this.connect();
    const page = await ctx.newPage();
    if (this.options.monitorNetwork !== false) {
      this.attachNetworkMonitors(page);
    }
    return page;
  }

  attachNetworkMonitors(page: Page): void {
    const emit = this.options.onNetworkEvent;

    page.on('request', (req) => {
      const safeUrl = redactUrl(req.url());
      const payload = {
        type: 'request' as const,
        method: req.method(),
        url: safeUrl,
        resourceType: req.resourceType(),
      };
      if (emit) {
        emit(payload);
      } else if (process.env.NETWORK_LOG_LEVEL === 'debug') {
        console.log(`[obscura:cdp] -> ${payload.method} ${payload.url} (${payload.resourceType})`);
      }
    });

    page.on('response', (res) => {
      const safeUrl = redactUrl(res.url());
      const payload = {
        type: 'response' as const,
        method: res.request().method(),
        url: safeUrl,
        status: res.status(),
        resourceType: res.request().resourceType(),
      };
      if (emit) {
        emit(payload);
      } else if (process.env.NETWORK_LOG_LEVEL === 'debug') {
        console.log(`[obscura:cdp] <- ${payload.status} ${payload.method} ${payload.url}`);
      }
    });

    page.on('requestfailed', (req) => {
      const safeUrl = redactUrl(req.url());
      const payload = {
        type: 'requestfailed' as const,
        method: req.method(),
        url: safeUrl,
        resourceType: req.resourceType(),
        errorText: req.failure()?.errorText ?? 'unknown',
      };
      if (emit) {
        emit(payload);
      } else if (process.env.NETWORK_LOG_LEVEL === 'debug') {
        console.warn(`[obscura:cdp] !! ${payload.method} ${payload.url}: ${payload.errorText}`);
      }
    });
  }

  /**
   * Detects whether a Cloudflare Turnstile challenge is present on the current page.
   * Never fabricates, replays, or bypasses tokens.
   */
  async detectTurnstileChallenge(page: Page): Promise<{
    detected: boolean;
    hasResponseToken: boolean;
    token?: string;
    expired: boolean;
  }> {
    if (page.isClosed()) {
      return { detected: false, hasResponseToken: false, expired: false };
    }

    return page.evaluate(() => {
      const iframe = document.querySelector(
        'iframe[src*="challenges.cloudflare.com"], iframe[title*="Cloudflare" i], iframe[title*="Turnstile" i]'
      );
      const container = document.querySelector('.cf-turnstile, [data-sitekey]');
      const tokenInput = document.querySelector(
        'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'
      ) as HTMLInputElement | HTMLTextAreaElement | null;

      const bodyText = (document.body?.innerText ?? '').toLowerCase();
      const expired =
        bodyText.includes('verification expired') ||
        bodyText.includes('challenge expired');

      const tokenValue = tokenInput?.value?.trim() ?? '';
      return {
        detected: Boolean(iframe || container || tokenInput),
        hasResponseToken: tokenValue.length > 0,
        token: tokenValue.length > 0 ? tokenValue : undefined,
        expired,
      };
    });
  }

  /**
   * Waits for an authorized user to complete a legitimate Turnstile verification
   * in the active browser page, handling expiration, rejection, and timeouts.
   */
  async waitForTurnstileVerification(
    page: Page,
    timeoutMs = 120_000,
    mountGraceMs = 0
  ): Promise<TurnstileWaitResult> {
    let initial = await this.detectTurnstileChallenge(page);
    if (!initial.detected && mountGraceMs > 0) {
      const graceDeadline = Date.now() + mountGraceMs;
      while (Date.now() < graceDeadline && !page.isClosed()) {
        await new Promise((r) => setTimeout(r, 400));
        initial = await this.detectTurnstileChallenge(page);
        if (initial.detected) break;
      }
    }
    if (!initial.detected) {
      return { status: 'not_present', detected: false };
    }
    if (initial.hasResponseToken) {
      return {
        status: 'verified',
        detected: true,
        token: initial.token,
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
          token: state.token,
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

  async extractCookies(targetUrl: string): Promise<Array<{ name: string; value: string }>> {
    if (!this.context) return [];
    // 1) Playwright-level cookies — works for Playwright-launched contexts.
    const direct = await this.context.cookies(targetUrl).catch(() => []);
    if (direct.length > 0) {
      return direct.map((c) => ({ name: c.name, value: c.value }));
    }

    let host = '';
    try {
      host = new URL(targetUrl).hostname.toLowerCase().replace(/^www\./, '');
    } catch {
      host = '';
    }

    // 2) CDP Network.getAllCookies — embedded Obscura over CDP can return an empty
    //    Playwright cookie list even when the browser jar holds cookies, so query
    //    the browser's cookie store directly.
    try {
      const existing = this.context.pages();
      const page = existing[0] ?? (await this.context.newPage());
      const client = await this.context.newCDPSession(page);
      try {
        const { cookies: allCookies } = await client.send('Network.getAllCookies');
        const filtered = allCookies.filter(
          (c) => !host || !c.domain || c.domain.toLowerCase().includes(host)
        );
        if (existing.length === 0) await page.close().catch(() => null);
        return filtered.map((c) => ({ name: c.name, value: c.value }));
      } finally {
        await client.detach().catch(() => null);
      }
    } catch {
      // CDP session unavailable (non-Chromium engine or transport quirk) — fall through.
    }

    // 3) Last resort: document.cookie from an on-origin page (non-HttpOnly names only).
    try {
      const existing = this.context.pages();
      const page = existing[0] ?? (await this.context.newPage());
      let origin = '';
      try {
        origin = new URL(targetUrl).origin;
      } catch {
        origin = '';
      }
      if (origin && !page.url().startsWith(origin)) {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(
          () => null
        );
      }
      const raw = await page.evaluate(() => document.cookie).catch(() => '');
      if (existing.length === 0) await page.close().catch(() => null);
      return raw
        .split(';')
        .map((pair) => pair.trim())
        .filter(Boolean)
        .map((pair) => {
          const idx = pair.indexOf('=');
          return { name: pair.slice(0, idx), value: pair.slice(idx + 1) };
        });
    } catch {
      return [];
    }
  }

  /**
   * Inject cookies into the browser jar.
   *
   * `__Host-`/`__Secure-`-prefixed cookies are rejected by the cookie store when an
   * explicit `domain` attribute is present (RFC 6265bis prefix rules), and in embedded
   * CDP mode Playwright's `addCookies` does not reliably land them. Such cookies are
   * therefore injected via the CDP `Network.setCookies` command with URL-scoping (which
   * omits the domain attribute); all other cookies go through Playwright's `addCookies`.
   *
   * @returns the number of cookies that were successfully injected.
   */
  async seedCookies(
    cookies: Array<{
      name: string;
      value: string;
      url?: string;
      domain?: string;
      path?: string;
      secure?: boolean;
      httpOnly?: boolean;
      sameSite?: 'Strict' | 'Lax' | 'None';
    }>
  ): Promise<number> {
    if (!this.context || cookies.length === 0) return 0;

    let landed = 0;
    for (const cookie of cookies) {
      const hostPrefixed =
        cookie.name.startsWith('__Host-') || cookie.name.startsWith('__Secure-');

      if (hostPrefixed && cookie.url) {
        try {
          const page = this.context.pages()[0] ?? (await this.context.newPage());
          const client = await this.context.newCDPSession(page);
          try {
            await client.send('Network.setCookies', {
              cookies: [
                {
                  name: cookie.name,
                  value: cookie.value,
                  url: cookie.url,
                  secure: cookie.secure ?? true,
                  httpOnly: cookie.httpOnly ?? false,
                  ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
                },
              ],
            });
            landed++;
          } finally {
            await client.detach().catch(() => null);
          }
          continue;
        } catch {
          // CDP session unavailable — fall through to Playwright injection below.
        }
      }

      await this.context
        .addCookies([
          {
            name: cookie.name,
            value: cookie.value,
            ...(cookie.url ? { url: cookie.url } : { domain: cookie.domain, path: cookie.path }),
            ...(cookie.secure !== undefined ? { secure: cookie.secure } : {}),
            ...(cookie.httpOnly !== undefined ? { httpOnly: cookie.httpOnly } : {}),
            ...(cookie.sameSite ? { sameSite: cookie.sameSite } : {}),
          } as never,
        ])
        .catch(() => null);
      landed++;
    }
    return landed;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    try {
      await this.saveStorageState().catch(() => null);
      await this.browser?.close().catch(() => null);
    } finally {
      this.browser = null;
      this.context = null;
      if (this.obscuraHandle) {
        await this.obscuraHandle.close().catch(() => null);
        this.obscuraHandle = null;
      }
    }
  }
}

export async function createObscuraSession(
  options: ObscuraConnectOptions = {}
): Promise<ObscuraBrowserSession> {
  const session = new ObscuraBrowserSession(options);
  await session.connect();
  return session;
}
