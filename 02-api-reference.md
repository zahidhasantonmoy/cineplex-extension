# 02 — Complete API Reference

All backend microservices are hosted under **`https://api.kichole.com`**, while authentication session endpoints and checkout Server Actions are hosted same-origin on **`https://starcineplex.com`**.

---

## 1. Base URLs, Tenant Constants & Common Headers

| Constant | Value |
|---|---|
| **Web Origin** | `https://starcineplex.com` |
| **API Base URL** | `https://api.kichole.com` |
| **Media CDN** | `https://cdn.kichole.com` |
| **Star Cineplex Org UUID** | `0ab00001-0000-0000-0000-000000000001` |
| **Organizer Slug** | `star-cineplex` |
| **SSLCommerz Merchant Store ID** | `cineplexbd001live` |

### Standard Headers for `api.kichole.com`
```http
Accept: application/json
Content-Type: application/json
Origin: https://starcineplex.com
Referer: https://starcineplex.com/
Authorization: Bearer <accessToken>   # Required for lock/extend/release/ticketing; optional for catalog & availability GETs
```
- **No CSRF Header:** `X-CSRF-TOKEN` is not used.
- **Session Affinity Cookie:** `GET /inventory/api/*` sets an `HttpOnly; Secure; SameSite=None` cookie `kichole_inv_aff=<hex>` on `api.kichole.com`. Preserve this cookie jar across `availability` → `lock-seats` → `extend-lock` → `release-seats` calls.

---

## 2. Authentication & Session APIs (`https://starcineplex.com`)

Authentication uses a **two-tier token architecture**:
1. A long-lived (30-day) HttpOnly cookie **`__Host-kc_session`** (HS256 JWT backed by Keycloak realm `starcineplex`) plus non-HttpOnly cookie **`kc_hint=1`**.
2. A short-lived (**5-minute / 300s**) Bearer JWT (`typ: "at+jwt"`, `aud: "kichole-api"`) obtained from `GET /api/auth/token` and cached client-side for **50 seconds**.

### 2.1 Sign In (Password + Cloudflare Turnstile)
- **Endpoint:** `POST https://starcineplex.com/api/auth/password/sign-in`
- **Replayability:** **Browser / Human-in-the-loop required** (requires live Cloudflare Turnstile `turnstileToken`).
- **Request Body:**
  ```json
  {
    "email": "user@example.com",
    "password": "********",
    "turnstileToken": "<cloudflare-turnstile-response-token>",
    "returnTo": "/shows/{showId}/seats?resume=1"
  }
  ```
- **Response (`200 OK`):** Sets `Set-Cookie: __Host-kc_session=...; Path=/; HttpOnly; Secure; SameSite=Lax` and `kc_hint=1`.
  ```json
  { "ok": true, "returnTo": "/shows/{showId}/seats?resume=1" }
  ```

### 2.2 Sign-Up & Password Reset Endpoints
| Method & Path | Request Body | Response |
|---|---|---|
| `POST /api/auth/password/sign-up/start` | `{ email, displayName, turnstileToken, locale }` | `202 { "outcome": "code_sent", "challengeId": "..." }` |
| `POST /api/auth/password/sign-up/confirm` | `{ challengeId, code, password, displayName, email?, returnTo }` | `200 { "ok": true, "returnTo": "..." }` |
| `POST /api/auth/password/reset/start` | `{ email, turnstileToken, locale }` | `202 { "outcome": "code_sent", "challengeId": "..." }` |
| `POST /api/auth/password/reset/confirm` | `{ challengeId, code, newPassword, email?, returnTo }` | `200 { "ok": true, "returnTo": "..." }` |
| `POST /api/auth/password/challenge` | `{ challengeId }` | `200 { "email": "..." }` |

### 2.3 Get Short-Lived API Access Token
- **Endpoint:** `GET https://starcineplex.com/api/auth/token`
- **Auth:** Cookie `__Host-kc_session` (`credentials: "include"`)
- **Replayability:** **Direct HTTP replayable** using saved browser session cookies!
- **Response (`200 OK`, `cache-control: no-store`):**
  ```json
  {
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6ImF0K2p3dCJ9...",
    "source": "pwd_access"
  }
  ```

### 2.4 Refresh Session Cookie
- **Endpoint:** `POST https://starcineplex.com/api/auth/refresh`
- **Auth:** Cookie `__Host-kc_session` (`credentials: "include"`)
- **Behavior:** Triggered automatically once when `/api/auth/token` returns `401`. Frontend enforces a `401` circuit breaker (`AUTH_CIRCUIT_OPEN`) if repeated auth failures occur in a short window.

