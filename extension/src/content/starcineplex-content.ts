import { selectOptimalSeats } from '../lib/seatSelector';
import {
  API_BASE,
  SITE_BASE,
  type AuthCheckResponse,
  type AvailabilityResponse,
  type BookingExecutionResponse,
  type PaymentMethod,
  type SeatZone,
  type ShowPricing,
} from '../lib/types';
import {
  isTrustedExtensionSender,
  isValidBdPhone,
  isValidUuid,
  sanitizeSeatIds,
  validateBookingPayload,
} from '../lib/validators';

const AUTO_CHECKOUT_KEY = 'sc_autobooker_checkout';
const CHECKOUT_HANDOFF_TTL_MS = 120_000;
const TURNSTILE_ALERT_DELAY_MS = 8_000;
const MAX_LOCK_ATTEMPTS = 5;

interface PendingCheckoutConfig {
  phone: string;
  paymentMethod: PaymentMethod;
  autoClickPay: boolean;
  createdAt: number;
}

async function getBearerToken(): Promise<{ token: string; source?: string } | null> {
  const fetchToken = () =>
    fetch(`${SITE_BASE}/api/auth/token`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });

  let res = await fetchToken();
  if (res.status === 401) {
    const refreshRes = await fetch(`${SITE_BASE}/api/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    }).catch(() => null);
    if (refreshRes?.ok) {
      res = await fetchToken();
    }
  }

  if (!res.ok) return null;
  const data = (await res.json()) as { accessToken?: string; source?: string };
  if (!data.accessToken) return null;
  return { token: data.accessToken, source: data.source };
}

async function getAuthenticatedEmail(): Promise<string | undefined> {
  try {
    const res = await fetch(`${SITE_BASE}/api/auth/me`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { user?: { email?: string }; email?: string };
    return data.user?.email ?? data.email;
  } catch {
    return undefined;
  }
}

/**
 * React 18/19 controlled-input setter: resets React's internal _valueTracker
 * and dispatches native InputEvent + change event so Next.js state always updates.
 */
function setReactInputValue(el: HTMLInputElement, value: string): void {
  el.focus();
  const prevValue = el.value;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);

  const tracker = (el as HTMLInputElement & { _valueTracker?: { setValue: (v: string) => void } })
    ._valueTracker;
  if (tracker) {
    tracker.setValue(prevValue === value ? '' : prevValue);
  }

  el.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: value,
    })
  );
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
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

function hasTurnstileToken(): boolean {
  const inputs = Array.from(
    document.querySelectorAll<HTMLInputElement>(
      'input[name="cf-turnstile-response"], input[id^="cf-chl-widget-"][id$="_response"]'
    )
  );
  return inputs.some((el) => (el.value ?? '').trim().length > 10);
}

async function runAutoCheckoutHydration(config: PendingCheckoutConfig): Promise<void> {
  const termsCheckbox = await waitForElement<HTMLInputElement>(
    () =>
      document.querySelector<HTMLInputElement>('input#tenant-terms-accept') ??
      document.querySelector<HTMLInputElement>(
        'input[data-testid="tenant-checkout-terms-checkbox"]'
      ),
    15_000
  );
  if (!termsCheckbox) return;

  // 1. Wait explicitly for the target payment method radio (methods load asynchronously!)
  const targetLabel =
    config.paymentMethod === 'sslcommerz-banglaqr' ? /bangla\s*qr/i : /cards\s*&\s*more/i;

  const findTargetRadio = () =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="radio"]')).find((r) =>
      targetLabel.test(r.textContent ?? '')
    ) ?? null;

  const targetRadio = await waitForElement<HTMLButtonElement>(findTargetRadio, 10_000);
  if (targetRadio) {
    if (targetRadio.getAttribute('aria-checked') !== 'true') {
      targetRadio.click();
    }
    // Wait until React commits aria-checked="true" before proceeding to Pay
    const confirmed = await waitForElement<HTMLButtonElement>(() => {
      const el = findTargetRadio();
      return el && el.getAttribute('aria-checked') === 'true' ? el : null;
    }, 3_000);
    if (!confirmed) {
      // Retry click once if hydration swallowed the first click
      findTargetRadio()?.click();
      await new Promise((r) => setTimeout(r, 300));
    }
  } else if (config.paymentMethod === 'sslcommerz-banglaqr') {
    // Never accidentally submit Card payment if user explicitly requested Bangla QR!
    return;
  }

  // 2. Fill phone input ONLY if user provided a valid phone & field is empty
  if (config.phone && isValidBdPhone(config.phone)) {
    const phoneInput = document.querySelector<HTMLInputElement>('input#tenant-checkout-phone');
    if (phoneInput && !phoneInput.value.trim()) {
      setReactInputValue(phoneInput, config.phone);
    }
  }

  // 3. Accept terms checkbox
  if (!termsCheckbox.checked) {
    termsCheckbox.click();
  }

  // 4. Optional auto-click Pay (verify selected radio one final time before clicking!)
  if (!config.autoClickPay) return;

  await new Promise((r) => setTimeout(r, 400));
  const finalRadio = findTargetRadio();
  if (finalRadio && finalRadio.getAttribute('aria-checked') !== 'true') {
    finalRadio.click();
    await new Promise((r) => setTimeout(r, 300));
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

async function fillLoginFormAndMonitorTurnstile(payload: {
  email: string;
  password: string;
}): Promise<{ ok: boolean; error?: string }> {
  const emailInput = await waitForElement<HTMLInputElement>(
    () =>
      document.querySelector<HTMLInputElement>('input[name="email"]') ??
      document.querySelector<HTMLInputElement>('input[type="email"]'),
    12_000
  );
  const passwordInput =
    document.querySelector<HTMLInputElement>('input[name="password"]') ??
    document.querySelector<HTMLInputElement>('input[type="password"]');

  if (!emailInput || !passwordInput) {
    return { ok: false, error: 'Login form inputs not found on page.' };
  }

  const applyCredentials = () => {
    const currentEmail =
      document.querySelector<HTMLInputElement>('input[name="email"]') ??
      document.querySelector<HTMLInputElement>('input[type="email"]');
    const currentPass =
      document.querySelector<HTMLInputElement>('input[name="password"]') ??
      document.querySelector<HTMLInputElement>('input[type="password"]');

    if (payload.email && currentEmail && currentEmail.value !== payload.email) {
      setReactInputValue(currentEmail, payload.email);
    }
    if (payload.password && currentPass && currentPass.value !== payload.password) {
      setReactInputValue(currentPass, payload.password);
    }
  };

  // Fill immediately + guard against Next.js hydration clearing email right after mount
  applyCredentials();
  setTimeout(applyCredentials, 400);
  setTimeout(applyCredentials, 1200);

  // Watch form submit so Side Panel auto-syncs right after user clicks Sign In
  const form =
    document.querySelector<HTMLFormElement>('form[data-testid="password-sign-in"]') ??
    emailInput.closest('form');
  if (form && !form.dataset.scWatcherAttached) {
    form.dataset.scWatcherAttached = '1';
    form.addEventListener('submit', () => {
      let attempts = 0;
      const pollId = setInterval(() => {
        attempts += 1;
        void getBearerToken().then((auth) => {
          if (auth) {
            clearInterval(pollId);
            void chrome.runtime.sendMessage({ type: 'LOGIN_COMPLETED' }).catch(() => {});
          } else if (attempts >= 12) {
            clearInterval(pollId);
          }
        });
      }, 1000);
    });
  }

  // Passive read-only monitor for Turnstile (NEVER touches/clicks/bypasses Turnstile).
  // Polls every 500ms: once Turnstile passes naturally, auto-clicks Sign In; alerts after 8s if manual needed.
  const startTime = Date.now();
  let alerted = false;
  let autoSubmitted = false;
  const turnstilePoll = setInterval(() => {
    if (!window.location.pathname.startsWith('/login')) {
      clearInterval(turnstilePoll);
      return;
    }

    if (hasTurnstileToken()) {
      clearInterval(turnstilePoll);
      void chrome.runtime.sendMessage({ type: 'LOGIN_TURNSTILE_READY' }).catch(() => {});

      if (!autoSubmitted) {
        autoSubmitted = true;
        applyCredentials();
        setTimeout(() => {
          const submitBtn =
            form?.querySelector<HTMLButtonElement>('button[type="submit"]') ??
            document.querySelector<HTMLButtonElement>('form button[type="submit"]');
          if (submitBtn && !submitBtn.disabled) {
            submitBtn.click();
          }
        }, 250);
      }
      return;
    }

    const elapsed = Date.now() - startTime;
    if (!alerted && elapsed >= TURNSTILE_ALERT_DELAY_MS) {
      alerted = true;
      void chrome.runtime
        .sendMessage({
          type: 'LOGIN_ALERT_TURNSTILE',
          message:
            'Cloudflare Turnstile needs manual verification — solve it and Sign In will auto-submit.',
        })
        .catch(() => {});
    }

    if (elapsed >= 60_000) {
      clearInterval(turnstilePoll);
    }
  }, 500);

  return { ok: true };
}

async function monitorBanglaQrOnReturnPage(): Promise<void> {
  if (!window.location.pathname.startsWith('/payment/return')) return;
  const params = new URLSearchParams(window.location.search);
  const txnId = params.get('txnId');
  const channel = params.get('channel');
  if (!txnId || channel !== 'banglaqr') return;

  const auth = await getBearerToken();
  if (!auth) return;

  const fetchQrStatus = async () => {
    const res = await fetch(`${API_BASE}/ticketing/api/payments/banglaqr/${encodeURIComponent(txnId)}`, {
      method: 'GET',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      qrPayload?: string;
      amountPaisa?: number;
      payByUtc?: string;
      status?: string;
    };
  };

  let lockTicketId: string | undefined;
  try {
    const rawCheckout = sessionStorage.getItem('tenant-direct-checkout');
    if (rawCheckout) {
      lockTicketId = (JSON.parse(rawCheckout) as { lockTicketId?: string }).lockTicketId;
    }
  } catch {
    // ignore
  }

  const initial = await fetchQrStatus().catch(() => null);
  if (initial?.qrPayload) {
    void chrome.runtime
      .sendMessage({
        type: 'PAYMENT_HANDOFF_READY',
        payload: {
          channel: 'banglaqr',
          url: window.location.href,
          txnId,
          lockTicketId,
          qrPayload: initial.qrPayload,
          amountPaisa: initial.amountPaisa,
          expiresAt: initial.payByUtc,
          status: initial.status ?? 'Pending',
          updatedAt: Date.now(),
        },
      })
      .catch(() => {});
  }

  let lastStatus = initial?.status ?? 'Pending';
  let polls = 0;
  const pollTimer = setInterval(() => {
    polls += 1;
    if (!window.location.pathname.startsWith('/payment/return') || polls > 240) {
      clearInterval(pollTimer);
      return;
    }
    void fetchQrStatus()
      .then((data) => {
        if (!data) return;
        const nextStatus = data.status ?? lastStatus;
        if (nextStatus !== lastStatus) {
          lastStatus = nextStatus;
          void chrome.runtime
            .sendMessage({
              type: 'PAYMENT_STATUS_UPDATE',
              payload: { txnId, status: nextStatus },
            })
            .catch(() => {});
        }
        if (nextStatus === 'Settled' || nextStatus === 'Failed' || nextStatus === 'Expired') {
          clearInterval(pollTimer);
        }
      })
      .catch(() => {});
  }, 3000);
}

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
  autoClickPay: boolean;
  retryOptions?: {
    count: number;
    category: string;
    zone: SeatZone;
    fallbackToAnyCategory: boolean;
    pricing: ShowPricing[];
  };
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

  let candidateSeats = sanitizeSeatIds(payload.seatIds);
  const excludedSeats = new Set<string>();
  const ticketId = crypto.randomUUID();

  // Warm inventory affinity cookie (kichole_inv_aff)
  await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/availability`, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json' },
  });

  // High-traffic resilient lock loop: retries up to 5x on 409 seat-steal or 429/5xx bursts
  let locked = false;
  let lastError = 'Seat lock failed.';

  for (let attempt = 1; attempt <= MAX_LOCK_ATTEMPTS; attempt++) {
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
        seatIds: candidateSeats,
      }),
    });

    if (lockRes.ok) {
      locked = true;
      break;
    }

    const errText = await lockRes.text().catch(() => '');
    lastError = `Seat lock failed (${lockRes.status}): ${errText || 'Seats may already be taken.'}`;

    // Peak-traffic 429 / 5xx backoff retry
    if (lockRes.status === 429 || lockRes.status >= 500) {
      const retryAfter = Number.parseInt(lockRes.headers.get('Retry-After') ?? '', 10);
      const waitMs = Number.isFinite(retryAfter)
        ? Math.min(1500, retryAfter * 1000)
        : 350 + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    // Seat-steal conflict (409/400): re-fetch live availability, exclude taken seats, pick next best!
    if ((lockRes.status === 409 || lockRes.status === 400) && payload.retryOptions) {
      candidateSeats.forEach((s) => excludedSeats.add(s.toUpperCase()));
      const availRes = await fetch(
        `${API_BASE}/inventory/api/shows/${payload.showId}/availability`,
        {
          method: 'GET',
          credentials: 'include',
          headers: { Accept: 'application/json' },
        }
      ).catch(() => null);

      if (!availRes?.ok) break;
      const avail = (await availRes.json()) as AvailabilityResponse;
      const remainingSeats = avail.seats.filter(
        (s) => !excludedSeats.has(s.seatId.toUpperCase())
      );
      const nextPick = selectOptimalSeats({
        seats: remainingSeats,
        pricing: payload.retryOptions.pricing,
        count: payload.retryOptions.count,
        category: payload.retryOptions.category,
        zone: payload.retryOptions.zone,
        fallbackToAnyCategory: payload.retryOptions.fallbackToAnyCategory,
      });

      if (!nextPick || nextPick.seatIds.length === 0) {
        break;
      }
      candidateSeats = nextPick.seatIds;
      continue;
    }

    break;
  }

  if (!locked) {
    return { ok: false, error: lastError };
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
      seatIds: candidateSeats,
    }),
  });

  if (!extendRes.ok) {
    await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/release-seats`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ticketId, bookingId: ticketId, seatIds: candidateSeats }),
    }).catch(() => {});
    return { ok: false, error: `Failed to extend seat lock (${extendRes.status}).` };
  }

  const extendData = (await extendRes.json()) as {
    extendedUntil: string;
    seatsExtended: string[];
    failedSeats?: string[];
  };

  const lockedSeats = extendData.seatsExtended?.length ? extendData.seatsExtended : candidateSeats;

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
    phone: (payload.phone ?? '').trim(),
    paymentMethod: payload.paymentMethod,
    autoClickPay: payload.autoClickPay,
    createdAt: Date.now(),
  };
  sessionStorage.setItem(AUTO_CHECKOUT_KEY, JSON.stringify(pendingConfig));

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

async function switchBanglaQrToCard(payload: {
  txnId: string;
  lockTicketId?: string;
  phone?: string;
}): Promise<{ ok: boolean; error?: string }> {
  const auth = await getBearerToken();
  if (!auth) {
    return { ok: false, error: 'Not authenticated.' };
  }

  let ticketId = payload.lockTicketId;
  if (!ticketId) {
    try {
      const raw = sessionStorage.getItem('tenant-direct-checkout');
      if (raw) {
        ticketId = (JSON.parse(raw) as { lockTicketId?: string }).lockTicketId;
      }
    } catch {
      // ignore
    }
  }

  const qs = new URLSearchParams({ keepHold: 'true' });
  if (ticketId) qs.set('lockTicketId', ticketId);

  const res = await fetch(
    `${API_BASE}/ticketing/api/payments/banglaqr/${encodeURIComponent(payload.txnId)}/switch?${qs.toString()}`,
    {
      method: 'POST',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${auth.token}`,
        Accept: 'application/json',
      },
    }
  );

  if (!res.ok) {
    return { ok: false, error: `Switch to Card failed (${res.status}).` };
  }

  const pendingConfig: PendingCheckoutConfig = {
    phone: (payload.phone ?? '').trim(),
    paymentMethod: 'sslcommerz',
    autoClickPay: true,
    createdAt: Date.now(),
  };
  sessionStorage.setItem(AUTO_CHECKOUT_KEY, JSON.stringify(pendingConfig));

  setTimeout(() => {
    window.location.href = `${SITE_BASE}/checkout?lang=en`;
  }, 80);

  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

  if (message?.type === 'CHECK_AUTH') {
    void getBearerToken()
      .then(async (auth): Promise<AuthCheckResponse> => {
        if (!auth) {
          return { ok: true, authenticated: false };
        }
        const email = await getAuthenticatedEmail();
        return {
          ok: true,
          authenticated: true,
          email,
          source: auth.source,
        };
      })
      .catch((err): AuthCheckResponse => ({
        ok: false,
        authenticated: false,
        error: err instanceof Error ? err.message : 'Auth check failed',
      }))
      .then(sendResponse);
    return true;
  }

  if (message?.type === 'FILL_LOGIN_FORM') {
    void fillLoginFormAndMonitorTurnstile(message.payload)
      .catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to fill login form',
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

  if (message?.type === 'SWITCH_QR_TO_CARD') {
    void switchBanglaQrToCard(message.payload)
      .catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : 'Switch to Card failed',
      }))
      .then(sendResponse);
    return true;
  }

  return false;
});

checkPendingCheckoutOnLoad();
void monitorBanglaQrOnReturnPage();
