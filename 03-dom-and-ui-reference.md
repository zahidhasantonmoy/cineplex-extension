# 03 — DOM & UI Manipulation Reference

This guide documents Star Cineplex's frontend runtime, browser storage state, verified Playwright/CSS selectors across every screen, seat-map DOM geometry, and Desktop (`1280×800`) vs. Mobile (`375×812`) differences.

---

## 1. Frontend Architecture & Browser Storage

| Layer | Implementation Details |
|---|---|
| **Framework** | Next.js App Router (React Server Components + Turbopack chunks at `/_next/static/chunks/turbopack-*.js`) |
| **Hydration Format** | RSC flight payloads (`self.__next_f.push(...)`); **no** legacy `__NEXT_DATA__` script tag |
| **Styling & Icons** | Tailwind CSS utility classes + Lucide inline SVGs; theme attributes `data-theme="star-cineplex"`, `data-branding-mode="locked-cinema"` |
| **Testability** | Excellent stability — almost all booking-critical controls carry semantic `data-testid`, `data-seat-*`, `role`, and `aria-*` attributes |

### Browser Cookies & Storage Keys
| Store | Key | Scope / Format | Purpose |
|---|---|---|---|
| **Cookie** | `__Host-kc_session` | `starcineplex.com` (`HttpOnly`, `Secure`, 30d) | Primary Keycloak-backed session cookie (HS256 JWT) |
| **Cookie** | `kc_hint` | `starcineplex.com` (`"1"`, JS-readable) | Tells Next.js client an active session exists so it calls `/api/auth/token` |
| **Cookie** | `kichole_inv_aff` | `api.kichole.com` (`HttpOnly`, `Secure`, `SameSite=None`) | Inventory service session affinity cookie |
| **`localStorage`** | `sc_branch` | Branch UUID string | Remembers user's selected branch (e.g., `"8be12859-1385-45b6-89da-46ab8154ea3d"`) |
| **`sessionStorage`** | `tenant-seat-intent` | `{"showId":"<uuid>","seatIds":["A01"]}` | Saved when an anonymous user clicks Continue -> restored on `/shows/{id}/seats?resume=1` after login |
| **`sessionStorage`** | `tenant-direct-checkout` | `{"showId":"<uuid>","seatIds":["A01"],"seatLabels":["A01"],"lockTicketId":"<uuid>","holdExpiresAt":"<iso-utc>"}` | **Critical handoff state** read by `/checkout?lang=en` on mount! |
| **`sessionStorage`** | `kichole-tenant-payment-{txnId}` | `{"lockTicketId":"<uuid>","movieTitle":"...","showFormat":"2D"}` | Saved immediately before navigating to `checkoutUrl` (SSLCommerz or Bangla QR return page) |

> [!TIP]
> **API-to-Playwright Teleport Trick:** If your automation locks and extends seats directly via HTTP (`lock-seats` + `extend-lock`), you can skip clicking seats in the DOM entirely! Just inject `sessionStorage.setItem("tenant-direct-checkout", JSON.stringify({ showId, seatIds, seatLabels, lockTicketId, holdExpiresAt }))` in an authenticated Playwright context and navigate straight to `https://starcineplex.com/checkout?lang=en`!

### DOM Route & Browser Storage Transition Diagram

```text
  [/] or [/showtimes]  (localStorage["sc_branch"])
     |  Click a[data-testid="tenant-showtime-chip"]
     v
  [/shows/{showId}/seats]  (Pure HTML grid: button[role="gridcell"][data-seat-id])
     |
     +-- If Anonymous -> Click Continue -> writes sessionStorage["tenant-seat-intent"]
     |     |
     |     v
     |   [/login?returnTo=...]  (form[data-testid="password-sign-in"] + Turnstile)
     |     |  Sets __Host-kc_session + kc_hint=1 -> redirects back to /seats?resume=1
     |     +---------------------------------------------+
     |                                                   |
     +-- If Logged In -> Seat click locks immediately <--+
           |  Click Continue -> POST /extend-lock -> writes sessionStorage["tenant-direct-checkout"]
           v
  [/checkout?lang=en]  (input#tenant-checkout-phone + input#tenant-terms-accept + Pay CTA)
     |  Writes sessionStorage["kichole-tenant-payment-{txnId}"]
     +--> psp="sslcommerz"          -> https://pay.sslcommerz.com/{40-hex-session}
     +--> psp="sslcommerz-banglaqr" -> /payment/return?txnId=...&channel=banglaqr
```