### 2.5 Get Authenticated User Profile
- **Endpoint:** `GET https://starcineplex.com/api/auth/me`
- **Auth:** Cookie `__Host-kc_session`
- **Response (`200 OK`):**
  ```json
  {
    "user": {
      "id": "00000000-0000-0000-0000-000000000000",
      "email": "user@example.com",
      "name": "User Name",
      "roles": ["User"],
      "orgs": []
    }
  }
  ```

---

## 3. Catalog APIs (`https://api.kichole.com/catalog/api/*`)

All Catalog GET endpoints are **public (no auth required)** and **100% direct HTTP replayable**.

### 3.1 List Active Movies
- **Endpoint:** `GET /catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001`
  *(Also callable without query params: `GET /catalog/api/movies`)*
- **Response (`200 OK`):** Array of Movie objects (see [samples/movies-sample.json](./samples/movies-sample.json)).
  - Key fields: `id`, `title.{en,bn}`, `slug`, `duration`, `releaseDate`, `localReleaseDate`, `bdReleaseMode`, `releaseClassification` (`"NowShowing"` / `"ComingSoon"`), `isNowShowing`, `isUpcoming`, `formats[]` (`["2D", "3D"]`), `certificate`, `tmdbId`, `organizerOrgId`.

### 3.2 Get Movie Details by Slug
- **Endpoint:** `GET /catalog/api/movies/{slug}` (e.g., `/catalog/api/movies/avengers-endgame-encore`)
- **Response (`200 OK`):** Single Movie object enriched with `cast[]`, `tagline`, and `enrichment` (TMDB `voteAverage`, `backdropUrl`, `trailerYoutubeId`).

### 3.3 List Venues (Branches)
- **Endpoint:** `GET /catalog/api/venues`
- **Response (`200 OK`):** Array of all 9 active Star Cineplex branches (full fixture in [samples/venues.json](./samples/venues.json)):

| `shortCode` | `slug` | Branch Name (`name.en`) | `venueId` (UUID) | `cineplexbdLocationId` |
|---|---|---|---|---|
| `BSC` | `bashundhara-city` | Bashundhara City Shopping Mall, Panthapath | `8be12859-1385-45b6-89da-46ab8154ea3d` | `1` |
| `SS` | `shimanto-shambhar` | Shimanto Shambhar, Dhanmondi 2 | `9dfeb55a-5db5-48a1-b54b-312b94be94b6` | `2` |
| `SKS` | `sks-tower` | SKS Tower, Mohakhali | `b6bfb03a-e6ca-402c-a115-02ecef7ed060` | `3` |
| `SNY` | `sony-square` | Sony Square, Mirpur 1 | `07ce0273-2b9f-4563-a02c-bb160284cb3b` | `4` |
| `BMM` | `bangladesh-military-museum` | Bangabandhu Military Museum, Bijoy Sarani | `c4671ef9-2d06-4d4a-b0aa-d7754aad7e4c` | `5` |
| `BLI` | `bali-arcade` | Bali Arcade, Chattogram | `429925b0-b1a5-42bd-b109-4d189c608797` | `6` |
| `CPU` | `centrepoint-uttara` | Centrepoint, Uttara | `1ab63a71-af64-444f-85aa-d682bfd2609c` | `8` |
| `NRG` | `shimanto-tower-narayanganj` | Shimanto Tower, Narayanganj | `3b3e2a8a-49d2-42a7-b89d-b170ec54e149` | `9` |
| `FLS` | `finlay-square-chattogram` | Finlay Square, Chattogram | `ec41bb92-83ea-4eeb-939f-67b1c6ab51bd` | `10` |

### 3.4 List Halls / Screens
- **Endpoint:** `GET /catalog/api/halls`
- **Response (`200 OK`):** Array of all **27 screens** across the 9 branches.
  - Key fields: `id`, `venueId`, `name.{en,bn}`, `capacity`, `seatMapId`, `cineplexbdHallId`, `tier`, `isActive`.
  - **Observed Hall `tier` Enums:** `"Regular"`, `"Premium"`, `"Atmos"`, `"VIP"`, `"Royal"`.

