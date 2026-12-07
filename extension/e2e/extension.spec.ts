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

    // 4. Expand Live Mini Seat Map & test manual seat override
    await sidepanel.getByRole('button', { name: /Live Mini Seat Map/i }).click();
    const openSeatBtn = sidepanel
      .locator('button[aria-label^="Seat "][aria-label$=", Available"]')
      .first();
    await expect(openSeatBtn).toBeVisible({ timeout: 10_000 });
    await openSeatBtn.click();
    await expect(sidepanel.getByRole('button', { name: /Clear manual \(1\)/i })).toBeVisible();
    await sidepanel.getByRole('button', { name: /Clear manual \(1\)/i }).click();
    await expect(sidepanel.getByRole('button', { name: /Clear manual/i })).toHaveCount(0);

    // 5. Verify Checkout form validation (phone, max budget cap, payment method, auto-click toggle)
    const phoneInput = sidepanel.locator('#checkout-phone');
    await phoneInput.fill('012');
    await expect(phoneInput).toHaveClass(/border-rose-500/);
    await phoneInput.fill('01712345678');
    await expect(phoneInput).not.toHaveClass(/border-rose-500/);

    const budgetInput = sidepanel.locator('#max-budget');
    await budgetInput.fill('100');
    await expect(sidepanel.getByText(/exceed your ৳100 safety cap/i)).toBeVisible();
    await budgetInput.fill('2000');
    await expect(sidepanel.getByText(/safety cap/i)).toHaveCount(0);

    const cardsBtn = sidepanel.getByRole('button', { name: /Cards & more/i });
    await cardsBtn.click();
    await expect(cardsBtn).toHaveAttribute('aria-pressed', 'true');

    const autoPayCheckbox = sidepanel.locator('#auto-click-pay');
    await autoPayCheckbox.check();
    await expect(autoPayCheckbox).toBeChecked();
    await autoPayCheckbox.uncheck();
    await expect(autoPayCheckbox).not.toBeChecked();

    // 6. Test REAL Service Worker START_SNIPER -> STOP_SNIPER + chrome.alarms
    const sniperBtn = sidepanel.getByRole('button', { name: /^Sniper$/i });
    await sniperBtn.click();
    const stopBtn = sidepanel.getByRole('button', { name: /^Stop$/i });
    await expect(stopBtn).toBeVisible({ timeout: 5_000 });
    await stopBtn.click();
    await expect(sidepanel.getByRole('button', { name: /^Sniper$/i })).toBeVisible({ timeout: 5_000 });

    // 7. Test REAL Content Script injection on https://starcineplex.com + CHECK_AUTH bridge
    const cineplexPage = await context.newPage();
    await cineplexPage.goto('https://starcineplex.com/showtimes', { waitUntil: 'domcontentloaded' });
    await cineplexPage.waitForTimeout(1000);

    const authResponse = await sidepanel.evaluate(async () => {
      return await chrome.runtime.sendMessage({ type: 'CHECK_AUTH' });
    });
    expect(authResponse).toMatchObject({ ok: true, authenticated: false });

    // 8. Verify Activity Log recorded live sync & sniper events
    await sidepanel.getByRole('button', { name: /Activity Log/i }).click();
    await expect(sidepanel.getByText(/Synced live catalog:/i)).toBeVisible();
    await expect(sidepanel.getByText(/Sniper active/i)).toBeVisible();
    await expect(sidepanel.getByText(/Sniper polling stopped/i)).toBeVisible();

    // 9. Verify zero console / page errors and zero horizontal overflow
    const overflow = await sidepanel.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth
    );
    expect(overflow).toBe(false);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
