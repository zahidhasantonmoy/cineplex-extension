import type { BrowserContext, Page } from 'playwright';
import { SITE_BASE } from '../core/types.js';
import {
  createBrowserTransport,
  type BrowserTransport,
} from '../browser/browserTransport.js';
import { ObscuraBrowserSession, type TurnstileWaitResult } from '../browser/obscura.js';
import type { AppDatabase } from '../db.js';
import { getObscuraTransportMode, type ObscuraTransportMode } from '../network/api-client.js';
import { handleChallengeLadder } from './challengeHandler.js';
import { normalizeKcCookieValue, verifyAndExchangeSession } from './cineplexClient.js';

const KC_COOKIE_NAME = '__Host-kc_session';

/**
 * Non-session cookies harvested from the browser jar and appended to direct-HTTP
 * Cookie headers so Cloudflare clearance / inventory affinity ride along.
 * The kc session itself is never duplicated here — it is passed explicitly by callers.
 */
const ENVELOPE_COOKIE_NAMES = new Set(['cf_clearance', '__cf_bm', 'kichole_inv_aff']);

/** Minimal session surface the manager relies on (also satisfied by test doubles). */
export interface ManagedObscuraSession {
  connect(): Promise<BrowserContext>;
  extractCookies(targetUrl: string): Promise<Array<{ name: string; value: string }>>;
  seedCookies(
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
  ): Promise<number>;
  waitForTurnstileVerification(
    page: Page,
    timeoutMs?: number,
    mountGraceMs?: number
  ): Promise<TurnstileWaitResult>;
  close(): Promise<void>;
}

export type VerifySessionFn = typeof verifyAndExchangeSession;

export interface ObscuraManagerOptions {
  db: AppDatabase;
  emit?: (event: string, data: unknown) => void;
  sessionFactory?: () => ManagedObscuraSession;
  verifySession?: VerifySessionFn;
}

export interface ObscuraRescueResult {
  ok: boolean;
  status: TurnstileWaitResult['status'];
  token?: string;
  error?: string;
  cookiesSynced?: boolean;
}

export interface ObscuraStatus {
  enabled: boolean;
  transportMode: ObscuraTransportMode;
  mode: 'off' | 'external-cdp' | 'embedded';
  connected: boolean;
  hasKcCookieInContext: boolean;
  fallbackCount: number;
  lastSyncAt?: string;
  lastWarmAt?: string;
  lastRescueAt?: string;
  lastRescueStatus?: TurnstileWaitResult['status'];
  lastError?: string;
}

export interface ObscuraWarmResult {
  ok: boolean;
  loadMs: number;
  error?: string;
}

export interface ObscuraSyncResult {
  updatedKc: boolean;
  cookieCount: number;
}

/**
 * Owns the persistent Obscura browser context used as the session/challenge guardian
 * around the fast direct-HTTP booking path: cookie sync in/out of the browser jar,
 * Cloudflare clearance warming, legitimate (human-verified) Turnstile rescue, and a
 * browser-stack transport for Cloudflare-blocked auth/checkout calls.
 *
 * Guardrails: never fabricates or replays Turnstile tokens; booking hot path stays on
 * direct HTTP; every failure degrades gracefully to the pre-Obscura behavior.
 */
export class ObscuraManager {
  private session: ManagedObscuraSession | null = null;
  private context: BrowserContext | null = null;
  private connecting: Promise<BrowserContext> | null = null;
  private transport: BrowserTransport | null = null;
  private extraCookieHeader = '';
  private contextHasKcCookie = false;
  private fallbackCount = 0;
  private periodicWarmTimer: ReturnType<typeof setInterval> | null = null;
  private reconnecting: Promise<void> | null = null;
  private lastSyncAt: string | undefined;
  private lastWarmAt: string | undefined;
  private lastRescueAt: string | undefined;
  private lastRescueStatus: TurnstileWaitResult['status'] | undefined;
  private lastError: string | undefined;

  constructor(private readonly options: ObscuraManagerOptions) {}

  getTransportMode(): ObscuraTransportMode {
    return getObscuraTransportMode();
  }

