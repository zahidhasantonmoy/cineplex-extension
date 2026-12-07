import {
  API_BASE,
  SITE_BASE,
  type AuthCheckResponse,
  type BookingExecutionResponse,
  type PaymentMethod,
} from '../lib/types';
import {
  isTrustedExtensionSender,
  isValidBdPhone,
  isValidUuid,
  isWithinBudget,
  sanitizeSeatIds,
  validateBookingPayload,
} from '../lib/validators';

const AUTO_CHECKOUT_KEY = 'sc_autobooker_checkout';
const CHECKOUT_HANDOFF_TTL_MS = 120_000;

interface PendingCheckoutConfig {
  phone: string;
  paymentMethod: PaymentMethod;
  maxBudgetPaisa: number;
  autoClickPay: boolean;
  createdAt: number;
}

async function getBearerToken(): Promise<{ token: string; source?: string } | null> {
  const res = await fetch(`${SITE_BASE}/api/auth/token`, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { accessToken?: string; source?: string };
  if (!data.accessToken) return null;
  return { token: data.accessToken, source: data.source };
}

function setReactInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

function waitForElement<T extends Element>(
  predicate: () => T | null,
  timeoutMs = 15_000
): Promise<T | null> {
  return new Promise((resolve) => {
    const initial = predicate();
    if (initial) {
      resolve(initial);
      return;
    }
    const observer = new MutationObserver(() => {
      const found = predicate();
      if (found) {
        observer.disconnect();
        resolve(found);
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => {
      observer.disconnect();
      resolve(null);
    }, timeoutMs);
  });
}

function parseDisplayedPaisa(): number | null {
  const totalEl = document.querySelector<HTMLElement>('[data-testid="tenant-checkout-total"]');
  const text = totalEl?.textContent ?? '';
  const match = text.match(/৳\s*([\d,]+(?:\.\d{1,2})?)/);
  if (match) {
    const amount = Number.parseFloat(match[1].replace(/,/g, ''));
    if (Number.isFinite(amount)) return Math.round(amount * 100);
  }
  const payBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    /Pay\s+৳/i.test(b.textContent ?? '')
  );
  const btnMatch = payBtn?.textContent?.match(/৳\s*([\d,]+(?:\.\d{1,2})?)/);
  if (btnMatch) {
    const amount = Number.parseFloat(btnMatch[1].replace(/,/g, ''));
    if (Number.isFinite(amount)) return Math.round(amount * 100);
  }
  return null;
}

async function runAutoCheckoutHydration(config: PendingCheckoutConfig): Promise<void> {
  if (!isValidBdPhone(config.phone)) return;

  const termsCheckbox = await waitForElement<HTMLInputElement>(
    () =>
      document.querySelector<HTMLInputElement>('input#tenant-terms-accept') ??
      document.querySelector<HTMLInputElement>(
        'input[data-testid="tenant-checkout-terms-checkbox"]'
      ),
    15_000
  );
  if (!termsCheckbox) return;

  // 1. Select preferred payment method radio
  const targetLabel =
    config.paymentMethod === 'sslcommerz-banglaqr' ? /bangla\s*qr/i : /cards\s*&\s*more/i;
  const radios = Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="radio"]'));
  const targetRadio = radios.find((r) => targetLabel.test(r.textContent ?? ''));
  if (targetRadio && targetRadio.getAttribute('aria-checked') !== 'true') {
    targetRadio.click();
  }

  // 2. Fill phone input if present & empty
  const phoneInput = document.querySelector<HTMLInputElement>('input#tenant-checkout-phone');
  if (phoneInput && !phoneInput.value.trim()) {
    setReactInputValue(phoneInput, config.phone);
  }

  // 3. Accept terms checkbox
  if (!termsCheckbox.checked) {
    termsCheckbox.click();
  }

  // 4. Optional auto-click Pay (strictly guarded by Max Budget check)
  if (!config.autoClickPay) return;

  await new Promise((r) => setTimeout(r, 350));
  const displayedPaisa = parseDisplayedPaisa();
  if (displayedPaisa === null || !isWithinBudget(displayedPaisa, config.maxBudgetPaisa)) {
    return;
  }

  const payButton =
    document.querySelector<HTMLButtonElement>('button[aria-label^="Pay "]') ??
    Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /^\s*Pay\s+৳/i.test(b.textContent ?? '')
    );

  if (payButton && !payButton.disabled) {
    payButton.click();
  }
}

// Run one-time auto-checkout hydration when arriving on /checkout
function checkPendingCheckoutOnLoad(): void {
  if (!window.location.pathname.startsWith('/checkout')) return;
  const raw = sessionStorage.getItem(AUTO_CHECKOUT_KEY);
  if (!raw) return;
  sessionStorage.removeItem(AUTO_CHECKOUT_KEY);
  try {
    const parsed = JSON.parse(raw) as PendingCheckoutConfig;
    if (Date.now() - parsed.createdAt > CHECKOUT_HANDOFF_TTL_MS) return;
    void runAutoCheckoutHydration(parsed);
  } catch {
    // Ignore malformed handoff payload
  }
}