```mermaid
flowchart LR
    S1["/showtimes\nlocalStorage: sc_branch"] -->|Click showtime chip| S2["/shows/{id}/seats\nbutton[role=gridcell]"]
    S2 -->|Anon Continue\ntenant-seat-intent| S3["/login\nTurnstile + Password"]
    S3 -->|?resume=1\n__Host-kc_session| S2
    S2 -->|Auth Continue\ntenant-direct-checkout| S4["/checkout?lang=en\nPhone + Terms + Pay"]
    S4 -->|sslcommerz| S5["pay.sslcommerz.com\nCards (3m)"]
    S4 -->|sslcommerz-banglaqr| S6["/payment/return\nBangla QR (bKash/Nagad)"]
```

---

## 2. Screen-by-Screen Verified Selectors

### 2.1 Global Header & Navigation
| Element | Desktop (`1280×800`) Selector | Mobile (`375×812`) Selector |
|---|---|---|
| Primary Nav | `nav[aria-label="Primary"]` | *Hidden* — replaced by `nav[aria-label="Main navigation"]` (fixed bottom tab bar) |
| Buy Tickets CTA | `header a[href="/showtimes"]` (`BUY TICKETS`) | *Hidden in header*; use `nav[aria-label="Main navigation"] a[href="/showtimes"]` |
| My Tickets Link | `a[data-testid="header-my-tickets"]` (`href="/tickets"`) | `a[data-testid="bottom-nav-my-tickets"]` (`href="/tickets"`) |
| Mobile Drawer Toggle | *Hidden* | `button[aria-label="Open menu"][aria-controls="site-mobile-menu"]` |

### 2.2 Homepage (`/`) & Movie Cards
| Element | Selector | Notes |
|---|---|---|
| Hero Buy Tickets CTA | `main a[href^="/movies/"]` / `a[href="/showtimes"]` | Links to featured movie or full schedule |
| "Tonight at" Branch Dropdown | `select#tonight-branch` | Filters loaded shows client-side; no network request on change |
| Now Showing Movie Card Link | `main article.group a[href^="/movies/"]` | Opens `/movies/{slug}` |

### 2.3 Showtimes Schedule (`/showtimes`) & Movie Detail (`/movies/{slug}`)
| Element | Selector | Notes |
|---|---|---|
| Date Filter Buttons | `main button.pick` (e.g., `button.pick:has-text("Tue 08 Dec")`) | Active state: `[aria-pressed="true"]` and `.pick--on` |
| Branch Filter Buttons | `main button.pick` (e.g., `button.pick:has-text("Bashundhara City")`) | Active state: `[aria-pressed="true"]`. **Mobile caveat:** `"All branches"` button has `hidden sm:inline-flex` and is hidden on `375px`! |
| Bookable Showtime Chip | `a[data-testid="tenant-showtime-chip"][href^="/shows/"]` | Class `.stub`; `href="/shows/{showId}/seats"`; `aria-label="11:00 AM 2D"` |
| Format Badge (inside chip) | `span[data-testid="show-format-badge"][data-format="2D"]` | `data-format` is `"2D"` or `"3D"` |
| Closed Showtime Chip (`/showtimes`) | `span[data-testid="tenant-showtime-chip-closed"][aria-disabled="true"]` | Class `.stub.stub--closed`, `title="Booking closed"`, inner `span[data-testid="tenant-showtime-closed-label"]` |
| Started Showtime Chip (`/movies/{slug}`) | `button.stub.stub--closed[aria-label*="Started"]` | Non-clickable |