  isEnabled(): boolean {
    const mode = this.getTransportMode();
    if (mode === 'off') return false;
    return (
      mode === 'primary' ||
      process.env.USE_OBSCURA_FLOW === 'true' ||
      Boolean(process.env.OBSCURA_CDP_URL?.trim())
    );
  }

  getMode(): ObscuraStatus['mode'] {
    if (!this.isEnabled()) return 'off';
    return process.env.OBSCURA_CDP_URL?.trim() ? 'external-cdp' : 'embedded';
  }

  recordFallback(reason?: string): void {
    this.fallbackCount += 1;
    if (reason) this.lastError = reason;
  }

  startPeriodicWarm(intervalMs = 20 * 60_000): void {
    if (this.periodicWarmTimer || !this.isEnabled()) return;
    this.periodicWarmTimer = setInterval(() => {
      void (async () => {
        await this.warmClearance();
        await this.syncCookiesIntoSettings();
      })().catch(() => null);
    }, intervalMs);
    this.periodicWarmTimer.unref?.();
  }

  async ensureConnected(timeoutMs = 10_000): Promise<BrowserContext> {
    if (this.context) return this.context;
    return await Promise.race([
      this.getContext(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Obscura connect timed out after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);
  }

  private async reconnectWithBackoff(): Promise<void> {
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      for (const delayMs of [300, 1000, 2500]) {
        try {
          await new Promise((r) => setTimeout(r, delayMs));
          await this.getContext();
          await this.warmClearance().catch(() => null);
          return;
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
        }
      }
    })().finally(() => {
      this.reconnecting = null;
    });
    return this.reconnecting;
  }

  /**
   * Primary fetch implementation used by cineplexFetchClient when OBSCURA_TRANSPORT=primary.
   * Falls back to direct globalThis.fetch ONLY on transport/CDP errors — HTTP 4xx/5xx are returned as-is.
   */
  getPrimaryFetch(): typeof fetch {
    return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      try {
        const context = await this.ensureConnected(10_000);
        const transport = createBrowserTransport(context);
        const headers: Record<string, string> = {};
        if (init?.headers) {
          if (init.headers instanceof Headers) {
            init.headers.forEach((v, k) => {
              headers[k] = v;
            });
          } else if (Array.isArray(init.headers)) {
            for (const [k, v] of init.headers) headers[k] = String(v);
          } else {
            for (const [k, v] of Object.entries(init.headers)) {
              if (v !== undefined) headers[k] = String(v);
            }
          }
        }
        const browserRes = await transport(url, {
          method: init?.method,
          headers,
          body: typeof init?.body === 'string' ? init.body : undefined,
        });
        // Sync any Set-Cookie updates from the browser jar in the background
        void this.syncCookiesIntoSettings().catch(() => null);
        return new Response(browserRes.text, {
          status: browserRes.status,
          statusText: browserRes.ok ? 'OK' : 'Error',
          headers: browserRes.headers,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.isConnectionError(err)) {
          this.resetConnection();
          void this.reconnectWithBackoff();
        }
        this.recordFallback(`Primary transport fallback (${msg})`);
        return globalThis.fetch(input, init);
      }
    };
  }

  getSession(): ManagedObscuraSession | null {
    return this.session;
  }

  /** Lazily connect (and re-seed the stored login), reusing one context for the app lifetime. */
  async getContext(): Promise<BrowserContext> {
    if (!this.isEnabled()) {
      throw new Error(
        'Obscura flow is disabled (set USE_OBSCURA_FLOW=true or OBSCURA_CDP_URL to enable).'
      );
    }
    if (this.context) return this.context;
    if (!this.connecting) {
      const attempt = (async () => {
        const session =
          this.options.sessionFactory?.() ??
          new ObscuraBrowserSession({
            cdpUrl: process.env.OBSCURA_CDP_URL,
            monitorNetwork: true,
          });
        const context = await session.connect();
        this.session = session;
        this.context = context;
        this.lastError = undefined;
        // Re-seed the stored login into the fresh context so it starts signed-in.
        await this.seedCookiesFromSettings().catch((err: unknown) => {
          this.lastError = err instanceof Error ? err.message : String(err);
        });
        return context;
      })();
      this.connecting = attempt;
      void attempt
        .finally(() => {
          if (this.connecting === attempt) this.connecting = null;
        })
        .catch(() => null);
    }
    return this.connecting;
  }

