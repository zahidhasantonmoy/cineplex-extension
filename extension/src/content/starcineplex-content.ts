import { calculateSeatsTotalPaisa, selectOptimalSeats } from '../lib/seatSelector';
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
const DOM_BOOKING_JOB_KEY = 'sc_dom_booking_job';
const CHECKOUT_HANDOFF_TTL_MS = 300_000;
const TURNSTILE_ALERT_DELAY_MS = 8_000;
const MAX_LOCK_ATTEMPTS = 5;

interface PendingCheckoutConfig {
  phone: string;
  paymentMethod: PaymentMethod;
  autoClickPay: boolean;
  createdAt: number;
}

interface DomBookingJob {
  showId: string;
  seatIds: string[];
  secondarySeatIds?: string[];
  count: number;
  category: string;
  zone: SeatZone;
  fallbackToAnyCategory: boolean;
  allowNonContiguous: boolean;
  reason: string;
  createdAt: number;
}

function showHud(
  mode: 'api' | 'dom',
  step: string,
  detail: string,
  tone: 'info' | 'warn' | 'success' | 'error' = 'info'
): void {
  try {
    let host = document.getElementById('sc-autobooker-hud-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'sc-autobooker-hud-host';
      host.style.cssText =
        'position:fixed;bottom:16px;right:16px;z-index:2147483647;font-family:system-ui,-apple-system,sans-serif;';
      document.documentElement.appendChild(host);
    }
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    shadow.textContent = '';

    const box = document.createElement('div');
    const borderCol =
      tone === 'success' ? '#34d399' : tone === 'warn' ? '#fbbf24' : '#f43f5e';
    box.style.cssText = `min-width:260px;max-width:340px;background:rgba(9,9,11,0.94);color:#f4f4f5;border:1.5px solid ${borderCol};border-radius:14px;padding:10px 14px;box-shadow:0 12px 32px rgba(0,0,0,0.55);backdrop-filter:blur(8px);`;

    const header = document.createElement('div');
    header.style.cssText =
      'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;';

    const badge = document.createElement('span');
    badge.textContent = mode === 'dom' ? 'DOM FALLBACK' : 'API MODE';
    badge.style.cssText = `font-size:10px;font-weight:800;letter-spacing:0.06em;padding:2px 7px;border-radius:999px;background:${
      mode === 'dom' ? '#f59e0b' : '#10b981'
    };color:#09090b;`;

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.textContent = '×';
    closeBtn.style.cssText =
      'background:none;border:none;color:#a1a1aa;font-size:16px;cursor:pointer;line-height:1;padding:0 2px;';
    closeBtn.addEventListener('click', () => host?.remove());

    header.appendChild(badge);
    header.appendChild(closeBtn);

    const titleEl = document.createElement('div');
    titleEl.textContent = step;
    titleEl.style.cssText = 'font-size:12px;font-weight:700;color:#ffffff;';

    const detailEl = document.createElement('div');
    detailEl.textContent = detail;
    detailEl.style.cssText = 'font-size:11px;color:#d4d4d8;margin-top:2px;';

    box.appendChild(header);
    box.appendChild(titleEl);
    box.appendChild(detailEl);
    shadow.appendChild(box);

    void chrome.runtime
      .sendMessage({ type: 'DOM_HUD_EVENT', payload: { mode, step, detail } })
      .catch(() => {});
  } catch {
    // Ignore HUD render errors
  }
}