### 2.4 Seat Map (`/shows/{showId}/seats`)
The seat map is rendered using **pure HTML `<button role="gridcell">` elements** (not `<canvas>` and not an `<svg>` seat grid), making DOM inspection and Playwright clicks 100% deterministic.

| Element | Selector | Attributes / Behavior |
|---|---|---|
| Page Title | `h1[data-testid="tenant-seats-title"]` | Movie title & showtime heading |
| Seat Map Section | `section#seat-map` | `aria-label` displays count & max limit: `"Seat map for ... 0 of 10 seats selected."` |
| Toolbar | `div[data-testid="seat-map-toolbar"]` | Contains row jumper and zoom buttons |
| Jump to Row Select | `select[aria-label="Jump to row"]` | Scrolls target row into view |
| Zoom Controls | `button[aria-label="Zoom in"]`, `button[aria-label="Zoom out"]`, `button[aria-label="Fit the whole hall on screen"]` | On mobile (`375px`), Fit & Zoom Out start `disabled` |
| Legend Strip | `div[data-testid="seat-legend-strip"]` | Visual legend for Available / Selected / Sold |
| Screen Indicator | `div[data-testid="screen-indicator"]` | Screen orientation reference at top of grid |
| Category Band Headers | `div[data-testid="seat-category-band"]` | E.g., `"Premium ৳400"`, `"Semi Recliner ৳500"`, `"VIP ৳650"` |
| Seat Grid | `div[data-testid="seat-grid"][role="grid"]` | Contains row containers `div[role="row"]` |
| **Individual Seat Button** | `button[role="gridcell"][data-seat-id="A01"]` | Positioned absolutely (`left: <px>`) inside `div[role="row"]` |
| — Available Seat | `button[role="gridcell"][data-seat-state="available"][data-status="available"][aria-selected="false"]` | Clickable; no `aria-disabled` |
| — Selected Seat | `button[role="gridcell"][data-seat-state="selected"][aria-selected="true"]` | Renders brand star SVG mask inside button |
| — Sold / Booked Seat | `button[role="gridcell"][data-seat-state="sold"][data-status="booked"][aria-disabled="true"]` | Striped diagonal style. **Note:** HTML `disabled` attribute is NOT set—check `aria-disabled="true"` and `data-seat-state`! |
| — By Category | `button[role="gridcell"][data-category="premium"]` | Also `"regular"`, `"lounger"`, `"semi-recliner"`, `"vip"`, `"recliner"`, `"royal"` |
| Error / Conflict Alert | `p[data-testid="tenant-seats-notice"][role="alert"]` | Displays seat-taken (`409`), max-10 limit, or closed-show errors |
| Sticky Booking Bar | `div[role="region"][aria-label="Booking summary"]` | Fixed bottom bar showing selected seats, price, timer, and Continue button |
| Hold Countdown Timer | `p[data-testid="tenant-seat-hold-countdown"][role="timer"]` | Inside `div[data-testid="booking-bar-hold-countdown"]`; e.g., `"3:50 left"` |
| Selected Chips Container | `div[aria-label$="seat selected"], div[aria-label$="seats selected"]` | Lists currently selected seat labels |
| Continue CTA Button | `div[role="region"][aria-label="Booking summary"] button[aria-label^="Proceed to checkout"]` | Text `"Continue"`; clicking triggers `POST /extend-lock` (if logged in) or redirects to `/login` (if anon) |

#### Seat Button `aria-label` Format
Every seat button carries a self-describing accessible label:
```text
Row A seat A01, available, Premium, ৳400
Row A seat A01, selected, Premium, ৳400
Row N seat N10, sold, Premium, ৳400
```

