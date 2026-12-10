import { SITE_BASE } from '../core/types.js';
let loginInProgress = false;
export function isBrowserLoginInProgress() {
    return loginInProgress;
}
export async function startInteractiveBrowserLogin(onCaptured, onError) {
    if (loginInProgress) {
        return {
            started: false,
            error: 'A browser sign-in window is already open. Complete sign-in in that window.',
        };
    }
    if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
        return {
            started: false,
            error: 'No GUI display detected on this Linux VPS (DISPLAY is unset). Paste __Host-kc_session from your browser DevTools, or run with Xvfb/noVNC.',
        };
    }
    loginInProgress = true;
    void (async () => {
        let browser = null;
        try {
            const { chromium } = await import('playwright');
            browser = await chromium.launch({
                headless: false,
            });
            const context = await browser.newContext({
                viewport: { width: 1100, height: 800 },
            });
            const page = await context.newPage();
            await page.goto(`${SITE_BASE}/login`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
            const deadline = Date.now() + 3 * 60_000; // 3 minutes for user to sign in
            let capturedCookie = '';
            while (Date.now() < deadline && !page.isClosed()) {
                const cookies = await context.cookies(SITE_BASE);
                const kc = cookies.find((c) => c.name === '__Host-kc_session' && c.value.trim().length > 10);
                if (kc) {
                    capturedCookie = kc.value.trim();
                    break;
                }
                await new Promise((r) => setTimeout(r, 1500));
            }
            if (capturedCookie) {
                await onCaptured(capturedCookie);
            }
            else {
                onError(page.isClosed()
                    ? 'Browser sign-in window was closed before sign-in completed.'
                    : 'Browser sign-in timed out after 3 minutes.');
            }
        }
        catch (err) {
            onError(err instanceof Error ? err.message : 'Failed to launch browser sign-in window.');
        }
        finally {
            loginInProgress = false;
            await browser?.close().catch(() => null);
        }
    })();
    return { started: true };
}