### 3.5 Reference Catalog Endpoints
| Method & Endpoint | Description |
|---|---|
| `GET /catalog/api/genres` | Genre list `[{ id, name: { bn, en }, slug }]` |
| `GET /catalog/api/cities` | Active cities with coordinates (`Dhaka`, `Chattogram`, `Narayanganj`, etc.) |
| `GET /catalog/api/languages` | Language lookup `[{ id, name: { bn, en }, code }]` |
| `GET /catalog/api/language-display?orgId=0ab00001-0000-0000-0000-000000000001` | Subtitle display exemptions (`exemptLanguageCodes: ["bn", "en"]`) |

---

## 4. Inventory APIs (`https://api.kichole.com/inventory/api/*`)

### 4.1 List All Active Showtimes
- **Endpoint:** `GET /inventory/api/shows` (optional query param: `?movieId={movieUuid}`)
- **Auth:** None required (direct HTTP replayable)
- **Response (`200 OK`):** Array of Show objects (see [samples/show-sample.json](./samples/show-sample.json)).
  - **Key Fields:**
    - `id` (UUID — used in `/shows/{showId}/seats`)
    - `movieId`, `venueId`, `hallId`, `seatMapId`
    - `date` (`"YYYY-MM-DD"`), `time` (`"HH:mm"` 24-hour local Dhaka time)
    - `format`: `"2D"` | `"3D"`
    - `status`: `"Selling"`
    - `totalSeats`, `availableSeats`, `onlineSeats`, `counterSeats`, `sharedSeats`
    - `holdDurationMinutes` (e.g., `2` metadata field; live lock returns `seatLockMinutes: 4`), `autoReleaseMinutes: 60`
    - `effectiveSalesChannel`: `"Both"` (or `"Online"` / `"Counter"`)
    - `effectiveOnlineSalesCutoffMinutes`: `60`
    - `pricing`: Array of `{ "category": string, "price": integer_paisa }`
    - `priceRange`: `{ "minPaisa": integer, "maxPaisa": integer }`

#### Observed Seat Category Enums & Price Ranges (Paisa = BDT × 100)
| `category` | Typical Price Range (Paisa) | Typical Price Range (BDT) |
|---|---|---|
| `premium` | `30000` – `75000` | ৳300 – ৳750 |
| `regular` | `40000` – `65000` | ৳400 – ৳650 |
| `lounger` | `40000` – `65000` | ৳400 – ৳650 |
| `semi-recliner` | `50000` – `75000` | ৳500 – ৳750 |
| `vip` | `65000` – `120000` | ৳650 – ৳1,200 |
| `recliner` | `120000` – `160000` | ৳1,200 – ৳1,600 |
| `royal` | `100000` – `180000` | ৳1,000 – ৳1,800 |

### 4.2 Get Single Show Metadata
- **Endpoint:** `GET /inventory/api/shows/{showId}`
- **Auth:** None required
- **Response (`200 OK`):** Full Show object including `pricing[]` and `pricingResolvedAtUtc`.

### 4.3 Get Real-Time Seat Map & Availability
- **Endpoint:** `GET /inventory/api/shows/{showId}/availability`
- **Auth:** None required (direct HTTP replayable; sets `kichole_inv_aff` cookie)
- **Headers:** `cache-control: no-store, no-cache, must-revalidate`
- **Response (`200 OK`):** (see [samples/availability-sample.json](./samples/availability-sample.json))
  ```json
  {
    "showId": "af517b58-6747-4f00-be15-b3986a1d3383",
    "totalSeats": 248,
    "availableSeats": 246,
    "lockedSeats": 0,
    "bookedSeats": 2,
    "seats": [
      {
        "seatId": "A01",
        "row": "A",
        "column": 24,
        "label": "A01",
        "category": "premium",
        "status": "Available",
        "lockedUntil": null,
        "holdReason": null,
        "holdNotes": null,
        "holdUntilUtc": null,
        "onlineLocked": false,
        "width": 1,
        "wheelchair": false,
        "onlineHold": false
      }
    ]
  }
  ```
- **Seat `status` Values:** `"Available"`, `"Booked"`, `"Locked"` (also check `onlineLocked: true` or `onlineHold: true`).
- **Aisle / Gap Representation:** Sparse integer `column` values (missing column integers indicate physical aisles/walkways).

### 4.4 Lock Seats (4-Minute Hold)
- **Endpoint:** `POST /inventory/api/shows/{showId}/lock-seats`
- **Auth:** `Authorization: Bearer <accessToken>` (required; direct HTTP replayable with Bearer JWT)
- **Request Body:**
  ```json
  {
    "ticketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "bookingId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "seatIds": ["A01", "A02"]
  }
  ```
  - `ticketId` & `bookingId`: Client-generated UUID v4 (identical values, reused across the session). Optional `durationMinutes` supported by client SDK.
  - Supports locking 1 or multiple seats (up to 10 total per transaction) in a single call or incrementally.
