# 01 — End-to-End Booking Workflow & State Machine

This document maps every route, state transition, hold timer, cancellation path, and showtime release rule observed on `https://starcineplex.com`.

---

## 1. Booking State Machine

```mermaid
stateDiagram-v2
    [*] --> BrowseCatalog: GET / or /showtimes or /movies/{slug}
    BrowseCatalog --> SeatMap: Open /shows/{showId}/seats

    state SeatMap {
        [*] --> ViewingAvailability: GET /shows/{showId} & /availability
        ViewingAvailability --> SeatsSelectedAnon: Click seat (unauthenticated, client-side only)
        ViewingAvailability --> SeatsLockedAuth: Click seat (authenticated -> POST /lock-seats, 4m TTL)
        SeatsLockedAuth --> SeatsLockedAuth: Click more seats (max 10, resets TTL to 4m)
        SeatsLockedAuth --> ViewingAvailability: Deselect last seat (POST /release-seats)
    }

    SeatsSelectedAnon --> LoginWall: Click Continue (saves sessionStorage tenant-seat-intent)
    LoginWall --> SeatMap: POST /api/auth/password/sign-in + Turnstile -> /shows/{showId}/seats?resume=1

    SeatsLockedAuth --> Checkout: Click Continue -> POST /extend-lock (10m TTL) -> /checkout?lang=en

    state Checkout {
        [*] --> PreviewOrder: Server Action order validation + GET /payments/methods + /checkout-terms
        PreviewOrder --> ReadyToPay: Select PSP + Check Terms + Valid BD Mobile (01[3-9]xxxxxxxx)
    }

    Checkout --> SeatMap: Click CANCEL AND RELEASE MY SEATS (POST /release-seats)
    ReadyToPay --> SSLCommerzHosted: Server Action (psp=sslcommerz) -> https://pay.sslcommerz.com/{session}
    ReadyToPay --> BanglaQRInApp: Server Action (psp=sslcommerz-banglaqr) -> /payment/return?txnId=...&channel=banglaqr

    SSLCommerzHosted --> PaymentConfirmed: Payment Settled -> /payment/return -> /tickets
    SSLCommerzHosted --> SeatMap: User cancels -> POST /payments/{txnId}/cancel -> /shows/{showId}/seats?released=1

    BanglaQRInApp --> PaymentConfirmed: Poll GET /banglaqr/{txnId} returns Settled
    BanglaQRInApp --> Checkout: Click "Pay another way" -> POST /banglaqr/{txnId}/switch?keepHold=true (hold preserved!)
    BanglaQRInApp --> ExpiredOrFailed: payByUtc elapsed or gateway failed

    PaymentConfirmed --> [*]
```

---

## 2. URL Routes & Navigation Entry Paths

Star Cineplex exposes multiple frontend entry paths, all converging on the direct deep-linkable seat-map route `/shows/{showId}/seats`:

| Route | Purpose | Data Fetching Behavior |
|---|---|---|
| `/` | Homepage: Hero billboard, Now Showing / Coming Soon grids, "Tonight at" branch quick picker | Loads `/catalog/api/movies?listing=active&orgId=...`, `/catalog/api/venues`, `/inventory/api/shows`. Changing `#tonight-branch` filters client-side (zero extra API calls). |
| `/showtimes` | Master schedule across all 9 branches and open dates | Mounts with `/inventory/api/shows`, `/catalog/api/movies`, `/catalog/api/venues`, `/ticketing/api/orgs/{orgId}/online-schedule-window`. Switching date or branch pills filters **100% client-side** without changing URL query params. |
| `/movies/{slug}` | Movie details + branch/date/format showtimes for one movie | Loads `/catalog/api/movies/{slug}`, `/inventory/api/shows?movieId={movieId}`, `/catalog/api/venues`, `/catalog/api/halls`. |
| `/ticket-price` | Ticket pricing directory (`?branch={slug}` via RSC navigation) | SSR/RSC rendered table of all 27 screens grouped by time band (`Weekday matinee`, `Weekday evening`, `Weekend and holidays`). |
| `/shows/{showId}/seats` | Interactive seat map & real-time seat selection | Loads `/inventory/api/shows/{showId}` + `/inventory/api/shows/{showId}/availability`. Deep-linkable directly once `showId` is known! Supports `?resume=1` (post-login seat intent restore) and `?lang=en&released=1` (after payment cancellation). |
| `/login` | Email + Password sign-in with Cloudflare Turnstile | Accepts `?returnTo=%2Fshows%2F{showId}%2Fseats%3Fresume%3D1`. |
| `/checkout?lang=en` | Order summary, payment method selector, T&C, SMS phone input | Hydrates from `sessionStorage["tenant-direct-checkout"]` and validates via Next.js Server Action. |
| `/payment/return` | Payment completion, cancellation handler, and in-page Bangla QR display | Query params: `?txnId=kc_...&channel=banglaqr` (QR polling) or `?txnId=kc_...&status=cancelled` (SSLCommerz return). |
| `/tickets` | User's booked tickets & cancellation interface | Loads `GET /ticketing/api/bookings?userId={userId}&page=1&pageSize=100`. |

