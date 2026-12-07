# 04 — Hybrid Automatic Ticket Booking System Blueprint

This blueprint translates the live API and DOM findings into a production-ready **Hybrid (API-first + Playwright fallback)** architecture for automating Star Cineplex ticket bookings safely and reliably.

---

## 1. High-Level System Architecture

Use **pure HTTP calls** wherever endpoints are open REST APIs (speed, low memory, zero browser overhead) and **Playwright** strictly for the two browser-sensitive boundaries: **Turnstile-protected authentication** and **Next.js Server Action checkout initiation**.

```mermaid
flowchart TD
    subgraph API_Layer["Fast HTTP API Layer (Node.js / Python)"]
        M["1. Showtime Release Monitor\nGET /inventory/api/shows\nGET /catalog/api/movies, venues, halls"]
        S["2. Smart Seat Selector\nGET /shows/{id}/availability\nContiguous + Row + Tier Scoring"]
        L["3. Seat Lock & Token Manager\nGET /api/auth/token (50s cache)\nPOST /lock-seats -> POST /extend-lock"]
        P["5. Payment Watcher\nGET /ticketing/api/payments/banglaqr/{txnId}\nGET /ticketing/api/payments/intent/{txnId}"]
    end

    subgraph Browser_Layer["Playwright Browser Layer (Headed / Persistent Context)"]
        A["0. Auth Bootstrap (Human-in-the-Loop)\n/login + Cloudflare Turnstile\nExports __Host-kc_session cookie"]
        C["4. Checkout Handoff Runner\nInject sessionStorage['tenant-direct-checkout']\nNavigate -> /checkout?lang=en -> Click Pay"]
    end

    subgraph Notify["User Handoff Channel (Web UI / Telegram / Desktop)"]
        N1["Push SSLCommerz Link\nhttps://pay.sslcommerz.com/{session}\n(3-min Card Checkout)"]
        N2["Push Rendered Bangla QR Image\nFrom qrPayload (EMVCo)\n(Scan with bKash / Nagad / Bank App)"]
    end

    A -. "30-day session cookie" .-> L
    M -->|"Matching showtime opens"| S
    S -->|"Ranked seatIds[]"| L
    L -->|"10-min extended lockTicketId"| C
    C -->|"psp=sslcommerz"| N1
    C -->|"psp=sslcommerz-banglaqr"| P
    P -->|"qrPayload PNG"| N2
```

---

## 2. Component 1 — Showtime Release Monitor

### Responsibilities
- Continuously watch for newly added movies, dates, or showtimes matching user-defined rules (movie keyword/TMDB ID, preferred branches, date window, time window, formats `2D`/`3D`, hall tiers `VIP`/`Royal`/`Atmos`/`Regular`, minimum available seats).

### Implementation Pattern
1. **Bootstrap Reference Cache (refresh every 10–15 minutes):**
   - `GET https://api.kichole.com/catalog/api/venues` → Map `shortCode` (`BSC`, `SKS`, `SNY`, `CPU`, etc.) to `venueId`.
   - `GET https://api.kichole.com/catalog/api/halls` → Map `hallId` to `{ name, tier, capacity }`.
   - `GET https://api.kichole.com/catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001` → Resolve target `movieId`(s) by `slug`, `tmdbId`, or fuzzy match on `title.en`.
   - `GET https://api.kichole.com/ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window` → Detect schedule horizon changes.