- **Response (`200 OK`):**
  ```json
  {
    "message": "Seats locked successfully.",
    "expiresAt": "2026-12-07T14:43:46.4200256Z",
    "seatLockMinutes": 4,
    "seatLockSeconds": 240
  }
  ```
- **Error Responses:**
  - `401 Unauthorized` — expired/invalid Bearer token (re-fetch `/api/auth/token`)
  - `409 Conflict` / `410 Gone` / `422 Unprocessable Entity` — seat(s) already taken/locked
  - Error JSON `code` values handled by frontend: `SEAT_LIMIT_EXCEEDED`, `ONLINE_SALES_CLOSED`, `SHOW_ALREADY_STARTED`.

### 4.5 Extend Seat Lock (10-Minute Checkout Hold)
- **Endpoint:** `POST /inventory/api/shows/{showId}/extend-lock`
- **Auth:** `Authorization: Bearer <accessToken>` (direct HTTP replayable)
- **Request Body:**
  ```json
  {
    "ticketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "seatIds": ["A01", "A02"]
  }
  ```
  *(Optional field `mode: "selection-resume"` used when resuming selection.)*
- **Response (`200 OK`):**
  ```json
  {
    "extendedUntil": "2026-12-07T14:50:36.6061294Z",
    "seatsExtended": ["A01", "A02"],
    "failedSeats": []
  }
  ```

### 4.6 Release Locked Seats
- **Endpoint:** `POST /inventory/api/shows/{showId}/release-seats`
- **Auth:** `Authorization: Bearer <accessToken>` (direct HTTP replayable; supports `keepalive: true`)
- **Request Body:**
  ```json
  {
    "ticketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "bookingId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "seatIds": ["A01"]
  }
  ```
- **Response (`200 OK`):**
  ```json
  {
    "message": "Seats released.",
    "count": 1,
    "bookedReleasedCount": 0
  }
  ```

---

## 5. Checkout Server Actions (`https://starcineplex.com/checkout?lang=en`)

> [!WARNING]
> **Deployment-Sensitive Action Hashes:** Next.js Server Actions identify server functions using a build-generated `next-action` HTTP header hash (e.g., `400b778dca3988ccce65332d7d27710d41b04e6900`). **Hashes rotate whenever Star Cineplex deploys a new frontend build.** For production resilience, either execute checkout via Playwright or dynamically scrape the active `next-action` hash from the `/checkout` JS chunks.

Common Request Headers for both Server Actions:
```http
Content-Type: text/plain;charset=UTF-8
Accept: text/x-component
Cookie: __Host-kc_session=<REDACTED>; kc_hint=1
next-action: <build-specific-40-hex-action-hash>
```

### 5.1 Order Preview / Validation Action
- **Request Body:**
  ```json
  [
    {
      "showId": "af517b58-6747-4f00-be15-b3986a1d3383",
      "seatIds": ["A01"],
      "holdExpiresAt": "2026-12-07T14:50:36.6061294Z"
    }
  ]
  ```
- **Response (`200 OK`, `text/x-component` RSC stream containing JSON):**
  ```json
  {
    "ok": true,
    "order": {
      "orgId": "0ab00001-0000-0000-0000-000000000001",
      "showId": "af517b58-6747-4f00-be15-b3986a1d3383",
      "seatIds": ["A01"],
      "seatLabels": ["A01"],
      "movieTitle": "Avengers Endgame: Encore",
      "format": "2D",
      "venueName": "Bashundhara City Shopping Mall, Panthapath",
      "hallName": "Hall 2",
      "showDate": "2026-12-08",
      "subtotalPaisa": 40000,
      "totalPaisa": 40000,
      "expiresAt": "2026-12-07T14:50:36.606Z",
      "foodTotalPaisa": 0,
      "foodLines": [],
      "discounts": []
    }
  }
  ```