  /** Inject the stored __Host-kc_session into the browser context so it starts logged-in. */
  async seedCookiesFromSettings(): Promise<boolean> {
    const cookieVal = normalizeKcCookieValue(this.options.db.getSettings().kcSessionCookie);
    if (!cookieVal) return false;
    const session = this.session ?? (await this.getContext(), this.session);
    if (!session) return false;
    const landed = await session.seedCookies([
      {
        name: KC_COOKIE_NAME,
        value: cookieVal,
        url: `${SITE_BASE}/`,
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    this.contextHasKcCookie = landed > 0;
    return landed > 0;
  }

  /**
   * Open starcineplex.com in the Obscura context so Cloudflare clearance cookies are
   * fresh. Managed challenges that auto-clear in the stealth context are awaited
   * briefly; interactive challenges are never bypassed.
   */
  async warmClearance(): Promise<ObscuraWarmResult> {
    try {
      const context = await this.getContext();
      const page = await context.newPage();
      const t0 = Date.now();
      try {
        await page.goto(`${SITE_BASE}/?lang=en`, {
          waitUntil: 'domcontentloaded',
          timeout: 25_000,
        });
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => null);
        // If a managed challenge appeared, give the stealth context a short window to
        // clear it legitimately. Interactive challenges time out here and surface later
        // via rescueTurnstile with a longer window.
        await this.session
          ?.waitForTurnstileVerification(page, 15_000)
          .catch(() => null);
        this.lastWarmAt = new Date().toISOString();
        return { ok: !page.isClosed(), loadMs: Date.now() - t0 };
      } finally {
        await page.close().catch(() => null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.isConnectionError(err)) this.resetConnection();
      this.lastError = message;
      return { ok: false, loadMs: 0, error: message };
    }
  }

  /**
   * Pull cookies from the browser jar: cf_clearance/__cf_bm/kichole_inv_aff become the
   * direct-HTTP envelope, and a fresher __Host-kc_session replaces the stored one — but
   * only after it verifies successfully, so a dead browser cookie never clobbers a
   * working pasted one.
   */
  async syncCookiesIntoSettings(): Promise<ObscuraSyncResult> {
    try {
      const session = this.session ?? (await this.getContext(), this.session);
      if (!session) return { updatedKc: false, cookieCount: 0 };
      const cookies = await session.extractCookies(SITE_BASE);
      return await this.applyCookiesList(cookies);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.isConnectionError(err)) this.resetConnection();
      this.lastError = message;
      return { updatedKc: false, cookieCount: 0 };
    }
  }

  private async applyCookiesList(
    cookies: Array<{ name: string; value: string }>
  ): Promise<ObscuraSyncResult> {
    this.extraCookieHeader = cookies
      .filter((c) => ENVELOPE_COOKIE_NAMES.has(c.name))
      .map((c) => `${c.name}=${c.value}`)
      .join('; ');

    let updatedKc = false;
    const kc = cookies.find((c) => c.name === KC_COOKIE_NAME);
    if (kc?.value && kc.value.trim().length > 10) {
      this.contextHasKcCookie = true;
      const storedVal = normalizeKcCookieValue(this.options.db.getSettings().kcSessionCookie);
      if (kc.value !== storedVal) {
        const verify = this.options.verifySession ?? verifyAndExchangeSession;
        const { authState } = await verify({ kcSessionCookie: kc.value });
        if (authState.authenticated) {
          this.options.db.updateSettings({ kcSessionCookie: kc.value, authState });
          updatedKc = true;
          this.options.emit?.('auth_updated', authState);
        }
      }
    }

    this.lastSyncAt = new Date().toISOString();
    return { updatedKc, cookieCount: cookies.length };
  }

  getExtraCookieHeader(): string {
    return this.extraCookieHeader;
  }

  /**
   * Feed human-captured cookies (e.g. a cf_clearance copied from the DevTools of a
   * browser that legitimately completed the check) directly into the direct-HTTP
   * envelope. Same filter as applyCookiesList; merges into the existing header
   * instead of clobbering unrelated names. Also best-effort seeds the live browser
   * jar so later browser-transport calls carry them. Never fabricates or replays
   * Turnstile tokens — only carries cookies a human already obtained.
   * Returns the count of accepted cookie names.
   */
  async injectEnvelopeCookies(cookies: Array<{ name: string; value: string }>): Promise<number> {
    const accepted = cookies.filter(
      (c) => ENVELOPE_COOKIE_NAMES.has(c.name) && Boolean(c.value?.trim())
    );
    if (accepted.length === 0) return 0;

    const merged = new Map<string, string>();
    for (const pair of this.extraCookieHeader.split('; ')) {
      const eq = pair.indexOf('=');
      if (eq > 0) merged.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    for (const c of accepted) merged.set(c.name, c.value.trim());
    this.extraCookieHeader = [...merged.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    this.lastSyncAt = new Date().toISOString();

    if (this.context) {
      await this.context
        .addCookies(
          accepted.map((c) => ({
            name: c.name,
            value: c.value.trim(),
            url: `${SITE_BASE}/`,
            secure: true,
          }))
        )
        .catch(() => null);
    }
    return accepted.length;
  }

  /**
   * Rescue path for HOLD_TURNSTILE_REQUIRED: open the show seats / checkout page in the
   * Obscura window, wait for legitimate (human or auto-cleared) Turnstile verification,
   * then sync the refreshed cookies. Never fabricates, replays, or bypasses tokens.
   */
  async rescueTurnstile(params: {
    taskId?: string;
    showId?: string;
    timeoutMs?: number;
  }): Promise<ObscuraRescueResult> {
    const timeoutMs =
      params.timeoutMs ?? Number(process.env.OBSCURA_CHALLENGE_TIMEOUT_MS ?? '120000');
    const target = params.showId
      ? `${SITE_BASE}/shows/${params.showId}/seats?lang=en`
      : `${SITE_BASE}/checkout?lang=en`;

    // Use external headed CDP browser when configured, or launch a visible Playwright window
    // when a GUI display is available so the authorized user can complete Turnstile manually.
    const useExternalCdp = Boolean(process.env.OBSCURA_CDP_URL?.trim());
    const hasGuiDisplay =
      process.platform !== 'linux' ||
      Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

    if (!useExternalCdp && !this.options.sessionFactory && hasGuiDisplay) {
      let visibleBrowser: import('playwright').Browser | null = null;
      try {
        const { chromium } = await import('playwright');
        visibleBrowser = await chromium.launch({ headless: false });
        const visibleCtx = await visibleBrowser.newContext({
          viewport: { width: 1180, height: 820 },
        });
        const cookieVal = normalizeKcCookieValue(this.options.db.getSettings().kcSessionCookie);
        if (cookieVal) {
          // __Host- prefixed cookies need URL-scoped CDP injection (no domain attribute).
          const cdpPage = await visibleCtx.newPage();
          const cdpClient = await visibleCtx.newCDPSession(cdpPage);
          try {
            await cdpClient.send('Network.setCookies', {
              cookies: [
                {
                  name: KC_COOKIE_NAME,
                  value: cookieVal,
                  url: `${SITE_BASE}/`,
                  secure: true,
                  httpOnly: true,
                  sameSite: 'Lax',
                },
              ],
            });
          } finally {
            await cdpClient.detach().catch(() => null);
          }
        }
        const page = await visibleCtx.newPage();
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => null);

        const res = await handleChallengeLadder(page, {
          humanTimeoutMs: timeoutMs,
          onHumanRequired: () => {
            this.options.emit?.('turnstile_challenge_started', {
              taskId: params.taskId,
              showId: params.showId,
            });
          },
        });
        this.lastRescueAt = new Date().toISOString();
        this.lastRescueStatus = res.status;

        if (res.status === 'verified') {
          const allCookies = await visibleCtx.cookies().catch(() => []);
          const sync = await this.applyCookiesList(
            allCookies.map((c) => ({ name: c.name, value: c.value }))
          ).catch(() => null);
          return {
            ok: true,
            status: res.status,
            token: res.token,
            cookiesSynced: Boolean(sync?.cookieCount),
          };
        }

        const errMsg =
          res.error ??
          (res.status === 'not_present'
            ? 'No Turnstile challenge appeared on the show page; verify directly on starcineplex.com if needed.'
            : `Turnstile rescue ${res.status}`);
        this.lastError = errMsg;
        return { ok: false, status: res.status, error: errMsg };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.lastError = message;
        this.lastRescueAt = new Date().toISOString();
        this.lastRescueStatus = 'failed';
        return { ok: false, status: 'failed', error: message };
      } finally {
        await visibleBrowser?.close().catch(() => null);
      }
    }

    try {
      const context = await this.getContext();
      const page = await context.newPage();
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => null);
        const res = await this.session!.waitForTurnstileVerification(page, timeoutMs, 3_000);
        this.lastRescueAt = new Date().toISOString();
        this.lastRescueStatus = res.status;
        const ok = res.status === 'verified';
        if (ok) {
          const sync = await this.syncCookiesIntoSettings().catch(() => null);
          return {
            ok: true,
            status: res.status,
            token: res.token,
            cookiesSynced: Boolean(sync?.cookieCount),
          };
        }
        const errMsg =
          res.error ??
          (res.status === 'not_present'
            ? 'Turnstile widget did not render in headless Obscura context; complete verification in a headed browser (OBSCURA_CDP_URL) or directly on starcineplex.com.'
            : `Turnstile rescue ${res.status}`);
        this.lastError = errMsg;
        return { ok: false, status: res.status, error: errMsg };
      } finally {
        await page.close().catch(() => null);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (this.isConnectionError(err)) this.resetConnection();
      this.lastError = message;
      this.lastRescueAt = new Date().toISOString();
      this.lastRescueStatus = 'failed';
      return { ok: false, status: 'failed', error: message };
    }
  }

  /**
   * Transport through the browser network stack, used only by the api-client fallback
   * for Cloudflare-blocked auth/checkout calls. Returns null when the flow is disabled
   * or no context is connected — never spawns a browser mid-request.
   */
  getBrowserTransport(): BrowserTransport | null {
    if (!this.isEnabled() || !this.context) return null;
    if (!this.transport) this.transport = createBrowserTransport(this.context);
    return this.transport;
  }

  status(): ObscuraStatus {
    return {
      enabled: this.isEnabled(),
      transportMode: this.getTransportMode(),
      mode: this.getMode(),
      connected: Boolean(this.context),
      hasKcCookieInContext: this.contextHasKcCookie,
      fallbackCount: this.fallbackCount,
      lastSyncAt: this.lastSyncAt,
      lastWarmAt: this.lastWarmAt,
      lastRescueAt: this.lastRescueAt,
      lastRescueStatus: this.lastRescueStatus,
      lastError: this.lastError,
    };
  }

  async close(): Promise<void> {
    if (this.periodicWarmTimer) {
      clearInterval(this.periodicWarmTimer);
      this.periodicWarmTimer = null;
    }
    const session = this.session;
    this.resetConnection();
    await session?.close().catch(() => null);
  }

  private resetConnection(): void {
    this.session = null;
    this.context = null;
    this.connecting = null;
    this.transport = null;
    this.contextHasKcCookie = false;
    this.extraCookieHeader = '';
  }

  private isConnectionError(err: unknown): boolean {
    const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
    return (
      msg.includes('target closed') ||
      msg.includes('browser has been closed') ||
      msg.includes('context or browser has been closed') ||
      msg.includes('cdp session closed') ||
      msg.includes('connection closed') ||
      msg.includes('websocket')
    );
  }
}
