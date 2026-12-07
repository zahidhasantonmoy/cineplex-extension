# Star Cineplex (`starcineplex.com`) — Ticket Booking Technical Specification

> **Last Verified Against Live Site:** December 7, 2026 (`https://starcineplex.com`)
> **Target Architecture:** Hybrid Automation (API-first + Playwright/Browser fallback)

This documentation suite provides a complete, live-verified reverse-engineering blueprint of Star Cineplex's online ticket booking workflow, backend REST APIs, Next.js Server Actions, DOM selectors, seat-hold lifecycle, and multi-payment handoff (SSLCommerz Cards & Bangla QR for bKash/Nagad/bank apps).

---

## Executive Summary & Architecture

Star Cineplex (`https://starcineplex.com`) is **not** a bespoke legacy monolith—it runs as a white-label tenant on the **Ki Chole** ticketing platform:

| Layer | Technology / Host | Key Details |
|---|---|---|
| **Web Frontend** | `https://starcineplex.com` | **Next.js App Router** (React Server Components + Turbopack), Tailwind CSS, Lucide icons |
| **API Gateway / Microservices** | `https://api.kichole.com` | Microservices under `/catalog/api/*`, `/inventory/api/*`, `/ticketing/api/*`, `/cms/api/*` |
| **Media CDN** | `https://cdn.kichole.com` | Movie posters, banners, and promotional images |
| **Tenant Identity** | Org UUID `0ab00001-0000-0000-0000-000000000001` | `organizerSlug: "star-cineplex"`, `data-theme="star-cineplex"`, `data-branding-mode="locked-cinema"` |
| **Authentication** | Keycloak-backed (`__Host-kc_session`) + short-lived Bearer JWT | Email + Password + **Cloudflare Turnstile** on `/login`; 30-day HttpOnly session cookie exchanges for 5-min Bearer JWT via `GET /api/auth/token` |
| **Edge / WAF** | Cloudflare | Standard CDN proxy on catalog/inventory APIs (no JS challenge on public GETs); Turnstile enforced on auth forms |
| **Payment Gateways** | **SSLCommerz** (`pay.sslcommerz.com`) & **Bangla QR** (in-app EMVCo QR) | Cards (Visa/MC/AMEX/Diners/Nexus) via hosted SSLCommerz; **bKash, Nagad & bank apps** via in-app Bangla QR (`sslcommerz-banglaqr`) |
| **Currency Representation** | Integer **paisa** (`BDT × 100`) | e.g., `40000` = ৳400.00; **৳0 convenience fee / VAT** added at checkout |

### Key Automation Takeaways
1. **Public Catalog & Real-Time Seat Availability are Open REST APIs:** `GET /catalog/api/movies`, `/catalog/api/venues`, `/catalog/api/halls`, `/inventory/api/shows`, and `/inventory/api/shows/{showId}/availability` work directly over HTTP without authentication or browser challenges.
2. **Seat Locking Happens Immediately on Seat Click (When Logged In):** Clicking an available seat calls `POST /inventory/api/shows/{showId}/lock-seats` (4-minute hold). Clicking **Continue** extends the hold to 10 minutes via `POST /inventory/api/shows/{showId}/extend-lock`.
3. **Checkout Order Validation & Payment Initiation Use Next.js Server Actions:** Both previewing checkout and initiating payment (`sslcommerz` or `sslcommerz-banglaqr`) call `POST https://starcineplex.com/checkout?lang=en` with a `next-action` hash header and the `__Host-kc_session` cookie. Because Server Action hashes can change on frontend deployments, **Playwright fallback is strongly recommended for the Login and Checkout/Payment Initiation steps**, while all monitoring, seat selection, and seat locking run at API speed.
4. **No Single-Seat Gap (Orphan Seat) Restriction:** The seat map enforces a maximum of **10 seats per transaction**, with no client-side orphan-seat gap rule.
5. **No Guest Checkout:** `guestCheckoutEnabled: false`. An authenticated session is mandatory before locking seats or initiating payment.

---