async function executeBooking(payload: {
  showId: string;
  seatIds: string[];
  phone: string;
  paymentMethod: PaymentMethod;
  maxBudgetPaisa: number;
  autoClickPay: boolean;
}): Promise<BookingExecutionResponse> {
  const validation = validateBookingPayload(payload);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  const auth = await getBearerToken();
  if (!auth) {
    return {
      ok: false,
      error: 'Not logged in to starcineplex.com. Please sign in first and retry.',
    };
  }

  const seats = sanitizeSeatIds(payload.seatIds);
  const ticketId = crypto.randomUUID();

  // Warm inventory affinity cookie (kichole_inv_aff)
  await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/availability`, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });

  // Step 1: Lock seats (4-minute hold)
  const lockRes = await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/lock-seats`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Authorization: `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      ticketId,
      bookingId: ticketId,
      seatIds: seats,
    }),
  });

  if (!lockRes.ok) {
    const errText = await lockRes.text().catch(() => '');
    return {
      ok: false,
      error: `Seat lock failed (${lockRes.status}): ${errText || 'Seats may already be taken.'}`,
    };
  }

  // Step 2: Extend lock (10-minute checkout hold)
  const extendRes = await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/extend-lock`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Authorization: `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      ticketId,
      seatIds: seats,
    }),
  });

  if (!extendRes.ok) {
    // Cleanup lock if extend fails
    await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/release-seats`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ticketId, bookingId: ticketId, seatIds: seats }),
    }).catch(() => {});
    return { ok: false, error: `Failed to extend seat lock (${extendRes.status}).` };
  }

  const extendData = (await extendRes.json()) as {
    extendedUntil: string;
    seatsExtended: string[];
    failedSeats?: string[];
  };

  const lockedSeats = extendData.seatsExtended?.length ? extendData.seatsExtended : seats;

  // Step 3: Seed Next.js checkout handoff + one-time auto-fill config
  sessionStorage.setItem(
    'tenant-direct-checkout',
    JSON.stringify({
      showId: payload.showId,
      seatIds: lockedSeats,
      seatLabels: lockedSeats,
      lockTicketId: ticketId,
      holdExpiresAt: extendData.extendedUntil,
    })
  );

  const pendingConfig: PendingCheckoutConfig = {
    phone: payload.phone,
    paymentMethod: payload.paymentMethod,
    maxBudgetPaisa: payload.maxBudgetPaisa,
    autoClickPay: payload.autoClickPay,
    createdAt: Date.now(),
  };
  sessionStorage.setItem(AUTO_CHECKOUT_KEY, JSON.stringify(pendingConfig));

  // Navigate to /checkout?lang=en shortly after returning response to extension
  setTimeout(() => {
    window.location.href = `${SITE_BASE}/checkout?lang=en`;
  }, 80);

  return {
    ok: true,
    hold: {
      showId: payload.showId,
      ticketId,
      seatIds: lockedSeats,
      expiresAt: extendData.extendedUntil,
      totalPaisa: 0,
    },
    checkoutNavigated: true,
  };
}

async function releaseHold(payload: {
  showId: string;
  ticketId: string;
  seatIds: string[];
}): Promise<{ ok: boolean; error?: string }> {
  if (!isValidUuid(payload.showId) || !isValidUuid(payload.ticketId)) {
    return { ok: false, error: 'Invalid showId or ticketId.' };
  }
  const seats = sanitizeSeatIds(payload.seatIds);
  if (seats.length === 0) {
    return { ok: false, error: 'No valid seats to release.' };
  }
  const auth = await getBearerToken();
  if (!auth) {
    return { ok: false, error: 'Not authenticated.' };
  }
  const res = await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/release-seats`, {
    method: 'POST',
    credentials: 'include',
    headers: {
      Authorization: `Bearer ${auth.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ticketId: payload.ticketId,
      bookingId: payload.ticketId,
      seatIds: seats,
    }),
  });
  if (!res.ok) {
    return { ok: false, error: `Release seats failed (${res.status}).` };
  }
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

  if (message?.type === 'CHECK_AUTH') {
    void getBearerToken()
      .then((auth): AuthCheckResponse => ({
        ok: true,
        authenticated: Boolean(auth),
        source: auth?.source,
      }))
      .catch((err): AuthCheckResponse => ({
        ok: false,
        authenticated: false,
        error: err instanceof Error ? err.message : 'Auth check failed',
      }))
      .then(sendResponse);
    return true;
  }

  if (message?.type === 'EXECUTE_BOOKING') {
    void executeBooking(message.payload)
      .catch((err): BookingExecutionResponse => ({
        ok: false,
        error: err instanceof Error ? err.message : 'Booking failed',
      }))
      .then(sendResponse);
    return true;
  }

  if (message?.type === 'RELEASE_HOLD') {
    void releaseHold(message.payload)
      .catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : 'Release failed',
      }))
      .then(sendResponse);
    return true;
  }

  return false;
});

checkPendingCheckoutOnLoad();
