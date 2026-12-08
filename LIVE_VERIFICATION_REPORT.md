# Star Cineplex Auto-Booker — Live A-to-Z Verification Report

> **Audit Date:** December 8, 2026 (`https://starcineplex.com` & `https://api.kichole.com`)  
> **Extension Version:** v1.4 (`extension/dist/`)  
> **Test Scope:** Live browser network + DOM audit from Auth & Upcoming Catalog through `lock-seats` → `extend-lock` → `/checkout?lang=en` → `release-seats` cleanup (zero payment submitted, zero seats left locked).

---

## 1. Executive Summary

Every core booking endpoint, payload, `sessionStorage` handoff, and DOM selector used by the Chrome Extension **matches live `starcineplex.com` behavior**.  
During the audit, **1 Upcoming-catalog discrepancy** was discovered and fixed immediately in [api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts), and **1 CORS header behavior** on `Date` was documented for server-clock sync.

---

## 2. A-to-Z API & Payload Verification Matrix

| Stage | Endpoint | Method | Live Status | Extension Code Match | Notes |
|---|---|---|---|---|---|
| **Auth Token** | `https://starcineplex.com/api/auth/token` | `GET` | `200 OK` | **MATCH** ([service-worker.ts](file:///f:/Beetles/cineplex%20extension/extension/src/background/service-worker.ts), [starcineplex-content.ts](file:///f:/Beetles/cineplex%20extension/extension/src/content/starcineplex-content.ts)) | Returns `{ accessToken, source }` (`pwd_access`) |
| **Auth Profile** | `https://starcineplex.com/api/auth/me` | `GET` | `200 OK` | **MATCH** ([service-worker.ts](file:///f:/Beetles/cineplex%20extension/extension/src/background/service-worker.ts)) | Returns `{ user: { id, email, name, roles, orgs } }` |
| **Venues** | `https://api.kichole.com/catalog/api/venues` | `GET` | `200 OK` | **MATCH** ([api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts)) | All 9 Star Cineplex branches with `id`, `shortCode`, `cityName`, `name.en` |
| **Movies (Upcoming Fix!)** | `/catalog/api/movies?listing=active&orgId=...` + `?listing=upcoming&orgId=...` | `GET` | `200 OK` | **FIXED & MATCH** ([api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts)) | See Section 3 below: `Dune: Part Three` was missing from bare `/catalog/api/movies`, present in `?listing=active` & `?listing=upcoming` |
| **Shows** | `https://api.kichole.com/inventory/api/shows` | `GET` | `200 OK` | **MATCH** ([api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts)) | 223 live shows; `pricing[]` in paisa (`BDT × 100`), `effectiveOnlineSalesCutoffMinutes: 60` |
| **Schedule Horizon** | `/ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window` | `GET` | `200 OK` | **MATCH** ([api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts)) | Returns `{ visibilityHorizonDays: 2 }` |
| **Seat Availability** | `/inventory/api/shows/{showId}/availability` | `GET` | `200 OK` | **MATCH** ([api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts), [seatSelector.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/seatSelector.ts)) | Returns `seats[]` with `seatId`, `row`, `column`, `category`, `status`, `onlineLocked` |
| **Lock Seats** | `/inventory/api/shows/{showId}/lock-seats` | `POST` | `200 OK` | **MATCH** ([starcineplex-content.ts](file:///f:/Beetles/cineplex%20extension/extension/src/content/starcineplex-content.ts)) | Body: `{ ticketId, bookingId, seatIds }` → `200 { expiresAt, seatLockMinutes: 4, seatLockSeconds: 240 }` |
| **Extend Lock** | `/inventory/api/shows/{showId}/extend-lock` | `POST` | `200 OK` | **MATCH** ([starcineplex-content.ts](file:///f:/Beetles/cineplex%20extension/extension/src/content/starcineplex-content.ts)) | Body: `{ ticketId, seatIds }` → `200 { extendedUntil, seatsExtended, failedSeats }` |
| **Payment Methods** | `/ticketing/api/payments/methods?orgId=...&inPageQr=true&amountPaisa=...` | `GET` | `200 OK` | **MATCH** ([starcineplex-content.ts](file:///f:/Beetles/cineplex%20extension/extension/src/content/starcineplex-content.ts)) | Returns `sslcommerz` (`Cards & more`) and `sslcommerz-banglaqr` (`Bangla QR`) |
| **Release Seats** | `/inventory/api/shows/{showId}/release-seats` | `POST` | `200 OK` | **MATCH** ([starcineplex-content.ts](file:///f:/Beetles/cineplex%20extension/extension/src/content/starcineplex-content.ts)) | Body: `{ ticketId, bookingId, seatIds }` → `200 { message: "Seats released.", count: 1 }` |

---

## 3. Upcoming Movies & Drop Bulletproofing Findings

1. **Discrepancy Found & Fixed (`Dune: Part Three` vs bare `/catalog/api/movies`):**
   - **Live Observation:** `https://starcineplex.com/coming-soon` returns `404`; the site's **Coming Soon** page is `/movies?status=coming-soon`, which calls `GET /catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001` (16 movies: 9 Now Showing + 7 Coming Soon, including **both** *Avengers: Doomsday* and *Dune: Part Three*). Meanwhile, bare `GET /catalog/api/movies` (48 items) omitted *Dune: Part Three* from its `isUpcoming: true` list.
   - **Extension Fix Applied:** Updated `fetchActiveMovies()` in [api.ts](file:///f:/Beetles/cineplex%20extension/extension/src/lib/api.ts) to merge `GET /catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001` and `GET /catalog/api/movies?listing=upcoming&orgId=0ab00001-0000-0000-0000-000000000001` in parallel by `id`.
   - **Result:** **100% of active + upcoming Star Cineplex releases** (including *Avengers: Doomsday* `644a3bb9-0dca-4b45-87b4-f86c90936dc5` and *Dune: Part Three*) are guaranteed to appear in the Movie dropdown before showtimes drop.

2. **Server Clock `Date` Header CORS Observation:**
   - **Live Observation:** `GET https://api.kichole.com/inventory/api/shows` includes `date: Mon, 07 Dec 2026 19:43:52 GMT` on the wire, **without** `Access-Control-Expose-Headers: Date`.
   - **Impact:** Standard web-page `fetch()` cannot read `res.headers.get('date')`, whereas inside the Chrome Extension (`chrome-extension://...`) MV3 `host_permissions` bypasses CORS restrictions so `Date` is readable (and gracefully falls back to `Local` clock if stripped).

---

## 4. DOM & `sessionStorage` Verification Matrix

| Screen | Selector / Key Used in Extension | Live Site Verification | Status |
|---|---|---|---|
| **`/login`** | `input[name="email"]` | `<input type="email" name="email">` | **MATCH** |
| **`/login`** | `input[name="password"]` | `<input type="password" name="password">` | **MATCH** |
| **`/login`** | `input[name="cf-turnstile-response"]` | `<input type="hidden" name="cf-turnstile-response" id="cf-chl-widget-*_response">` | **MATCH** |
| **`/login`** | `form[data-testid="password-sign-in"] button[type="submit"]` | `<button type="submit">Sign in</button>` | **MATCH** |
| **Checkout Handoff** | `sessionStorage['tenant-direct-checkout']` | Keys: `["showId", "seatIds", "seatLabels", "lockTicketId", "holdExpiresAt"]` | **MATCH** |
| **`/checkout?lang=en`** | `button[role="radio"]` (`Bangla QR` / `Cards & more`) | Verified `aria-checked="false"` → `"true"` on click | **MATCH** |
| **`/checkout?lang=en`** | `input#tenant-checkout-phone` | `<input type="tel" id="tenant-checkout-phone">` | **MATCH** |
| **`/checkout?lang=en`** | `input#tenant-terms-accept` / `[data-testid="tenant-checkout-terms-checkbox"]` | Same element (`id="tenant-terms-accept"`, `data-testid="tenant-checkout-terms-checkbox"`) | **MATCH** |
| **`/checkout?lang=en`** | `button[aria-label^="Pay "]` | `text="Pay ৳900.00"`, `aria-label="Pay ৳900.00"` | **MATCH** |

---

## 5. Automated Test & Build Verification (Post-Fix)
- **Vitest (`npm test`):** 24 / 24 passed (`seatSelector`, `validators`, `showMatcher`, `api`).
- **MV3 Build (`npm run build`):** Clean `tsc --noEmit` + Vite MV3 build (`extension/dist/`).
- **Playwright Real Extension E2E (`npm run test:e2e`):** Real Chrome with `--load-extension=./dist` passed.