function reportContentError(
  title: string,
  message: string,
  source: 'content' | 'checkout' = 'content',
  notify = true
): void {
  showHud('dom', title, message, 'error');
  void chrome.runtime
    .sendMessage({
      type: 'RUNTIME_ERROR',
      payload: { title, message, source, notify },
    })
    .catch(() => {});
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
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-checked', 'aria-pressed', 'data-seat-state', 'class'],
    });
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
  if (!termsCheckbox) {
    const currentPath = window.location.pathname;
    if (currentPath.startsWith('/login')) {
      reportContentError(
        'Checkout Redirected to Login',
        'Session expired during checkout — please Sign In and retry.',
        'checkout',
        true
      );
    } else {
      reportContentError(
        'Checkout Page Not Ready',
        `Terms checkbox not found on ${currentPath}. Check the browser tab for errors.`,
        'checkout',
        true
      );
    }
    return;
  }

  // 1. Wait explicitly for the target payment method radio (methods load asynchronously!)
  showHud('dom', 'Checkout Auto-Fill', 'Selecting payment method & accepting terms...', 'info');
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
    reportContentError(
      'Bangla QR Option Unavailable',
      'Could not find Bangla QR payment radio on /checkout — select payment method manually.',
      'checkout',
      true
    );
    return;
  }

  // 2. Fill phone input ONLY if user provided a valid phone & field is empty
  if (config.phone && isValidBdPhone(config.phone)) {
    const phoneInput = await waitForElement<HTMLInputElement>(
      () =>
        document.querySelector<HTMLInputElement>('input#tenant-checkout-phone') ??
        document.querySelector<HTMLInputElement>('input[type="tel"]') ??
        document.querySelector<HTMLInputElement>('input[name*="phone" i]') ??
        document.querySelector<HTMLInputElement>('input[placeholder*="mobile" i]') ??
        document.querySelector<HTMLInputElement>('input[placeholder*="phone" i]'),
      3_000
    );
    if (phoneInput) {
      if (!phoneInput.value.trim()) {
        setReactInputValue(phoneInput, config.phone);
      }
    } else {
      reportContentError(
        'Phone Input Not Found',
        'Could not locate the mobile number field on /checkout — enter your number manually.',
        'checkout',
        true
      );
    }
  }

  // 3. Accept terms checkbox
  if (!termsCheckbox.checked) {
    termsCheckbox.click();
  }

  // 4. Optional auto-click Pay (verify selected radio & click Pay the exact ms React enables it!)
  if (!config.autoClickPay) return;

  const finalRadio = findTargetRadio();
  if (finalRadio && finalRadio.getAttribute('aria-checked') !== 'true') {
    finalRadio.click();
    await waitForElement<HTMLButtonElement>(() => {
      const el = findTargetRadio();
      return el && el.getAttribute('aria-checked') === 'true' ? el : null;
    }, 1500);
  }

  const payButton = await waitForElement<HTMLButtonElement>(() => {
    const b =
      document.querySelector<HTMLButtonElement>('button[aria-label^="Pay "]') ??
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((el) =>
        /^\s*Pay\s+৳/i.test(el.textContent ?? '')
      ) ??
      null;
    return b && !b.disabled ? b : null;
  }, 3_000);

  if (payButton && !payButton.disabled) {
    showHud('dom', 'Submitting Checkout', 'Clicking Pay button now...', 'success');
    payButton.click();

    const payDeadline = Date.now() + 8_000;
    while (Date.now() < payDeadline) {
      if (!window.location.pathname.startsWith('/checkout')) {
        return;
      }
      const alertNode = document.querySelector<HTMLElement>('[role="alert"], .text-destructive');
      const alertText = alertNode?.textContent?.trim();
      if (alertText && alertText.length > 5 && /error|fail|expired|invalid|could not|required/i.test(alertText)) {
        reportContentError('Checkout Error', alertText.slice(0, 180), 'checkout', true);
        return;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    reportContentError(
      'Checkout Submit Stalled',
      'Clicked Pay on /checkout, but payment page did not load within 8s. Check the browser tab.',
      'checkout',
      true
    );
  } else {
    reportContentError(
      'Pay Button Disabled',
      'Auto-click Pay could not proceed because the Pay button is missing or disabled on /checkout.',
      'checkout',
      true
    );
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

let monitoredBanglaQrTxnId: string | null = null;

async function monitorBanglaQrOnReturnPage(): Promise<void> {
  if (!window.location.pathname.startsWith('/payment/return')) return;
  const params = new URLSearchParams(window.location.search);
  const txnId = params.get('txnId');
  const channel = params.get('channel');
  if (!txnId || channel !== 'banglaqr') return;
  if (monitoredBanglaQrTxnId === txnId) return;
  monitoredBanglaQrTxnId = txnId;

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
      seatIds?: string[];
      seats?: Array<string | { seatId?: string; label?: string }>;
      showId?: string;
      lockTicketId?: string;
      bookingId?: string;
    };
  };

  let lockTicketId: string | undefined;
  let showId: string | undefined;
  let seatIds: string[] = [];
  let seatCategory: string | undefined;
  let movieTitle: string | undefined;
  let venueName: string | undefined;
  let hallName: string | undefined;
  let format: string | undefined;
  let showDate: string | undefined;
  let showTime: string | undefined;

  const extractSeatList = (raw: unknown): string[] => {
    if (!Array.isArray(raw)) return [];
    return raw
      .map((item) => {
        if (typeof item === 'string') return item.trim();
        if (item && typeof item === 'object') {
          const o = item as { label?: string; seatId?: string; row?: string; column?: number | string };
          if (o.label) return String(o.label).trim();
          if (o.seatId) return String(o.seatId).trim();
          if (o.row && o.column !== undefined) return `${o.row}${o.column}`;
        }
        return '';
      })
      .filter(Boolean);
  };

  try {
    const rawCheckout = sessionStorage.getItem('tenant-direct-checkout');
    if (rawCheckout) {
      const parsed = JSON.parse(rawCheckout) as Record<string, unknown>;
      if (typeof parsed.lockTicketId === 'string') lockTicketId = parsed.lockTicketId;
      if (typeof parsed.showId === 'string') showId = parsed.showId;
      if (typeof parsed.category === 'string') seatCategory = parsed.category;
      if (typeof parsed.movieTitle === 'string') movieTitle = parsed.movieTitle;
      if (typeof parsed.venueName === 'string') venueName = parsed.venueName;
      if (typeof parsed.hallName === 'string') hallName = parsed.hallName;
      if (typeof parsed.format === 'string') format = parsed.format;
      if (typeof parsed.showDate === 'string') showDate = parsed.showDate;
      if (typeof parsed.showTime === 'string') showTime = parsed.showTime;
      seatIds = extractSeatList(parsed.seatIds ?? parsed.seats);
    }
  } catch {
    // ignore
  }

  const initial = await fetchQrStatus().catch(() => null);
  if (initial) {
    if (!lockTicketId) lockTicketId = initial.lockTicketId ?? initial.bookingId;
    if (!showId) showId = initial.showId;
    if (seatIds.length === 0) {
      seatIds = extractSeatList(initial.seatIds ?? initial.seats);
    }
  }

  const emitBanglaQrHandoff = (qrData: {
    qrPayload: string;
    amountPaisa?: number;
    payByUtc?: string;
    status?: string;
  }) => {
    void chrome.runtime
      .sendMessage({
        type: 'PAYMENT_HANDOFF_READY',
        payload: {
          channel: 'banglaqr',
          url: window.location.href,
          txnId,
          lockTicketId,
          showId,
          seatIds: seatIds.length > 0 ? seatIds : undefined,
          seatCategory,
          movieTitle,
          venueName,
          hallName,
          format,
          showDate,
          showTime,
          qrPayload: qrData.qrPayload,
          amountPaisa: qrData.amountPaisa,
          expiresAt: qrData.payByUtc,
          status: qrData.status ?? 'Pending',
          updatedAt: Date.now(),
        },
      })
      .catch(() => {});
  };

  let handoffSent = false;
  if (initial?.qrPayload) {
    handoffSent = true;
    emitBanglaQrHandoff({
      qrPayload: initial.qrPayload,
      amountPaisa: initial.amountPaisa,
      payByUtc: initial.payByUtc,
      status: initial.status,
    });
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
        if (!handoffSent && data.qrPayload) {
          handoffSent = true;
          if (!lockTicketId) lockTicketId = data.lockTicketId ?? data.bookingId;
          if (!showId) showId = data.showId;
          if (seatIds.length === 0) seatIds = extractSeatList(data.seatIds ?? data.seats);
          emitBanglaQrHandoff({
            qrPayload: data.qrPayload,
            amountPaisa: data.amountPaisa,
            payByUtc: data.payByUtc,
            status: data.status,
          });
        }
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
  secondarySeatIds?: string[];
  phone: string;
  paymentMethod: PaymentMethod;
  autoClickPay: boolean;
  forceDomMode?: boolean;
  requireConfirmBeforeCheckout?: boolean;
  maxTotalPaisa?: number;
  retryOptions?: {
    count: number;
    category: string;
    zone: SeatZone;
    fallbackToAnyCategory: boolean;
    allowNonContiguous?: boolean;
    pricing: ShowPricing[];
  };
}): Promise<BookingExecutionResponse> {
  const validation = validateBookingPayload(payload);
  if (!validation.valid) {
    return { ok: false, error: validation.error };
  }

  let candidateSeats = sanitizeSeatIds(payload.seatIds);

  const launchDomFallback = (reason: string): BookingExecutionResponse => {
    const job: DomBookingJob = {
      showId: payload.showId,
      seatIds: candidateSeats,
      secondarySeatIds: payload.secondarySeatIds,
      count: payload.retryOptions?.count ?? candidateSeats.length,
      category: payload.retryOptions?.category ?? 'any',
      zone: payload.retryOptions?.zone ?? 'middle',
      fallbackToAnyCategory: payload.retryOptions?.fallbackToAnyCategory ?? true,
      allowNonContiguous: payload.retryOptions?.allowNonContiguous ?? false,
      reason,
      createdAt: Date.now(),
    };
    sessionStorage.setItem(DOM_BOOKING_JOB_KEY, JSON.stringify(job));
    sessionStorage.setItem(
      AUTO_CHECKOUT_KEY,
      JSON.stringify({
        phone: (payload.phone ?? '').trim(),
        paymentMethod: payload.paymentMethod,
        autoClickPay: payload.autoClickPay,
        createdAt: Date.now(),
      } satisfies PendingCheckoutConfig)
    );
    const alreadyOnSeats = window.location.pathname.includes(`/shows/${payload.showId}/seats`);
    if (alreadyOnSeats) {
      showHud('dom', 'Turbo DOM Mode', `${reason} → Running on open seat map!`, 'warn');
      void resumeDomBookingIfPending();
      return { ok: true, checkoutNavigated: true, domFallbackReason: reason };
    }
    showHud('dom', 'Switching to DOM Mode', `${reason} → Opening seat map...`, 'warn');
    setTimeout(() => {
      window.location.href = `${SITE_BASE}/shows/${payload.showId}/seats`;
    }, 30);
    return { ok: true, checkoutNavigated: true, domFallbackReason: reason };
  };

  if (payload.forceDomMode) {
    return launchDomFallback('Force DOM Mode enabled');
  }

  const auth = await getBearerToken();
  if (!auth) {
    return {
      ok: false,
      error: 'Not logged in to starcineplex.com. Please sign in first and retry.',
    };
  }

  const excludedSeats = new Set<string>();
  let ticketId = crypto.randomUUID();

  // FR-06: Revalidate seat availability & total price immediately before locking
  let verifiedTotalPaisa = 0;
  try {
    const preCheckRes = await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/availability`, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (preCheckRes.ok && payload.retryOptions?.pricing?.length) {
      const preAvail = (await preCheckRes.json()) as AvailabilityResponse;
      const matchedSeats = preAvail.seats.filter((s) =>
        candidateSeats.includes(s.seatId.toUpperCase())
      );
      verifiedTotalPaisa = calculateSeatsTotalPaisa(matchedSeats, payload.retryOptions.pricing);
      if (
        payload.maxTotalPaisa &&
        payload.maxTotalPaisa > 0 &&
        verifiedTotalPaisa > payload.maxTotalPaisa
      ) {
        return {
          ok: false,
          error: `Revalidated price ৳${verifiedTotalPaisa / 100} exceeds cap ৳${payload.maxTotalPaisa / 100}.`,
        };
      }
    }
  } catch {
    return launchDomFallback('Availability API unreachable');
  }

  // High-traffic resilient lock loop: retries up to 5x on 409 seat-steal or 429/5xx bursts
  let locked = false;
  let lastError = 'Seat lock failed.';

  for (let attempt = 1; attempt <= MAX_LOCK_ATTEMPTS; attempt++) {
    let lockRes: Response;
    try {
      lockRes = await fetch(`${API_BASE}/inventory/api/shows/${payload.showId}/lock-seats`, {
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
    } catch {
      return launchDomFallback('Lock API network error');
    }

    if (lockRes.ok) {
      locked = true;
      break;
    }

    if (lockRes.status === 401) {
      return {
        ok: false,
        error: 'JWT session expired (401). Please Sign In again and retry.',
      };
    }

    if (lockRes.status === 403 || lockRes.status >= 500) {
      return launchDomFallback(`Lock API returned ${lockRes.status}`);
    }

    const errText = await lockRes.text().catch(() => '');
    if (errText.includes('HOLD_TURNSTILE_REQUIRED')) {
      return launchDomFallback('Turnstile security check required — tick Verify in browser');
    }
    lastError = `Seat lock failed (${lockRes.status}): ${errText || 'Seats may already be taken.'}`;

    // Peak-traffic 429 backoff retry
    if (lockRes.status === 429) {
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
        allowNonContiguous: payload.retryOptions.allowNonContiguous ?? false,
      });

      if (!nextPick || nextPick.seatIds.length === 0) {
        break;
      }
      if (
        payload.maxTotalPaisa &&
        payload.maxTotalPaisa > 0 &&
        nextPick.totalPaisa > payload.maxTotalPaisa
      ) {
        break;
      }
      verifiedTotalPaisa = nextPick.totalPaisa;
      candidateSeats = nextPick.seatIds;
      ticketId = crypto.randomUUID();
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
  }).catch(() => null);

  if (!extendRes) {
    return launchDomFallback('Extend lock network error');
  }
  if (!extendRes.ok) {
    if (extendRes.status === 401) {
      return {
        ok: false,
        error: 'JWT session expired during extend-lock (401). Please Sign In again.',
      };
    }
    if (extendRes.status === 403 || extendRes.status >= 500) {
      return launchDomFallback(`Extend lock returned ${extendRes.status}`);
    }
    const extErr = await extendRes.text().catch(() => '');
    return {
      ok: false,
      error: `Extend lock failed (${extendRes.status}): ${extErr || 'Could not extend seat hold.'}`,
    };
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

  if (payload.requireConfirmBeforeCheckout) {
    showHud(
      'api',
      'Split Seats Locked!',
      `Holding ${lockedSeats.join(', ')} — confirm in Side Panel to proceed to payment.`,
      'warn'
    );
    return {
      ok: true,
      hold: {
        showId: payload.showId,
        ticketId,
        seatIds: lockedSeats,
        expiresAt: extendData.extendedUntil,
        totalPaisa: verifiedTotalPaisa,
      },
      checkoutNavigated: false,
      requiresConfirmation: true,
    };
  }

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
      totalPaisa: verifiedTotalPaisa,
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

  if (message?.type === 'SHOW_STATUS_HUD' && message.payload) {
    const p = message.payload as { mode: 'api' | 'dom'; step: string; detail: string };
    showHud(p.mode ?? 'api', p.step, p.detail, p.mode === 'dom' ? 'warn' : 'success');
    sendResponse({ ok: true });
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

  if (message?.type === 'PROCEED_TO_CHECKOUT' && message.payload) {
    const p = message.payload as {
      phone: string;
      paymentMethod: PaymentMethod;
      autoClickPay: boolean;
    };
    sessionStorage.setItem(
      AUTO_CHECKOUT_KEY,
      JSON.stringify({
        phone: (p.phone ?? '').trim(),
        paymentMethod: p.paymentMethod,
        autoClickPay: p.autoClickPay,
        createdAt: Date.now(),
      } satisfies PendingCheckoutConfig)
    );
    showHud('api', 'Proceeding to Checkout', 'Navigating to /checkout?lang=en...', 'success');
    setTimeout(() => {
      window.location.href = `${SITE_BASE}/checkout?lang=en`;
    }, 60);
    sendResponse({ ok: true });
    return false;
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

async function resumeDomBookingIfPending(): Promise<void> {
  if (!window.location.pathname.includes('/seats')) return;
  const raw = sessionStorage.getItem(DOM_BOOKING_JOB_KEY);
  if (!raw) return;
  sessionStorage.removeItem(DOM_BOOKING_JOB_KEY);

  let job: DomBookingJob;
  try {
    job = JSON.parse(raw) as DomBookingJob;
  } catch {
    return;
  }
  if (Date.now() - job.createdAt > CHECKOUT_HANDOFF_TTL_MS) return;

  showHud('dom', 'DOM Seat Map Active', `Waiting for seat grid (${job.reason})...`, 'warn');

  const firstSeat = await waitForElement<HTMLButtonElement>(
    () => document.querySelector<HTMLButtonElement>('[role="grid"] button[role="gridcell"][data-seat-id]'),
    15_000
  );
  if (!firstSeat) {
    reportContentError('DOM Fallback Failed', 'Seat grid did not load in time on /seats.', 'content', true);
    return;
  }

  const domButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[role="grid"] button[role="gridcell"][data-seat-id]')
  );

  // Pick target seats if still available in DOM, otherwise compute best open seats from DOM
  const availableButtons = domButtons.filter(
    (btn) => btn.getAttribute('data-seat-state') === 'available' && !btn.disabled
  );
  const availMap = new Map<string, HTMLButtonElement>();
  for (const b of availableButtons) {
    const id = b.getAttribute('data-seat-id')?.toUpperCase();
    if (id) availMap.set(id, b);
  }

  const pickBestDomButtons = (
    pool: HTMLButtonElement[],
    needed: number,
    category: string,
    zone: SeatZone,
    fallbackAny: boolean
  ): HTMLButtonElement[] => {
    const catPool = pool.filter(
      (b) => category === 'any' || (b.getAttribute('data-category') ?? '').toLowerCase() === category.toLowerCase()
    );
    const activePool = catPool.length >= needed ? catPool : fallbackAny ? pool : catPool;
    if (activePool.length === 0) return [];

    // Group by row prefix (e.g., E10 -> row "E", col 10)
    const rowsMap = new Map<string, Array<{ btn: HTMLButtonElement; col: number }>>();
    const rowOrder: string[] = [];
    for (const btn of activePool) {
      const id = (btn.getAttribute('data-seat-id') ?? '').toUpperCase();
      const m = /^([A-Z]+)(\d+)$/.exec(id);
      const row = m ? m[1] : 'Z';
      const col = m ? Number.parseInt(m[2], 10) : 0;
      if (!rowsMap.has(row)) {
        rowsMap.set(row, []);
        rowOrder.push(row);
      }
      rowsMap.get(row)!.push({ btn, col });
    }

    const totalRows = Math.max(1, rowOrder.length);
    const rowScore = (idx: number) => {
      if (totalRows <= 1) return 0;
      const norm = idx / (totalRows - 1);
      if (zone === 'front') return norm;
      if (zone === 'back') return 1 - norm;
      return Math.abs(norm - 0.62); // middle / any -> sweet spot ~62% back
    };

    const rankedRows = rowOrder
      .map((row, idx) => ({ row, score: rowScore(idx), items: rowsMap.get(row)!.sort((a, b) => a.col - b.col) }))
      .sort((a, b) => a.score - b.score);

    // Try contiguous run closest to row center first
    for (const r of rankedRows) {
      if (r.items.length < needed) continue;
      const midCol = (r.items[0].col + r.items[r.items.length - 1].col) / 2;
      let bestRun: HTMLButtonElement[] | null = null;
      let bestDist = Infinity;
      for (let i = 0; i <= r.items.length - needed; i++) {
        let contiguous = true;
        for (let k = 1; k < needed; k++) {
          if (r.items[i + k].col !== r.items[i + k - 1].col + 1) {
            contiguous = false;
            break;
          }
        }
        if (!contiguous) continue;
        const runMid = (r.items[i].col + r.items[i + needed - 1].col) / 2;
        const dist = Math.abs(runMid - midCol);
        if (dist < bestDist) {
          bestDist = dist;
          bestRun = r.items.slice(i, i + needed).map((x) => x.btn);
        }
      }
      if (bestRun) return bestRun;
    }

    // Fallback: best-ranked row(s) closest to center
    const flat: HTMLButtonElement[] = [];
    for (const r of rankedRows) {
      const midCol = (r.items[0].col + r.items[r.items.length - 1].col) / 2;
      const sorted = [...r.items].sort((a, b) => Math.abs(a.col - midCol) - Math.abs(b.col - midCol));
      for (const item of sorted) {
        flat.push(item.btn);
        if (flat.length >= needed) return flat;
      }
    }
    return flat;
  };

  let toClick: HTMLButtonElement[] = [];
  if (job.seatIds.length > 0 && job.seatIds.every((id) => availMap.has(id.toUpperCase()))) {
    toClick = job.seatIds.map((id) => availMap.get(id.toUpperCase())!);
  } else if (
    job.secondarySeatIds &&
    job.secondarySeatIds.length > 0 &&
    job.secondarySeatIds.every((id) => availMap.has(id.toUpperCase()))
  ) {
    toClick = job.secondarySeatIds.map((id) => availMap.get(id.toUpperCase())!);
  } else {
    toClick = pickBestDomButtons(
      availableButtons,
      job.count,
      job.category,
      job.zone,
      job.fallbackToAnyCategory
    );
  }

  if (toClick.length === 0) {
    reportContentError('No Open Seats in DOM', 'All matching seats were taken on the seat map.', 'content', true);
    void chrome.runtime
      .sendMessage({
        type: 'DOM_BOOKING_FAILED_RESUME_SNIPER',
        payload: { showId: job.showId, reason: 'No Open Seats in DOM' },
      })
      .catch(() => {});
    return;
  }

  const plannedIds = toClick.map((b) => b.getAttribute('data-seat-id') ?? '').filter(Boolean);

  const isSeatsReadyToContinue = (): boolean => {
    const btn = document.querySelector<HTMLButtonElement>('button[aria-label^="Proceed to checkout"]');
    if (!btn || btn.disabled) return false;
    const label = btn.getAttribute('aria-label') ?? '';
    return !/with\s+0\s+seat/i.test(label);
  };

  const hasVisibleTurnstileWidget = (): boolean => {
    const container = document.querySelector<HTMLElement>(
      '[data-testid="tenant-seats-turnstile"], [role="group"][aria-label="Security check"]'
    );
    if (!container) return false;
    const rect = container.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  };

  // Star Cineplex requires Turnstile BEFORE tapping seats ("This show needs a quick security check before seats are held").
  // Wait briefly for passive Turnstile to auto-complete first, then alert the user if manual tick is needed.
  if (hasVisibleTurnstileWidget() && !hasTurnstileToken() && !isSeatsReadyToContinue()) {
    showHud('dom', 'Waiting for Security Check', `Verifying Turnstile before locking ${plannedIds.join(', ')}...`, 'info');
    const passiveDeadline = Date.now() + 2_500;
    while (Date.now() < passiveDeadline) {
      if (hasTurnstileToken() || !hasVisibleTurnstileWidget() || isSeatsReadyToContinue()) break;
      await new Promise((r) => setTimeout(r, 60));
    }

    if (hasVisibleTurnstileWidget() && !hasTurnstileToken() && !isSeatsReadyToContinue()) {
      const turnstileNode = document.querySelector<HTMLElement>(
        '[data-testid="tenant-seats-turnstile"], [role="group"][aria-label="Security check"]'
      );
      turnstileNode?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      void chrome.runtime.sendMessage({ type: 'FOCUS_SENDER_TAB' }).catch(() => {});
      void chrome.runtime
        .sendMessage({
          type: 'TURNSTILE_ATTENTION_REQUIRED',
          payload: { seatIds: plannedIds, showId: job.showId },
        })
        .catch(() => {});
      showHud(
        'dom',
        'Security Check Required',
        `Tick "Verify you are human" — Extension will immediately select ${plannedIds.join(', ')} & Checkout.`,
        'warn'
      );
      void chrome.runtime
        .sendMessage({
          type: 'RUNTIME_ERROR',
          payload: {
            title: 'Tick "Verify you are human" on /seats',
            message: `Complete the Turnstile checkbox on the page — seats ${plannedIds.join(', ')} will be selected & checked out immediately.`,
            source: 'content',
            notify: true,
          },
        })
        .catch(() => {});

      const deadline = Date.now() + 90_000;
      let passed = false;
      while (Date.now() < deadline) {
        if (hasTurnstileToken() || !hasVisibleTurnstileWidget() || isSeatsReadyToContinue()) {
          passed = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      if (!passed) {
        reportContentError(
          'Turnstile Timeout',
          'Security check was not completed within 90s. Tick Verify you are human and click Continue.',
          'content',
          true
        );
        return;
      }
    }

    showHud('dom', 'Security Check Verified!', `Selecting seats ${plannedIds.join(', ')}...`, 'success');
    // Allow React's Turnstile onSuccess callback to commit token state before tapping seats
    await new Promise((r) => setTimeout(r, 350));
  }

  // Re-query fresh seat buttons from the live DOM AFTER Turnstile finishes (React re-renders can detach old refs!)
  const clickedIds: string[] = [];
  for (const seatId of plannedIds) {
    const btn = document.querySelector<HTMLButtonElement>(
      `[role="grid"] button[role="gridcell"][data-seat-id="${seatId}"]`
    );
    if (!btn || btn.disabled || btn.getAttribute('data-seat-state') === 'sold') continue;
    clickedIds.push(seatId);
    btn.scrollIntoView({ block: 'nearest' });
    btn.style.outline = '2px solid #fbbf24';
    showHud('dom', `Selecting Seat ${seatId}`, `Locking ${clickedIds.join(', ')} in DOM...`, 'info');
    btn.click();
    await new Promise((r) => setTimeout(r, 120));
  }

  // If planned seats were sold during Turnstile wait, pick fresh best seats from live DOM
  if (clickedIds.length < job.count) {
    const liveOpen = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="grid"] button[role="gridcell"][data-seat-id]')
    ).filter(
      (b) =>
        b.getAttribute('data-seat-state') === 'available' &&
        !b.disabled &&
        !clickedIds.includes(b.getAttribute('data-seat-id') ?? '')
    );
    const extras = pickBestDomButtons(
      liveOpen,
      job.count - clickedIds.length,
      job.category,
      job.zone,
      job.fallbackToAnyCategory
    );
    for (const extraBtn of extras) {
      const eid = extraBtn.getAttribute('data-seat-id') ?? '';
      if (!eid) continue;
      clickedIds.push(eid);
      extraBtn.scrollIntoView({ block: 'nearest' });
      extraBtn.style.outline = '2px solid #fbbf24';
      extraBtn.click();
      await new Promise((r) => setTimeout(r, 120));
    }
  }

  const findContinueBtn = () => {
    const b =
      document.querySelector<HTMLButtonElement>('button[aria-label^="Proceed to checkout"]') ??
      Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((el) =>
        /^\s*Continue\s*$/i.test(el.textContent ?? '')
      ) ??
      null;
    return b && !b.disabled ? b : null;
  };

  const getHoldErrorBanner = (): string | null => {
    const text = document.body?.innerText ?? '';
    const m = /We could not hold[^\n.]+(?:\.[^\n]+)?/i.exec(text);
    return m ? m[0].trim() : null;
  };

  // Dismiss PWA install banner ("Add Star Cineplex to your home screen") if it overlaps bottom controls
  const dismissPwaInstallBanner = () => {
    const candidates = Array.from(document.querySelectorAll<HTMLElement>('div, section, aside'));
    const banner = candidates.find((el) =>
      /add star cineplex to your home screen/i.test(el.textContent ?? '')
    );
    if (!banner) return;
    const closeBtn = Array.from(banner.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) =>
        /close|dismiss/i.test(b.getAttribute('aria-label') ?? '') ||
        b.textContent?.trim() === '' ||
        b.textContent?.trim() === '×'
    );
    closeBtn?.click();
  };
  dismissPwaInstallBanner();

  // Up to 3 attempts: if Star Cineplex rejects Continue right after Turnstile
  // ("We could not hold ... Please tap the seat again, then Continue"), re-tap seats (or next open seats) & Continue.
  for (let attempt = 1; attempt <= 3; attempt++) {
    dismissPwaInstallBanner();
    const continueBtn = await waitForElement<HTMLButtonElement>(findContinueBtn, 8_000);
    if (!continueBtn) {
      reportContentError(
        'Continue Button Disabled',
        'Could not click Continue on /seats — verify seat selection or login state.',
        'content',
        true
      );
      return;
    }

    showHud('dom', 'Clicking Continue', `Proceeding to /checkout with ${clickedIds.join(', ')}...`, 'success');
    continueBtn.click();

    const navDeadline = Date.now() + 8_000;
    let holdError: string | null = null;
    while (Date.now() < navDeadline) {
      if (window.location.pathname.startsWith('/checkout')) {
        checkPendingCheckoutOnLoad();
        return;
      }
      holdError = getHoldErrorBanner();
      if (holdError) break;
      await new Promise((r) => setTimeout(r, 80));
    }

    if (holdError && attempt < 3 && (hasTurnstileToken() || !hasVisibleTurnstileWidget())) {
      showHud('dom', 'Re-tapping Seats', `${holdError} — re-selecting seats...`, 'warn');
      let selectedCount = 0;
      const nextClicked: string[] = [];
      for (const id of clickedIds) {
        const btn = document.querySelector<HTMLButtonElement>(
          `[role="grid"] button[role="gridcell"][data-seat-id="${id}"]`
        );
        if (btn && !btn.disabled && btn.getAttribute('data-seat-state') !== 'sold') {
          const isSelected =
            btn.getAttribute('aria-pressed') === 'true' ||
            btn.getAttribute('data-seat-state') === 'selected';
          if (!isSelected) {
            btn.click();
            await new Promise((r) => setTimeout(r, 80));
          }
          selectedCount += 1;
          nextClicked.push(id);
        }
      }
      // If any original seat was sold while completing Turnstile, pick next best zone/contiguous seats in DOM
      if (selectedCount < job.count) {
        const freshOpen = Array.from(
          document.querySelectorAll<HTMLButtonElement>('[role="grid"] button[role="gridcell"][data-seat-id]')
        ).filter(
          (b) =>
            b.getAttribute('data-seat-state') === 'available' &&
            !b.disabled &&
            !nextClicked.includes(b.getAttribute('data-seat-id') ?? '')
        );
        const replacements = pickBestDomButtons(
          freshOpen,
          job.count - selectedCount,
          job.category,
          job.zone,
          job.fallbackToAnyCategory
        );
        for (const fallbackBtn of replacements) {
          fallbackBtn.click();
          const fid = fallbackBtn.getAttribute('data-seat-id') ?? '';
          if (fid) nextClicked.push(fid);
          await new Promise((r) => setTimeout(r, 80));
        }
      }
      if (nextClicked.length > 0) {
        clickedIds.splice(0, clickedIds.length, ...nextClicked);
      }
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }

    reportContentError(
      holdError ? 'Seat Hold Rejected on /seats' : 'Checkout Navigation Timeout',
      holdError ?? 'Clicked Continue on /seats, but /checkout did not load within 8s.',
      'checkout',
      true
    );
    void chrome.runtime
      .sendMessage({
        type: 'DOM_BOOKING_FAILED_RESUME_SNIPER',
        payload: { showId: job.showId, reason: holdError ?? 'Checkout Navigation Timeout' },
      })
      .catch(() => {});
    return;
  }
}

function handleRouteTransition(): void {
  checkPendingCheckoutOnLoad();
  void resumeDomBookingIfPending();
  void monitorBanglaQrOnReturnPage();
}

function startSpaRouteWatcher(): void {
  let lastHref = window.location.href;
  const checkRoute = () => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      handleRouteTransition();
    }
  };
  window.addEventListener('popstate', checkRoute);
  setInterval(checkRoute, 80);
}

handleRouteTransition();
startSpaRouteWatcher();