### 5.2 Payment Initiation Action (Both SSLCommerz & Bangla QR)
- **Observed `next-action` Hash (Dec 2026 build):** `400b778dca3988ccce65332d7d27710d41b04e6900`
- **Request Body:**
  ```json
  [
    {
      "showId": "af517b58-6747-4f00-be15-b3986a1d3383",
      "seatIds": ["A02"],
      "lockTicketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
      "psp": "sslcommerz",
      "termsAccepted": true,
      "termsVersion": 2,
      "typedPhone": "01700000000",
      "shownTotalPaisa": 40000,
      "lang": "en",
      "food": []
    }
  ]
  ```
  - `psp`: `"sslcommerz"` (Cards & more) OR `"sslcommerz-banglaqr"` (Bangla QR for bKash/Nagad/banks).
  - `typedPhone`: Normalized BD mobile matching `/^01[3-9]\d{8}$/`.
  - `termsVersion`: Must match `version` from `/cms/api/checkout-terms/{orgId}` (currently `2`).
- **Response (`200 OK`, RSC payload):**
  ```json
  {
    "ok": true,
    "txnId": "kc_0123456789abcdef012345678",
    "lockTicketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "checkoutUrl": "https://pay.sslcommerz.com/<40-hex-session-key>"
  }
  ```
  - For `psp: "sslcommerz"`, `checkoutUrl` is `https://pay.sslcommerz.com/<40-hex-session-key>`.
  - For `psp: "sslcommerz-banglaqr"`, `checkoutUrl` is `https://starcineplex.com/payment/return?txnId=kc_...&channel=banglaqr`.
- **Error Codes Returned:** `SIGN_IN_REQUIRED`, `ORDER_INVALID`, `MISSING_LOCK`, `TERMS_NOT_ACCEPTED`, `MISSING_CONTACT`, `CROSS_SITE`, `PRICE_CHANGED`, `CHARGE_MISMATCH`, `INITIATE_FAILED`, `SESSION_UNAVAILABLE`.

---

## 6. Ticketing, Payment Status & CMS APIs (`https://api.kichole.com`)

### 6.1 Online Schedule Visibility Window
- **Endpoint:** `GET /ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window`
- **Auth:** None required
- **Response (`200 OK`):** `{ "visibilityHorizonDays": 2 }`

### 6.2 Available Payment Methods
- **Endpoint:** `GET /ticketing/api/payments/methods?orgId=0ab00001-0000-0000-0000-000000000001&inPageQr=true&amountPaisa=40000`
- **Auth:** `Authorization: Bearer <accessToken>`
- **Response (`200 OK`):**
  ```json
  {
    "methods": [
      { "psp": "sslcommerz", "displayNameEn": "Cards & more", "displayNameBn": "কার্ড ও অন্যান্য", "displayPriority": 10 },
      { "psp": "sslcommerz-banglaqr", "displayNameEn": "Bangla QR", "displayNameBn": "বাংলা কিউআর", "displayPriority": 10 }
    ],
    "walletTenderEnabled": false,
    "guestCheckoutEnabled": false
  }
  ```

### 6.3 Ticket Food / Concessions Menu
- **Endpoint:** `GET /ticketing/api/payments/ticket-food/menu?showId={showId}`
- **Auth:** `Authorization: Bearer <accessToken>`
- **Response (`200 OK`):** `{ "enabled": false, "maxQuantityPerItem": 10, "maxItems": 10, "items": [], "menuUnavailable": false }`

### 6.4 Checkout Terms & Conditions (CMS)
- **Endpoint:** `GET /cms/api/checkout-terms/0ab00001-0000-0000-0000-000000000001`
- **Auth:** None required
- **Response (`200 OK`):** Contains `version` (`2`), `slug` (`"checkout-terms"`), `isPublished` (`true`), `updatedAt`, and English/Bangla T&C markdown/text.

### 6.5 Payment Intent Status & Cancellation
| Method & Endpoint | Auth | Purpose & Response |
|---|---|---|
| `GET /ticketing/api/payments/intent/{txnId}` | Bearer | Returns `{ txnId, status, ticketId, amountPaisa, bankTranId, failureReason, expiresAt, refundAttempts, grant, ... }`.<br>`status` enum: `"Pending" \| "Settled" \| "Failed" \| "Expired" \| "ConflictRefundPending" \| "Refunded" \| "RefundFailed"`. |
| `POST /ticketing/api/payments/{txnId}/cancel?lockTicketId={uuid}&keepHold=true` | Bearer | Body `{}`. Cancels a hosted payment intent; returns `{ status, state, holdExpiresAt }`. |

