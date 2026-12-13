import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import { resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const DIST_PATH = resolve(process.cwd(), 'dist');

test.describe('Star Cineplex Auto-Booker MV3 Real Extension E2E', () => {
  let context: BrowserContext;
  let userDataDir: string;
  let extensionId: string;

  test.beforeAll(async () => {
    userDataDir = mkdtempSync(resolve(tmpdir(), 'sc-ext-e2e-'));
    context = await chromium.launchPersistentContext(userDataDir, {
      headless: false,
      args: [
        '--headless=new',
        `--disable-extensions-except=${DIST_PATH}`,
        `--load-extension=${DIST_PATH}`,
      ],
    });

    // Wait for MV3 background service worker and extract live extensionId
    let [sw] = context.serviceWorkers();
    if (!sw) {
      sw = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    }
    const match = sw.url().match(/^chrome-extension:\/\/([a-z]{32})\//);
    expect(match, `Unexpected service worker URL: ${sw.url()}`).not.toBeNull();
    extensionId = match![1];
  });

  test.afterAll(async () => {
    await context?.close();
    if (userDataDir) {
      rmSync(userDataDir, { recursive: true, force: true });
    }
  });

  test('loads real sidepanel.html, syncs live Ki Chole API, tests mini seat map, validation, Sniper & content script bridge', async () => {
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];

    const sidepanel = await context.newPage();
    await sidepanel.setViewportSize({ width: 400, height: 860 });
    sidepanel.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    sidepanel.on('pageerror', (err) => pageErrors.push(err.message));

    // 1. Open real chrome-extension://<id>/sidepanel.html
    await sidepanel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
    await expect(sidepanel.getByRole('heading', { name: /Star Cineplex Auto-Booker/i })).toBeVisible();

    // 1b. Verify extension automatically opens starcineplex.com/showtimes & injects live HUD
    await expect
      .poll(() => context.pages().some((p) => p.url().includes('starcineplex.com/showtimes')), {
        timeout: 15_000,
      })
      .toBe(true);
    const showtimesPage = context
      .pages()
      .find((p) => p.url().includes('starcineplex.com/showtimes'))!;
    await expect
      .poll(
        async () =>
          showtimesPage.evaluate(() => Boolean(document.getElementById('sc-autobooker-hud-host'))),
        { timeout: 10_000 }
      )
      .toBe(true);

    // 2. Verify live catalog loads directly from https://api.kichole.com via MV3 host_permissions
    const branchSelect = sidepanel.locator('#branch-select');
    await expect
      .poll(async () => branchSelect.locator('option').count(), { timeout: 20_000 })
      .toBeGreaterThanOrEqual(9);

    const movieSelect = sidepanel.locator('#movie-select');
    await expect
      .poll(async () => movieSelect.locator('option').count(), { timeout: 20_000 })
      .toBeGreaterThanOrEqual(1);

    // Wait until a showtime & seat category populate (switch movie/branch if needed)
    const showtimeSelect = sidepanel.locator('#showtime-select');
    const categorySelect = sidepanel.locator('#category-select');
    await expect
      .poll(async () => showtimeSelect.locator('option').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(1);

    await expect
      .poll(async () => categorySelect.locator('option').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(2);

    // 3. Verify Smart Auto-Pick target seats & price appear
    await expect(sidepanel.getByText(/Target:/i)).toBeVisible({ timeout: 15_000 });

    // 4. Expand Live Mini Seat Map & verify open count + manual override
    await sidepanel.getByRole('button', { name: /Live Mini Seat Map/i }).click();
    await expect(sidepanel.getByText(/\d+\/\d+\s*open/i)).toBeVisible();
    const openSeatBtn = sidepanel
      .locator('button[aria-label^="Seat "][aria-label$=", Available"]')
      .first();
    await expect(openSeatBtn).toBeVisible({ timeout: 10_000 });
    await openSeatBtn.click();
    await expect(sidepanel.getByRole('button', { name: /Clear Picks/i })).toBeVisible();
    await sidepanel.getByRole('button', { name: /Clear Picks/i }).click();
    await expect(sidepanel.getByRole('button', { name: /Clear Picks/i })).toHaveCount(0);

    // 4b. Verify Auto-Sync (10s), BOTH Go to Login + Quick Login, Format selector, Schedule presets & sequential steps (1..6)
    await expect(sidepanel.getByRole('button', { name: /Auto \d+s/i }).first()).toBeVisible();
    await expect(sidepanel.getByRole('button', { name: /Go to Login/i })).toBeVisible();
    await expect(sidepanel.locator('#format-select')).toBeVisible();
    await expect(sidepanel.locator('#custom-target-date')).toBeVisible();
    await expect(sidepanel.locator('#hall-filter-select')).toBeVisible();
    await expect(sidepanel.locator('#time-window-select')).toBeVisible();
    await expect(sidepanel.locator('#allow-split-seats')).toBeVisible();
    await expect(sidepanel.locator('#max-total-bdt')).toBeVisible();
    await expect(sidepanel.locator('#force-dom-mode')).toBeVisible();
    await expect(sidepanel.locator('#max-budget')).toHaveCount(0);

    // Switch to Schedule Later tab and verify SC clock pill, Pre-Fire Lead, Measure, and Confirmation Modal
    await expect(sidepanel.locator('[data-testid="server-clock-pill"]')).toBeVisible();
    await sidepanel.getByRole('button', { name: /^Schedule Later$/i }).click();
    await expect(sidepanel.locator('#schedule-launch-input')).toBeVisible();
    await expect(sidepanel.locator('[data-testid="pre-fire-lead-input"]')).toHaveValue('350');
    await sidepanel.getByRole('button', { name: /\+5 min/i }).click();
    await expect(sidepanel.locator('#schedule-launch-input')).not.toHaveValue('');
    await sidepanel.getByRole('button', { name: /^Arm Schedule$/i }).click();
    await expect(sidepanel.locator('[data-testid="schedule-confirm-modal"]')).toBeVisible();
    await sidepanel.locator('[data-testid="confirm-schedule-btn"]').click();
    await expect(sidepanel.locator('[data-testid="top-notification-center"]')).toBeVisible();
    await sidepanel.getByRole('button', { name: /^Cancel$/i }).click();
    await sidepanel.getByRole('button', { name: /^Start Now$/i }).click();

    // Verify 6-step sequential DOM order with Payment Handoff (Step 6) at the very bottom
    const stepOrder = await sidepanel.evaluate(() =>
      Array.from(document.querySelectorAll('[data-step]')).map((el) =>
        el.getAttribute('data-step')
      )
    );
    expect(stepOrder).toEqual(['1', '2', '3', '4', '5', '6']);

    // 5. Verify Checkout form validation (phone is OPTIONAL; no Max Budget)
    const phoneInput = sidepanel.locator('#checkout-phone');
    await expect(phoneInput).toHaveValue('');
    await phoneInput.fill('012');
    await expect(phoneInput).toHaveClass(/border-rose-500/);
    await phoneInput.fill('');
    await expect(phoneInput).not.toHaveClass(/border-rose-500/);
    await phoneInput.fill('01712345678');
    await expect(phoneInput).not.toHaveClass(/border-rose-500/);

    const cardsBtn = sidepanel.getByRole('button', { name: /Cards & more/i });
    await cardsBtn.click();
    await expect(cardsBtn).toHaveAttribute('aria-pressed', 'true');

    const autoPayCheckbox = sidepanel.locator('#auto-click-pay');
    await autoPayCheckbox.check();
    await expect(autoPayCheckbox).toBeChecked();
    await autoPayCheckbox.uncheck();
    await expect(autoPayCheckbox).not.toBeChecked();

    // 6. Test REAL Service Worker START_SNIPER (Burst / Watch) -> STOP_SNIPER + Awake ON indicator
    const startBtn = sidepanel.getByRole('button', {
      name: /^(Burst|Watch|Sniper|Watch & Auto-Book Drop.*)$/i,
    });
    await startBtn.click();
    await expect(sidepanel.getByText('Awake ON', { exact: true })).toBeVisible({ timeout: 5_000 });
    const stopBtn = sidepanel.getByRole('button', { name: /^Stop/i });
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await stopBtn.click();
    await expect(sidepanel.getByText('Awake ON', { exact: true })).toHaveCount(0);

    // 7. Test REAL Quick Login Save + form fill on https://starcineplex.com/login
    await sidepanel.getByRole('button', { name: /Quick Login/i }).click();
    await sidepanel.locator('#quick-login-email').fill('test.autobooker@example.com');
    await sidepanel.locator('#quick-login-password').fill('TestPass123!');
    await sidepanel.locator('#remember-creds').check();
    await sidepanel.getByRole('button', { name: /^Save$/i }).click();
    await expect(sidepanel.getByRole('button', { name: /^Saved$/i })).toBeVisible();
    await sidepanel.getByRole('button', { name: /Fill & Auto Sign In/i }).click();

    await expect
      .poll(() => context.pages().some((p) => p.url().includes('starcineplex.com/login')), {
        timeout: 15_000,
      })
      .toBe(true);

    const loginPage = context.pages().find((p) => p.url().includes('starcineplex.com/login'))!;
    await loginPage.waitForTimeout(1600);
    await expect(loginPage.locator('input[name="email"]')).toHaveValue(
      'test.autobooker@example.com'
    );
    await expect(loginPage.locator('input[name="password"]')).toHaveValue('TestPass123!');

    // Clear saved test credentials
    await sidepanel.getByRole('button', { name: /Clear saved credentials/i }).click();

    // Also verify CHECK_AUTH bridge responds cleanly
    const authResponse = await sidepanel.evaluate(async () => {
      return await chrome.runtime.sendMessage({ type: 'CHECK_AUTH' });
    });
    expect(authResponse).toMatchObject({ ok: true, authenticated: false });

    // 8. Verify Standing Orders Dashboard is removed and Redacted Audit & Log records events
    await expect(sidepanel.getByTestId('standing-orders-dashboard')).toHaveCount(0);
    await sidepanel.getByRole('button', { name: /Redacted Audit & Log/i }).click();
    await expect(sidepanel.getByText(/Synced live catalog:/i).first()).toBeVisible();
    await expect(sidepanel.getByText(/Drop Watcher active/i).first()).toBeVisible();
    await expect(
      sidepanel.getByText(/Drop Watcher \/ Sniper stopped|Sniper paused: session expired/i).first()
    ).toBeVisible();

    // 9. Verify zero console / page errors and zero horizontal overflow
    const overflow = await sidepanel.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow).toBe(false);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