#### Grid Geometry & Aisles
- Desktop (`1280×800`): 48px horizontal pitch per integer `column`, `44px × 44px` `<button>` hit target, `38px × 30px` inner pill.
- Mobile (`375×812`): Fits full hall width into `369px` (`scrollWidth === clientWidth === 375px`) by dynamically shrinking inline seat `<button>` dimensions down to `13px × 13px` (no CSS `transform: scale`). All `data-*` and `aria-*` selectors remain **100% identical**.

### 2.5 Login Wall (`/login`)
| Element | Selector | Notes |
|---|---|---|
| Sign-In Form | `form[data-testid="password-sign-in"]` | Handles email + password + Turnstile |
| Email Input | `input[name="email"][type="email"]` | `autocomplete="email"` |
| Password Input | `input[name="password"][type="password"]` | `autocomplete="current-password"` |
| Cloudflare Turnstile Token | `input[name="cf-turnstile-response"]` | Hidden input populated only after Turnstile verification completes (`id="cf-chl-widget-*_response"`) |
| Submit Button | `form[data-testid="password-sign-in"] button[type="submit"]` | Text `"SIGN IN"` |
| Forgot Password Link | `a[href^="/forgot-password"]` | Password reset flow |
| Sign-Up Link | `a[href^="/sign-up"]` | New account flow |

### 2.6 Checkout Page (`/checkout?lang=en`)
| Element | Selector | Notes |
|---|---|---|
| Checkout Hold Timer | `div[data-testid="tenant-checkout-timer"] span[data-testid="tenant-checkout-timer-value"]` | E.g., `"9:52 left"` |
| Order Summary Fields | `span[data-testid="tenant-checkout-show"]`, `span[data-testid="tenant-checkout-date"]`, `span[data-testid="tenant-checkout-hall"]`, `span[data-testid="tenant-checkout-seats"]`, `span[data-testid="tenant-checkout-venue"]` | Verified server-side via Checkout Server Action |
| Totals Section & Grand Total | `section[data-testid="tenant-checkout-totals"]`, `dd[data-testid="tenant-checkout-total"]` | Displays `৳400.00` (zero extra online fee) |
| Payment Method: Cards & more | `button[role="radio"]:has-text("Cards & more")` | `aria-checked="true"` by default (`psp: "sslcommerz"`) |
| Payment Method: Bangla QR | `button[role="radio"]:has-text("Bangla QR")` | `aria-checked="false"` by default (`psp: "sslcommerz-banglaqr"`) |
| Terms Checkbox (Required) | `input#tenant-terms-accept[data-testid="tenant-checkout-terms-checkbox"]` | Must be checked to enable Pay CTA |
| Expand Full Terms | `button[data-testid="tenant-checkout-terms-toggle"]` | Expands T&C accordion |
| E-Ticket SMS Phone Input | `input#tenant-checkout-phone[type="tel"]` (inside `div[data-testid="tenant-checkout-phone"]`) | Required when account has no saved phone (`/^01[3-9]\d{8}$/`); **not persisted** across checkouts |
| Pay / Submit CTA | `button[aria-label^="Pay "]` | E.g., `button[aria-label="Pay ৳400.00"]`; stays `disabled` until Terms checked AND phone valid |
| Cancel & Release CTA | `button[data-testid="tenant-checkout-cancel"]` | Text `"CANCEL AND RELEASE MY SEATS"` — calls `POST /release-seats` and clears `tenant-direct-checkout` |

### 2.7 Payment Return & In-Page Bangla QR (`/payment/return`)
- **Bangla QR Screen (`/payment/return?txnId=...&channel=banglaqr`):**
  - Heading: `"Scan to pay with Bangla QR"`
  - Instructions explicitly reference **bKash, Nagad, or bank apps**.
  - **"Pay another way" Button:** `button:has-text("Pay another way")` — calls `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId=...&keepHold=true` and returns to `/checkout?lang=en` with the seat hold intact!
