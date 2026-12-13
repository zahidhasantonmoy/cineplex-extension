import type { BrowserContext, Page } from 'playwright';
import { SITE_BASE } from '../core/types.js';
import {
  createBrowserTransport,
  type BrowserTransport,
} from '../browser/browserTransport.js';
import { ObscuraBrowserSession, type TurnstileWaitResult } from '../browser/obscura.js';
import type { AppDatabase } from '../db.js';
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
  mode: 'off' | 'external-cdp' | 'embedded';
  connected: boolean;
  hasKcCookieInContext: boolean;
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
  private lastSyncAt: string | undefined;
  private lastWarmAt: string | undefined;
  private lastRescueAt: string | undefined;
  private lastRescueStatus: TurnstileWaitResult['status'] | undefined;
  private lastError: string | undefined;

  constructor(private readonly options: ObscuraManagerOptions) {}

  isEnabled(): boolean {
    return (
      process.env.USE_OBSCURA_FLOW === 'true' || Boolean(process.env.OBSCURA_CDP_URL?.trim())
    );
  }

  getMode(): ObscuraStatus['mode'] {
    if (!this.isEnabled()) return 'off';
    return process.env.OBSCURA_CDP_URL?.trim() ? 'external-cdp' : 'embedded';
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
    const context = await this.getContext();
    await context.addCookies([
      {
        name: KC_COOKIE_NAME,
        value: cookieVal,
        url: `${SITE_BASE}/`,
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
    this.contextHasKcCookie = true;
    return true;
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
          await visibleCtx.addCookies([
            {
              name: KC_COOKIE_NAME,
              value: cookieVal,
              url: `${SITE_BASE}/`,
              secure: true,
              httpOnly: true,
              sameSite: 'Lax',
            },
          ]);
        }
        const page = await visibleCtx.newPage();
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => null);
        await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => null);

        const verifier = new ObscuraBrowserSession();
        const res = await verifier.waitForTurnstileVerification(page, timeoutMs, 3_000);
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
      mode: this.getMode(),
      connected: Boolean(this.context),
      hasKcCookieInContext: this.contextHasKcCookie,
      lastSyncAt: this.lastSyncAt,
      lastWarmAt: this.lastWarmAt,
      lastRescueAt: this.lastRescueAt,
      lastRescueStatus: this.lastRescueStatus,
      lastError: this.lastError,
    };
  }

  async close(): Promise<void> {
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