## End-to-End Booking Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    actor User as Automation / User
    participant Web as starcineplex.com (Next.js)
    participant API as api.kichole.com
    participant PSP as SSLCommerz / Bangla QR

    Note over User,API: Phase 1 — Discovery & Showtime Monitoring (No Auth Needed)
    User->>API: GET /catalog/api/venues & /catalog/api/movies?listing=active&orgId=...
    API-->>User: 9 Branches + Active Movies
    User->>API: GET /inventory/api/shows (or ?movieId=...)
    API-->>User: Active Showtimes (id, venueId, hallId, date, time, format, pricing[])
    User->>API: GET /inventory/api/shows/{showId}/availability
    API-->>User: Real-time Seat Grid (seatId, row, column, category, status)

    Note over User,Web: Phase 2 — Auth & Short-Lived Token Acquisition
    User->>Web: Login via /login (Email + Password + Cloudflare Turnstile)
    Web-->>User: Set-Cookie: __Host-kc_session (HttpOnly, 30d) + kc_hint=1
    User->>Web: GET /api/auth/token (Cookie: __Host-kc_session)
    Web-->>User: { accessToken: "<5-min JWT>" }

    Note over User,API: Phase 3 — Seat Lock & Checkout Transition
    User->>API: POST /inventory/api/shows/{showId}/lock-seats (Bearer JWT)
    API-->>User: 200 OK { expiresAt: +4 min, seatLockSeconds: 240 }
    User->>API: POST /inventory/api/shows/{showId}/extend-lock (Bearer JWT)
    API-->>User: 200 OK { extendedUntil: +10 min, seatsExtended: [...] }

    Note over User,PSP: Phase 4 — Checkout & Payment Handoff
    User->>Web: POST /checkout?lang=en (Next.js Server Action: validate order)
    Web-->>User: Order Summary (subtotalPaisa == totalPaisa)
    User->>API: GET /ticketing/api/payments/methods?orgId=...&inPageQr=true&amountPaisa=...
    API-->>User: ["sslcommerz", "sslcommerz-banglaqr"]
    User->>Web: POST /checkout?lang=en (Server Action: initiate payment with psp + phone + termsVersion)
    Web-->>User: { ok: true, txnId, lockTicketId, checkoutUrl }

    alt psp == "sslcommerz" (Cards / Visa / MC / AMEX / Nexus)
        User->>PSP: Navigate to https://pay.sslcommerz.com/<40-hex-session> (3-min gateway timer)
        PSP-->>Web: POST /payment/return?txnId=...&status=success|cancelled
    else psp == "sslcommerz-banglaqr" (bKash / Nagad / Bank Apps)
        User->>Web: Navigate to /payment/return?txnId=...&channel=banglaqr
        loop Poll every 3000 ms
            User->>API: GET /ticketing/api/payments/banglaqr/{txnId}
            API-->>User: { status: "Pending"|"Settled", qrPayload: "000201...", payByUtc }
        end
    end
```

---

## Documentation Index

> **বাংলা সংস্করণ (Bengali Docs):** সম্পূর্ণ ডকুমেন্টেশনের বাংলা ভার্সন দেখুন এখানে — [docs/bangla/README.md](./bangla/README.md)

| Document | Purpose |
|---|---|
| [00-visual-workflow-diagrams.md](./00-visual-workflow-diagrams.md) | Plain-text ASCII & Mermaid visual workflow diagrams for the full booking pipeline, seat-hold TTL lifecycle, and Hybrid automation flow |
| [01-booking-workflow.md](./01-booking-workflow.md) | Complete booking state machine, URL routes, seat-hold TTL lifecycle, error states, and showtime release monitoring guide |
| [02-api-reference.md](./02-api-reference.md) | Exhaustive REST & Next.js Server Action API specification: headers, cookies, request/response schemas, branch/hall/seat-category enums, and replayability notes |
| [03-dom-and-ui-reference.md](./03-dom-and-ui-reference.md) | Frontend architecture, storage keys, verified CSS/`data-testid`/ARIA selectors for every screen, seat map grid math, and Desktop (`1280px`) vs. Mobile (`375px`) differences |
| [04-hybrid-automation-blueprint.md](./04-hybrid-automation-blueprint.md) | Engineering architecture for a Hybrid (API-first + Playwright fallback) auto-booking app: release monitor, smart seat selection algorithm, lock manager, payment handoff, and safety guidelines |

### Sanitized Captured JSON Fixtures (`docs/samples/`)

| Sample File | Contents |
|---|---|
| [samples/venues.json](./samples/venues.json) | All 9 active Star Cineplex branches (UUIDs, `shortCode`, `slug`, `cineplexbdLocationId`, `houseHours`) |
| [samples/movies-sample.json](./samples/movies-sample.json) | Movie catalog item schema (Now Showing & Coming Soon metadata) |
| [samples/show-sample.json](./samples/show-sample.json) | Showtime object schema with `pricing[]`, `priceRange`, `effectiveOnlineSalesCutoffMinutes`, and schedule horizon config |
| [samples/availability-sample.json](./samples/availability-sample.json) | Live seat-map availability response showing sparse columns, available/booked statuses, and multi-category seats |
| [samples/lock-and-extend.json](./samples/lock-and-extend.json) | `lock-seats`, `extend-lock`, and `release-seats` request/response pairs |
| [samples/checkout-and-payment.json](./samples/checkout-and-payment.json) | Checkout order preview, payment methods, checkout terms, Server Action initiation, SSLCommerz intent, and Bangla QR polling payloads |