2. **Active Show Poller:**
   - Poll `GET https://api.kichole.com/inventory/api/shows` (or `?movieId={movieId}` once the target movie exists in catalog).
   - Keep a `Set<string>` of previously processed `show.id` values (persisted in SQLite/JSON so restarts don't double-book).
   - Filter candidate shows:
     ```ts
     function isBookable(show: Show, rule: WatchRule, nowUtcMs: number): boolean {
       if (show.status !== 'Selling') return false;
       if (show.availableSeats < rule.seatCount) return false;
       if (show.effectiveSalesChannel === 'Counter') return false;
       if (rule.venueIds.length && !rule.venueIds.includes(show.venueId)) return false;
       if (rule.formats.length && !rule.formats.includes(show.format)) return false;

       // Parse Dhaka local showtime (UTC+06:00) and apply online cutoff (60m)
       const showStartMs = Date.parse(`${show.date}T${show.time}:00+06:00`);
       const cutoffMs = (show.effectiveOnlineSalesCutoffMinutes ?? 60) * 60_000;
       if (nowUtcMs >= showStartMs - cutoffMs) return false;

       // Optional price ceiling check (in paisa)
       if (rule.maxPricePaisa && show.priceRange.minPaisa > rule.maxPricePaisa) return false;
       return true;
     }
     ```
3. **Polling Cadence & Backoff:**
   - Idle watch: `30s ± 5s` jitter.
   - High-priority drop window (e.g., Thursday afternoon/evening when Star Cineplex publishes Friday schedules): `5s–10s` with jitter.
   - On HTTP `429` or `5xx`: exponential backoff (`15s → 30s → 60s → 120s`).

---

## 3. Component 2 — Smart Seat Selection Engine

Because `GET /inventory/api/shows/{showId}/availability` returns exact integer `(row, column)` coordinates and `category` per seat (with aisles encoded as missing column integers), your engine can make optimal geometric seat decisions purely in memory in <1 millisecond.

### Algorithm: Contiguous Seats + Preferred Row + Center Bias + Tier Fallback

```ts
interface Seat {
  seatId: string;
  row: string;
  column: number;
  category: string;
  status: 'Available' | 'Booked' | 'Locked' | string;
  onlineLocked: boolean;
  onlineHold: boolean;
  wheelchair: boolean;
}

interface SeatPreference {
  count: number;                    // 1..10 (Star Cineplex hard max = 10)
  tierPriority: string[];           // e.g. ['vip', 'semi-recliner', 'premium', 'regular']
  preferredRows?: string[];         // e.g. ['F', 'G', 'H', 'E', 'I'] (mid-to-back sweet spot)
  allowSplitFallback?: boolean;     // fallback if no contiguous block exists
  excludeWheelchair?: boolean;
}

function selectBestSeats(seats: Seat[], pref: SeatPreference): string[] | null {
  if (pref.count < 1 || pref.count > 10) throw new Error('Star Cineplex allows 1-10 seats.');

  // 1. Compute horizontal center of the auditorium from all seats
  const allCols = seats.map((s) => s.column);
  const hallCenterCol = (Math.min(...allCols) + Math.max(...allCols)) / 2;

  // 2. Group available seats by category -> row
  const available = seats.filter(
    (s) =>
      s.status === 'Available' &&
      !s.onlineLocked &&
      !s.onlineHold &&
      (!pref.excludeWheelchair || !s.wheelchair)
  );

  // 3. Try seat categories strictly in fallback priority order
  for (const tier of pref.tierPriority) {
    const tierSeats = available.filter((s) => s.category.toLowerCase() === tier.toLowerCase());
    if (tierSeats.length < pref.count) continue;

    // Group by row and sort ascending by column
    const byRow = new Map<string, Seat[]>();
    for (const seat of tierSeats) {
      const list = byRow.get(seat.row) ?? [];
      list.push(seat);
      byRow.set(seat.row, list);
    }

    const candidates: { seatIds: string[]; score: number }[] = [];

    for (const [row, rowSeats] of byRow.entries()) {
      rowSeats.sort((a, b) => a.column - b.column);

      // Find contiguous runs where column[i+1] - column[i] === 1 (respects physical aisles!)
      let run: Seat[] = [];
      const flushRun = () => {
        for (let i = 0; i <= run.length - pref.count; i++) {
          const slice = run.slice(i, i + pref.count);
          const avgCol = slice.reduce((acc, s) => acc + s.column, 0) / pref.count;
          const centerDist = Math.abs(avgCol - hallCenterCol);

          // Row preference bonus (lower index in preferredRows = higher score)
          const rowIdx = pref.preferredRows?.indexOf(row) ?? -1;
          const rowScore = rowIdx >= 0 ? (pref.preferredRows!.length - rowIdx) * 10 : 0;

          // Higher score wins: prefer requested rows, then closest to center
          const score = rowScore - centerDist;
          candidates.push({ seatIds: slice.map((s) => s.seatId), score });
        }
        run = [];
      };

      for (const seat of rowSeats) {
        if (run.length === 0 || seat.column === run[run.length - 1].column + 1) {
          run.push(seat);
        } else {
          flushRun();
          run = [seat];
        }
      }
      flushRun();
    }

    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score);
      return candidates[0].seatIds;
    }

    // Optional: non-contiguous fallback within the same tier if explicitly allowed
    if (pref.allowSplitFallback && tierSeats.length >= pref.count) {
      return tierSeats
        .sort((a, b) => Math.abs(a.column - hallCenterCol) - Math.abs(b.column - hallCenterCol))
        .slice(0, pref.count)
        .map((s) => s.seatId);
    }
  }

  return null;
}
```

### Notable Star Cineplex Seat-Map Nuances
- **No Orphan-Seat Penalty Needed:** Verified from the live seats JS bundle—Star Cineplex does **not** reject leaving a 1-seat gap next to booked seats.
- **Multi-Width Seats:** Check `seat.width` (normally `1`; couple/wide seats if introduced would have `width > 1`).
- **Aisle Accuracy:** Checking `column[i + 1] === column[i] + 1` automatically prevents splitting a group across an aisle gap!

---

## 4. Component 3 — Session, Token & Seat Lock Manager

### 4.1 Auth Session Bootstrap (Respecting Cloudflare Turnstile)
- **Never attempt to solve or bypass Cloudflare Turnstile programmatically.**
- Instead, provide a one-time `"Connect Star Cineplex Account"` flow:
  1. Launch a visible Playwright browser window (`headless: false`) to `https://starcineplex.com/login`.
  2. The user signs in manually (passing Turnstile naturally).
  3. Wait for `__Host-kc_session` cookie to appear on `https://starcineplex.com` and verify `GET /api/auth/me` returns `200 OK`.
  4. Persist the Playwright `storageState` (encrypted at rest, outside Git) — `__Host-kc_session` remains valid for **30 days**!

### 4.2 Token Cache & Refresh Worker
Mirror Star Cineplex's own verified token lifecycle:
- Cache `{ accessToken, fetchedAt }` in memory for **50 seconds** (JWT itself lasts 5 minutes).
- Before any `api.kichole.com` write call, fetch `GET https://starcineplex.com/api/auth/token` with `__Host-kc_session` if cache is stale.
- If `/api/auth/token` returns `401`:
  1. Call `POST https://starcineplex.com/api/auth/refresh` once with cookies.
  2. Retry `GET /api/auth/token`.
  3. If it still returns `401`, **trip a circuit breaker** (stop retrying!) and notify the user to re-authenticate via the visible login window.

### 4.3 Atomic Seat Lock, Conflict Retry & Clean Release
1. Generate a fresh UUID v4: `const lockTicketId = crypto.randomUUID()`.
2. Maintain a single HTTP cookie jar per booking attempt so `kichole_inv_aff` from `GET /availability` is sent on all lock calls.
3. Call `POST /inventory/api/shows/{showId}/lock-seats` with **all** chosen `seatIds` in one batch (`{ ticketId: lockTicketId, bookingId: lockTicketId, seatIds }`).
   - **On `200 OK`:** Record `expiresAt` (4-minute hold).
   - **On `409` / `410` / `422` (race condition—someone grabbed a seat milliseconds earlier):**
     - Immediately re-fetch `GET /shows/{showId}/availability`, exclude failed seats, re-run `selectBestSeats()`, and retry up to 3 times.
4. Immediately extend lock to 10 minutes before launching checkout:
   - `POST /inventory/api/shows/{showId}/extend-lock` with `{ ticketId: lockTicketId, seatIds }`.
   - Verify `failedSeats.length === 0` and capture `extendedUntil`.
5. **Failure Cleanup (`try / finally`):**
   - If any downstream step fails before payment initiation, **always** call `POST /inventory/api/shows/{showId}/release-seats` with `{ ticketId: lockTicketId, bookingId: lockTicketId, seatIds }` so you don't lock out your own retry or strand seats!

---

## 5. Component 4 — Checkout & Multi-Payment Handoff

Because `/checkout?lang=en` uses **Next.js Server Actions** whose `next-action` hash rotates on every Star Cineplex deployment, the **Hybrid Teleport Pattern** is both fastest and zero-maintenance:

### Step-by-Step Hybrid Checkout Handoff
1. Open a Playwright page with the saved authenticated `storageState` (`viewport: { width: 1280, height: 800 }`).
2. Navigate to `https://starcineplex.com/` (or intercept an empty same-origin document) and seed `sessionStorage`:
   ```ts
   await page.evaluate((payload) => {
     sessionStorage.setItem('tenant-direct-checkout', JSON.stringify(payload));
   }, {
     showId,
     seatIds,
     seatLabels: seatIds,
     lockTicketId,
     holdExpiresAt: extendedUntil,
   });
   ```
3. Navigate directly to `https://starcineplex.com/checkout?lang=en`.
   - The Next.js page automatically runs its current build's Order Validation Server Action, fetches `/payments/methods` and `/checkout-terms`, and displays the verified order total (`subtotalPaisa === totalPaisa`).
4. Verify the displayed total (`dd[data-testid="tenant-checkout-total"]`) matches your expected `shownTotalPaisa` (guards against last-minute pricing overrides).
5. Select payment method based on user preference:
   - **For bKash / Nagad / Bank Apps (Recommended for Mobile Notifications):** Click `button[role="radio"]:has-text("Bangla QR")`.
   - **For Visa / Mastercard / AMEX / Diners / Nexus:** Keep default `button[role="radio"]:has-text("Cards & more")`.
6. Fill `input#tenant-checkout-phone` (if empty) with the user's Bangladeshi mobile number (`/^01[3-9]\d{8}$/`), check `input[data-testid="tenant-checkout-terms-checkbox"]`, and click `button[aria-label^="Pay "]`.

### Handling the Two Payment Channels

#### Option A — Bangla QR (`sslcommerz-banglaqr`) — Best for Automated Push-to-Pay (bKash / Nagad)
1. Intercept the redirect to `/payment/return?txnId=kc_...&channel=banglaqr` and extract `txnId`.
2. Call `GET https://api.kichole.com/ticketing/api/payments/banglaqr/{txnId}` (Bearer JWT) to get:
   - `qrPayload`: Standard EMVCo Bangla QR string (`000201010212...`)
   - `payByUtc`: Exact expiry timestamp
   - `pollAfterMs`: `3000`
3. Render `qrPayload` into a crisp PNG QR code (using `qrcode` library) and send it instantly to the user via Telegram / WhatsApp / Web Dashboard with total amount (`amountPaisa / 100`) and countdown.
4. Poll `GET /ticketing/api/payments/banglaqr/{txnId}` every 3 seconds until `status === "Settled"` (confirmed! fetch booking via `GET /ticketing/api/bookings?userId={userId}`) or `payByUtc` expires.
5. **Switching to Card Without Losing Seats:** If the user wants to switch from Bangla QR to Card mid-flow, call:
   `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId={lockTicketId}&keepHold=true`
   — this cancels the QR intent while **preserving the 10-minute seat hold** so you can immediately re-initiate with `psp: "sslcommerz"`!

#### Option B — SSLCommerz Cards (`sslcommerz`)
1. Capture the redirected URL `https://pay.sslcommerz.com/<40-hex-session-key>`.
2. Immediately open/push that URL to the user's browser or notification channel (remember: SSLCommerz enforces a **3-minute gateway timer**!).
3. Poll `GET https://api.kichole.com/ticketing/api/payments/intent/{txnId}` every 3–5 seconds until `status` reaches a terminal state (`Settled`, `Failed`, or `Expired`).
4. Note: If the user cancels on SSLCommerz, Star Cineplex releases the seat lock; your orchestrator should detect `status === "Failed"` and stop polling.

---

## 6. Reliability, Security & Ethical Guardrails

1. **Zero Credential / Token Leaks:** Store `storageState` (containing `__Host-kc_session`) in an encrypted local vault or OS keychain, never in `.env` committed to Git or plaintext logs.
2. **Human-in-the-Loop for Auth & Payment:** Never attempt to defeat Cloudflare Turnstile, store raw CVV/OTP credentials, or auto-submit financial PINs. Automate discovery, seat selection, locking, and payment link/QR delivery; let the user authorize payment.
3. **Always Release Unwanted Holds:** Never hoard seats across multiple showtimes. Use `POST /release-seats` in error/timeout handlers so seats immediately return to the public pool.
4. **Respect Rate Limits:** Use jittered polling (`5s–60s`), respect HTTP `429 Retry-After`, reuse a single persistent HTTP keep-alive pool, and enforce the `401` circuit breaker.
5. **Confirm Price Before Paying:** Always cross-check `order.totalPaisa` against the user's configured maximum budget before clicking `Pay`.

---

## 7. Chrome Extension (Manifest V3 + TypeScript) Adaptation

If you are building this as a **Chrome Extension** (`manifest_version: 3`) running directly inside the user's authenticated browser session, you get **zero Turnstile friction** because `__Host-kc_session` and `kichole_inv_aff` are already managed by Chrome's cookie jar.

### Recommended MV3 Architecture
- **Background Service Worker (`background.ts`):**
  - Polls public endpoints (`GET /inventory/api/shows`, `GET /inventory/api/shows/{showId}/availability`) using `fetch()` (with `host_permissions: ["https://starcineplex.com/*", "https://api.kichole.com/*"]`).
  - Coordinates `chrome.tabs` navigation and `chrome.alarms` for showtime release monitoring.
- **Content Script (`content.ts`, injected on `https://starcineplex.com/*`):**
  - Exchanges the browser's `HttpOnly` `__Host-kc_session` cookie for a 5-min Bearer JWT via same-origin `fetch('/api/auth/token', { credentials: 'include' })`.
  - Calls `POST https://api.kichole.com/inventory/api/shows/{showId}/lock-seats` & `extend-lock` with `credentials: 'include'` (preserves `kichole_inv_aff` cookie) + `Authorization: Bearer <accessToken>`.
  - Seeds `sessionStorage.setItem('tenant-direct-checkout', ...)` and navigates `window.location.href = '/checkout?lang=en'`.

### React / Next.js DOM Manipulation Gotchas (Content Script)
Because `starcineplex.com` is a React App Router app, setting `input.value = '...'` directly does **not** trigger React's controlled `onChange` state. Always use the native prototype value setter + `input` event:

```ts
export function setReactInputValue(el: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

// Example: fill phone & accept terms on /checkout?lang=en
const phoneInput = document.querySelector<HTMLInputElement>('input#tenant-checkout-phone');
if (phoneInput && !phoneInput.value) {
  setReactInputValue(phoneInput, '017XXXXXXXX');
}
const termsCheckbox = document.querySelector<HTMLInputElement>('input#tenant-terms-accept');
if (termsCheckbox && !termsCheckbox.checked) {
  termsCheckbox.click();
}
```

### Waiting for Dynamic Seat Grid / Checkout Elements
Use a `MutationObserver` helper instead of fixed `setTimeout` delays:
```ts
export function waitForElement<T extends Element>(selector: string, timeoutMs = 10000): Promise<T> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<T>(selector);
    if (existing) return resolve(existing);

    const observer = new MutationObserver(() => {
      const found = document.querySelector<T>(selector);
      if (found) {
        observer.disconnect();
        resolve(found);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => {
      observer.disconnect();
      reject(new Error(`Timeout waiting for ${selector}`));
    }, timeoutMs);
  });
}
```
