import { ObscuraBrowserSession } from '../browser/obscura.js';
import { SITE_BASE } from '../core/types.js';
import type { ObscuraManager } from './obscuraManager.js';

let loginInProgress = false;

export function isBrowserLoginInProgress(): boolean {
  return loginInProgress;
}

export async function startInteractiveBrowserLogin(
  onCaptured: (kcSessionCookie: string) => Promise<void>,
  onError: (message: string) => void,
  options?: { obscuraManager?: ObscuraManager }
): Promise<{ started: boolean; error?: string }> {
  if (loginInProgress) {
    return {
      started: false,
      error: 'A browser sign-in window is already open. Complete sign-in in that window.',
    };
  }

  const managerEnabled = Boolean(options?.obscuraManager?.isEnabled());
  const useObscuraCdp =
    managerEnabled ||
    Boolean(process.env.OBSCURA_CDP_URL?.trim()) ||
    process.env.USE_OBSCURA_AUTH === 'true';

  if (
    !useObscuraCdp &&
    process.platform === 'linux' &&
    !process.env.DISPLAY &&
    !process.env.WAYLAND_DISPLAY
  ) {
    return {
      started: false,
      error:
        'No GUI display detected on this Linux VPS (DISPLAY is unset). Paste __Host-kc_session from your browser DevTools, or configure OBSCURA_CDP_URL.',
    };
  }

  loginInProgress = true;

  void (async () => {
    let browser: import('playwright').Browser | null = null;
    let oneShotObscura: ObscuraBrowserSession | null = null;
    let sharedContextPage = false;
    let page: import('playwright').Page | null = null;
    /**
     * Embedded CDP contexts (obscura-node) return an empty list from Playwright's
     * context.cookies() even when the jar holds cookies, so capture goes through the
     * session's CDP-backed extractCookies when one owns the context.
     */
    let extractor: { extractCookies(url: string): Promise<Array<{ name: string; value: string }>> } | null =
      null;
    try {
      let context: import('playwright').BrowserContext;

      if (managerEnabled && options?.obscuraManager) {
        context = await options.obscuraManager.getContext();
        extractor = options.obscuraManager.getSession();
        page = await context.newPage();
        sharedContextPage = true;
      } else if (useObscuraCdp) {
        oneShotObscura = new ObscuraBrowserSession({
          cdpUrl: process.env.OBSCURA_CDP_URL,
          monitorNetwork: true,
        });
        extractor = oneShotObscura;
        context = await oneShotObscura.connect();
        page = await oneShotObscura.newPage();
      } else {
        const { chromium } = await import('playwright');
        browser = await chromium.launch({
          headless: false,
        });
        context = await browser.newContext({
          viewport: { width: 1100, height: 800 },
        });
        page = await context.newPage();
      }

      await page.goto(`${SITE_BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });

      // Wait for any Turnstile challenge if present before polling for session cookie
      const verifier = oneShotObscura ?? new ObscuraBrowserSession();
      const turnstileState = await verifier.waitForTurnstileVerification(page, 120_000);
      if (
        turnstileState.detected &&
        turnstileState.status !== 'verified' &&
        turnstileState.status !== 'not_present'
      ) {
        onError(turnstileState.error ?? `Turnstile verification ${turnstileState.status}.`);
        return;
      }

      const deadline = Date.now() + 3 * 60_000; // 3 minutes for user to sign in
      let capturedCookie = '';

      while (Date.now() < deadline && !page.isClosed()) {
        const cookies = extractor
          ? await extractor.extractCookies(SITE_BASE).catch(() => [])
          : await context.cookies(SITE_BASE).catch(() => []);
        const kc = cookies.find((c) => c.name === '__Host-kc_session' && c.value.trim().length > 10);
        if (kc) {
          capturedCookie = kc.value.trim();
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }

      if (capturedCookie) {
        await onCaptured(capturedCookie);
      } else {
        onError(
          page.isClosed()
            ? 'Browser sign-in window was closed before sign-in completed.'
            : 'Browser sign-in timed out after 3 minutes.'
        );
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : 'Failed to launch browser sign-in window.');
    } finally {
      loginInProgress = false;
      if (sharedContextPage && page) {
        await page.close().catch(() => null);
      }
      await oneShotObscura?.close().catch(() => null);
      await browser?.close().catch(() => null);
    }
  })();

  return { started: true };
}