- **SSLCommerz Hosted Gateway (`https://pay.sslcommerz.com/<40-hex-session>`):**
  - Displays a 3-minute countdown (`max_duration_min: "3"`).
  - Card tabs (Visa, Mastercard, AMEX, Diners Club, DBBL Nexus) + `"Pay with Bangla QR"` button.
  - Cancel link `"Go back to previous page"` releases the seats and returns to `/shows/{showId}/seats?lang=en&released=1`.

---

## 3. Desktop (`1280×800`) vs. Mobile (`375×812`) Gotchas for Automation

If you run Playwright/Puppeteer, **always force a desktop viewport (`{ width: 1280, height: 800 }`)** to avoid these verified mobile-only layout traps:

1. **`/showtimes` Hides `"All branches"` on Mobile:** At `375px`, the `"All branches"` button has `hidden sm:inline-flex` and the page automatically pre-selects a single branch (`Bali Arcade, Chattogram BLI`).
2. **Global Header Links Disappear on Mobile:** `nav[aria-label="Primary"]`, `header-my-tickets`, and the header `BUY TICKETS` link are hidden on mobile; navigation moves to the bottom tab bar `nav[aria-label="Main navigation"]` and hamburger menu `#site-mobile-menu`.
3. **Seat Buttons Shrink to `13×13px` on Mobile:** While `data-seat-id` selectors still match, tiny hit targets increase mis-click risk compared to `44×44px` on desktop.
4. **Bottom Tab Bar Hides on `/shows/{id}/seats` (Mobile):** Automatically hidden so it doesn't overlap the sticky `Booking summary` bar.

---

## 4. Playwright Interaction Recipes

### Recipe A — Extract Live Seats Directly from DOM (Fallback Mode)
```ts
const seats = await page.locator('div[data-testid="seat-grid"] button[role="gridcell"]').evaluateAll((els) =>
  els.map((el) => ({
    seatId: el.getAttribute('data-seat-id')!,
    category: el.getAttribute('data-category')!,
    state: el.getAttribute('data-seat-state')!, // 'available' | 'selected' | 'sold'
    status: el.getAttribute('data-status')!,    // 'available' | 'booked'
    ariaDisabled: el.getAttribute('aria-disabled') === 'true',
    ariaLabel: el.getAttribute('aria-label') || '',
  }))
);
```

### Recipe B — Click Seat & Confirm `lock-seats` API Success
```ts
const [lockResp] = await Promise.all([
  page.waitForResponse((r) => r.url().includes('/lock-seats') && r.request().method() === 'POST'),
  page.locator(`button[role="gridcell"][data-seat-id="${seatId}"][data-seat-state="available"]`).click(),
]);

if (lockResp.status() !== 200) {
  throw new Error(`Seat lock failed with HTTP ${lockResp.status()}`);
}
const { expiresAt, seatLockSeconds } = await lockResp.json();
```

### Recipe C — Complete Checkout Form & Capture Payment Handoff (Without Paying)
```ts
// Assumes already on /checkout?lang=en (either via Continue or API-to-Playwright teleport)
await page.waitForSelector('section[data-testid="tenant-checkout-totals"]');

// Choose payment method: "Cards & more" (sslcommerz) OR "Bangla QR" (sslcommerz-banglaqr)
await page.getByRole('radio', { name: /Bangla QR/i }).click();

// Fill BD mobile number if input is empty
const phoneInput = page.locator('input#tenant-checkout-phone');
if (await phoneInput.isVisible() && !(await phoneInput.inputValue())) {
  await phoneInput.fill('01700000000'); // user's real SMS delivery number
}

// Accept Terms & Conditions
await page.locator('input[data-testid="tenant-checkout-terms-checkbox"]').check();

// Trigger payment initiation and capture destination URL or Bangla QR payload
const payBtn = page.locator('button[aria-label^="Pay "]');
await payBtn.waitFor({ state: 'visible' });
await payBtn.click();
```