### 6.6 Bangla QR Polling & Switch (Preserve Hold)
| Method & Endpoint | Auth | Purpose & Response |
|---|---|---|
| `GET /ticketing/api/payments/banglaqr/{txnId}` | Bearer | Polled every `pollAfterMs` (`3000` ms). Returns `{ txnId, status, amountPaisa, payByUtc, qrPayload: "000201010212...", pollAfterMs: 3000, ticketId, grant, failureReason }`. |
| `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId={uuid}&keepHold=true` | Bearer | Body `{}`. Cancels QR payment while **keeping the seat hold active**. Returns `{ status: "paid" \| "cancelled" \| "already_terminal", holdExpiresAt }`. |

### 6.7 SSLCommerz Gateway Details (Observed Live)
- **Hosted Redirect URL:** `https://pay.sslcommerz.com/<40-hex-session-key>`
- **Internal Session Info API (fetched by SSLCommerz UI):** `GET https://epay-comm.sslcommerz.com/api.php/session_info/<40-hex-session-key>`
- **Enabled Channels on `cineplexbd001live`:**
  - **Cards:** VISA (`mtbl_visa`, `city_visa`, `ebl_visa`, `visacard`), Mastercard (`mtbl_master`, `city_master`, `ebl_master`, `mastercard`), AMEX (`city_amex`, `amexcard`), Diners Club (`dinersclub`), DBBL Nexus (`dbbl_nexus`).
  - **Bangla QR:** `is_bangla_qr_enabled: 1`.
  - **Mobile Banking / Internet Banking Tabs:** `gw.mobilebanking: ""`, `gw.internetbanking: ""` (disabled on SSLCommerz directly — **bKash and Nagad payments use Bangla QR**!).
- **Cancel Callback:** `GET https://securepay.sslcommerz.com/gwprocess/v4/gw.php?Q=cancel&SESSIONKEY=...` → auto-POSTs back to `POST https://starcineplex.com/payment/return?txnId=kc_...&status=cancelled`.

### 6.8 User Bookings ("My Tickets") & Refund Recovery
| Method & Endpoint | Auth | Purpose & Response |
|---|---|---|
| `GET /ticketing/api/bookings?userId={userId}&page=1&pageSize=100` | Bearer | Paginated user bookings `{ items[], totalCount, page, pageSize, totalPages, hasNextPage, hasPreviousPage }` (also sets `x-total-count` header). |
| `GET /ticketing/api/bookings/{bookingId}/cancel-quote` | Bearer | Returns `{ ticketId, paidPaisa, ticketPricePaisa, chargePaisa, netRefundPaisa, chargeType, cutoffMinutes, showStartUtc }`. |
| `POST /ticketing/api/bookings/{bookingId}/cancel` | Bearer | Body `{ reason, expectedChargePaisa }`. |
| `GET /ticketing/api/payments/refund-recovery/{id}` | Bearer | Inspect conflict refund recovery status. |
| `POST /ticketing/api/payments/refund-recovery/{id}/pay` | Bearer | Body `{ consent }`. |

---

## 7. Direct HTTP Replayability Matrix

| Flow Step | Direct HTTP Client? | Requirements / Caveats |
|---|---|---|
| Catalog (`movies`, `venues`, `halls`, `genres`, `cities`) | **Yes (No Auth)** | Standard `GET` with `Accept: application/json` |
| Showtimes (`shows`, `shows/{id}`, `online-schedule-window`) | **Yes (No Auth)** | Standard `GET`; ideal for fast background polling |
| Real-Time Seat Map (`shows/{id}/availability`) | **Yes (No Auth)** | Preserve `kichole_inv_aff` cookie for subsequent locks |
| Login (`POST /api/auth/password/sign-in`) | **No (Browser/Human)** | Protected by **Cloudflare Turnstile** |
| Token Exchange (`GET /api/auth/token`, `POST /api/auth/refresh`) | **Yes (With Cookie)** | Requires valid `__Host-kc_session` cookie exported from browser login |
| Seat Lock / Extend / Release (`lock-seats`, `extend-lock`, `release-seats`) | **Yes (With Bearer)** | Fast API execution with `Authorization: Bearer <accessToken>` + `kichole_inv_aff` |
| Checkout Preview & Payment Initiation (`POST /checkout?lang=en`) | **Conditional (Playwright Recommended)** | Next.js Server Action hash changes across frontend deploys; Playwright eliminates hash fragility |
| Bangla QR Polling (`GET /ticketing/api/payments/banglaqr/{txnId}`) | **Yes (With Bearer)** | Direct `GET` polling every 3s; `qrPayload` can be converted to QR PNG immediately |
| Payment Completion (SSLCommerz / Bangla QR scan) | **Human Handoff** | Card OTP/3DS or mobile app QR scan must be completed by the user |