---

## 3. Seat Hold / Lock Lifecycle & Timers

Understanding the exact multi-stage TTL model is critical for building reliable booking automation:

### Stage A — Initial Seat Selection Lock (4 Minutes)
- **Trigger (Authenticated User):** Immediately on clicking any available seat on `/shows/{showId}/seats`.
- **Trigger (Anonymous User):** **None.** Selections remain strictly in React state; no API lock occurs until after `/login` redirects back to `/shows/{showId}/seats?resume=1` and replays `sessionStorage["tenant-seat-intent"]`.
- **Mechanism:** Client generates a single UUID v4 (`ticketId` = `bookingId`) per booking session and sends `POST /inventory/api/shows/{showId}/lock-seats` incrementally for each newly clicked seat.
- **TTL:** Backend returns `seatLockMinutes: 4` (`seatLockSeconds: 240`) and an absolute UTC `expiresAt`. Each additional seat locked with the same `ticketId` refreshes `expiresAt` to a new +4-minute window.
- **Deselection:** Clicking an already-selected seat immediately sends `POST /inventory/api/shows/{showId}/release-seats` with the same `ticketId`/`bookingId` and the single deselected `seatId`.

### Stage B — Checkout Extension Lock (10 Minutes)
- **Trigger:** Clicking **Continue** on `/shows/{showId}/seats`.
- **Mechanism:** Fires `POST /inventory/api/shows/{showId}/extend-lock` with `{ ticketId, seatIds }`.
- **TTL:** Backend extends the hold to **~10 minutes** (`extendedUntil` UTC timestamp) and returns `seatsExtended[]` and `failedSeats[]`.
- **Storage Handoff:** Client writes `sessionStorage["tenant-direct-checkout"]`:
  ```json
  {
    "showId": "af517b58-6747-4f00-be15-b3986a1d3383",
    "seatIds": ["A01"],
    "seatLabels": ["A01"],
    "lockTicketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "holdExpiresAt": "2026-12-07T14:50:36.6061294Z"
  }
  ```

### Stage C — Payment Gateway Window
- **SSLCommerz ("Cards & more"):** Hosted gateway session (`pay.sslcommerz.com/{session}`) enforces `max_duration_min: "3"` (**3-minute countdown**).
  - If the user clicks **"Go back to previous page"** on SSLCommerz, SSLCommerz redirects to `/payment/return?txnId=...&status=cancelled`, which transitions the payment intent to `Failed` (`gateway_failed:CANCELLED:Cancelled by User`) and **releases the seats**, returning the user to `/shows/{showId}/seats?lang=en&released=1`.
- **Bangla QR (`sslcommerz-banglaqr`):** In-app QR screen polls `GET /ticketing/api/payments/banglaqr/{txnId}` every `3000` ms until `payByUtc` (tracks the checkout hold expiry).
  - If the user clicks **"Pay another way"**, the client calls `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId={uuid}&keepHold=true`, which cancels the QR intent while **preserving the active seat hold** (`holdExpiresAt` returned), returning the user to `/checkout?lang=en` to pick another payment method without losing their seats!

### Stage D — Clean Cancellation / Release
- From `/checkout?lang=en`, clicking **"CANCEL AND RELEASE MY SEATS"** (`button[data-testid="tenant-checkout-cancel"]`) calls `POST /inventory/api/shows/{showId}/release-seats`, clears `sessionStorage["tenant-direct-checkout"]`, and navigates back to `/showtimes`.
- On tab close / unload, the frontend client supports `keepalive: true` on `release-seats`.

---

## 4. Business Rules, Limits & Edge Cases

| Rule / Constraint | Verified Value / Behavior |
|---|---|
| **Max Seats Per Transaction** | **10 seats** (`SEAT_LIMIT_EXCEEDED` enforced both client-side and server-side). |
| **Orphan / Single-Seat Gap Rule** | **None.** You can leave a single empty seat between booked and selected seats; no contiguous-seat constraint is enforced by Star Cineplex. |
| **Online Sales Cutoff** | `effectiveOnlineSalesCutoffMinutes: 60` — online booking closes **60 minutes before show start time**. Closed chips display `Booking closed` / `Started` and are non-navigable (`span[data-testid="tenant-showtime-chip-closed"]`). |
| **Online Schedule Horizon** | Controlled dynamically by `GET /ticketing/api/orgs/{orgId}/online-schedule-window` -> `{"visibilityHorizonDays": 2}` (shows Today + next 2 calendar days = 3 days total). |
| **Guest Checkout** | **Disabled** (`guestCheckoutEnabled: false`). Account sign-in is mandatory. |
| **Convenience Fee / VAT** | **৳0.00** added online (`subtotalPaisa === totalPaisa`). Ticket prices already include applicable taxes. |
| **Mobile Number Requirement** | Checkout requires a valid Bangladeshi mobile number matching `/^01[3-9]\d{8}$/` (whitespace/`()`/`-`/leading `+880` normalized to `01...`) to receive the confidential SMS e-ticket booking code. If the user profile lacks a saved phone (`needsPhone === true`), the number typed at checkout is **not persisted** to the profile and must be re-entered on each checkout. |
| **Refund / Exchange Policy** | Terms (`version: 2`) state online tickets are non-refundable and non-exchangeable (though backend exposes `/ticketing/api/bookings/{bookingId}/cancel-quote` and `/cancel` for policy-eligible cancellations). |
| **Concurrent Lock Conflict** | Attempting to lock an already-locked or booked seat returns HTTP `409`, `410`, or `422`, prompting a fresh `GET /availability` fetch and re-selection. |
| **Multi-Category Selection** | A hall can contain multiple seat categories (e.g., Hall 2 has `premium` at ৳400 and `semi-recliner` at ৳500). Users can mix categories within the same 10-seat transaction. |

---

## 5. Showtime Release Monitoring Strategy

Because Star Cineplex fetches the full active schedule in a single unauthenticated call, monitoring newly released movies, dates, or showtimes per branch is remarkably clean and lightweight:

1. **Primary Poll Target:** `GET https://api.kichole.com/inventory/api/shows`
   - Returns all active shows across all 9 branches (~230 objects in one fast JSON response).
   - **No authentication required**; `cache-control` is uncached/dynamic so updates appear immediately.
2. **Metadata Enrichment (Cache & Refresh Slowly — every 5–15 min):**
   - `GET https://api.kichole.com/catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001` — detects newly promoted `isNowShowing: true` or `ComingSoon` movies (match by `slug`, `tmdbId`, or `title.en`).
   - `GET https://api.kichole.com/catalog/api/venues` — maps `venueId` to branch `shortCode` (`BSC`, `SKS`, `SNY`, `CPU`, etc.).
   - `GET https://api.kichole.com/catalog/api/halls` — maps `hallId` to screen name (`Hall 5 (VIP)`) and `tier` (`Regular`, `Premium`, `Atmos`, `VIP`, `Royal`).
   - `GET https://api.kichole.com/ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window` — check if `visibilityHorizonDays` expands ahead of major blockbuster pre-sales!
3. **Diffing Key for New Releases:**
   - Track seen `show.id` values (plus composite key `${show.movieId}:${show.venueId}:${show.date}:${show.time}:${show.hallId}`).
   - Filter actionable shows by:
     - `show.status === "Selling"`
     - `show.availableSeats >= desiredTicketCount`
     - `show.effectiveSalesChannel` is `"Both"` or `"Online"`
     - Current Dhaka time (`UTC+6`) is earlier than `showStartTime - show.effectiveOnlineSalesCutoffMinutes`.
4. **Recommended Polling Cadence:**
   - Routine monitoring: every **30–60 seconds** with jitter.
   - Expected blockbuster drop window: every **5–10 seconds** with exponential backoff on HTTP `429`/`5xx`. Avoid aggressive sub-second polling to stay respectful of Cloudflare rate limits.
