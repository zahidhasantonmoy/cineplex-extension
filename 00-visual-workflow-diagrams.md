# 00 — Visual Workflow Diagrams (ASCII + Mermaid)

This file provides plain-text **ASCII workflow diagrams** (readable in any editor without plugins) alongside **Mermaid diagrams** covering the entire Star Cineplex (`starcineplex.com`) ticket booking flow, APIs, seat-lock lifecycle, DOM/storage handoffs, and Hybrid automation architecture.

---

## 1. End-to-End Ticket Booking & API Workflow (ASCII)

```text
+-----------------------------------------------------------------------------+
| STEP 1: CATALOG & BRANCH DISCOVERY  (Public REST — No Auth Needed)          |
|  - GET api.kichole.com/catalog/api/venues          -> 9 Branches (BSC..FLS) |
|  - GET api.kichole.com/catalog/api/halls           -> 27 Screens & Tiers    |
|  - GET api.kichole.com/catalog/api/movies?listing=active&orgId=0ab00001-... |
+--------------------------------------+--------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| STEP 2: SHOWTIMES & SCHEDULE HORIZON  (Public REST — Best Release Poller)   |
|  - GET api.kichole.com/inventory/api/shows         -> All ~230 Active Shows |
|  - GET api.kichole.com/ticketing/api/orgs/.../online-schedule-window (2d)   |
|  * UI (/showtimes): Date & Branch filtering is 100% client-side (0 calls)   |
|  * Online sales cut off 60 mins before show start                           |
+--------------------------------------+--------------------------------------+
                                       |  Open /shows/{showId}/seats
                                       v
+-----------------------------------------------------------------------------+
| STEP 3: REAL-TIME SEAT MAP & SEAT TYPES  (Public REST — No Auth Needed)     |
|  - GET api.kichole.com/inventory/api/shows/{showId}                         |
|  - GET api.kichole.com/inventory/api/shows/{showId}/availability            |
|    -> Sets cookie: kichole_inv_aff (preserve across lock/release!)          |
|    -> Sparse integer columns = aisles | 7 categories | Max 10 seats         |
|    -> Pure HTML DOM: button[role="gridcell"][data-seat-id="A01"]            |
+--------------------------------------+--------------------------------------+
                                       |
                        +--------------+--------------+
                        | Logged In? (kc_hint=1)      |
                        +--------------+--------------+
                       NO              |              YES
                       |               |               |
                       v               |               v
+------------------------------------+ | +------------------------------------+
| STEP 4A: ANONYMOUS -> LOGIN WALL   | | | STEP 4B: AUTHENTICATED SEAT LOCK   |
| 1. Seat click = client-side only   | | | 1. GET /api/auth/token (5m JWT)    |
| 2. Continue saves sessionStorage:  | | | 2. Click seat -> IMMEDIATE API:    |
|    "tenant-seat-intent"            | | |    POST /shows/{id}/lock-seats     |
| 3. Redirect -> /login?returnTo=... | | |    -> 4-minute hold (240s)         |
| 4. Email + Pass + CF Turnstile     | | | 3. Deselect -> POST /release-seats |
| 5. POST /api/auth/password/sign-in | | | 4. Conflict -> HTTP 409/410/422    |
|    -> Sets __Host-kc_session (30d) | | +------------------+-----------------+
| 6. Returns to /seats?resume=1 -----+-+--------------------+
+------------------------------------+ |
                                       |  Click "Continue"
                                       v
+-----------------------------------------------------------------------------+
| STEP 5: EXTEND HOLD & CHECKOUT  (Bearer JWT + Next.js Server Action)        |
|  1. POST api.kichole.com/inventory/api/shows/{showId}/extend-lock           |
|     -> Extends seat hold from 4 minutes to 10 minutes                       |
|  2. Saves sessionStorage["tenant-direct-checkout"] -> /checkout?lang=en     |
|  3. POST starcineplex.com/checkout?lang=en (Server Action: Order Preview)   |
|     -> subtotalPaisa === totalPaisa (BDT 0 extra convenience fee!)          |
|  4. GET  api.kichole.com/ticketing/api/payments/methods?orgId=...&inPageQr  |
|  5. GET  api.kichole.com/cms/api/checkout-terms/{orgId} (termsVersion: 2)   |
|  6. Fill BD Phone (01[3-9]xxxxxxxx) + Check Terms + Click "Pay ৳..."        |
|  7. POST starcineplex.com/checkout?lang=en (Server Action: Initiate Pay)    |
+--------------------------------------+--------------------------------------+
                                       |
                     +-----------------+-----------------+
                     | Selected Payment Provider (psp)   |
                     +-----------------+-----------------+
        psp = "sslcommerz"             |        psp = "sslcommerz-banglaqr"
        ("Cards & more")               |        ("Bangla QR")
                     |                 |                 |
                     v                 |                 v
+------------------------------------+ | +------------------------------------+
| STEP 6A: SSLCOMMERZ HOSTED GATEWAY | | | STEP 6B: BANGLA QR (bKash / Nagad) |
| - Redirects to:                    | | | - Stays in-app:                    |
|   pay.sslcommerz.com/{40-hex}      | | |   /payment/return?channel=banglaqr |
| - 3-minute gateway timer           | | | - Polls every 3000ms:              |
| - Channels: VISA, MC, AMEX,        | | |   GET /payments/banglaqr/{txnId}   |
|   Diners, DBBL Nexus, Bangla QR    | | |   -> Returns EMVCo qrPayload       |
| - Cancel -> releases seats         | | | - "Pay another way":               |
|   (/shows/{id}/seats?released=1)   | | |   POST /banglaqr/{txnId}/switch    |
|                                    | | |   ?keepHold=true (KEEPS 10m HOLD!) |
+------------------+-----------------+ | +------------------+-----------------+
                   |                   |                    |
                   +-------------------+--------------------+
                                       |  Payment Settled
                                       v
+-----------------------------------------------------------------------------+
| STEP 7: TICKET CONFIRMATION & MY TICKETS                                    |
|  - GET api.kichole.com/ticketing/api/payments/intent/{txnId} -> "Settled"   |
|  - GET api.kichole.com/ticketing/api/bookings?userId={id}&page=1&pageSize=  |
|  - SMS e-ticket booking code sent to checkout mobile number                 |
+-----------------------------------------------------------------------------+
```

---

## 2. Seat Hold / Lock TTL Lifecycle (ASCII)

```text
  [Available Seat]
         |
         |  Click seat (Logged in) -> POST /lock-seats
         v
  [4-Min Selection Hold] <--- Clicking another seat resets timer to +4m
         |
         +--- Deselect seat ------> POST /release-seats -----> [Available]
         |
         |  Click "Continue" -----> POST /extend-lock
         v
  [10-Min Checkout Hold]
         |
         +--- Click "CANCEL AND RELEASE MY SEATS" --> POST /release-seats -> [Available]
         |
         +--- psp = "sslcommerz" ------------> [3-Min SSLCommerz Gateway]
         |                                        |-- Paid ------> [Booked / Settled]
         |                                        +-- Cancelled -> [Available (Released)]
         |
         +--- psp = "sslcommerz-banglaqr" ---> [In-App Bangla QR (3s Poll)]
                                                  |-- Paid ------> [Booked / Settled]
                                                  +-- Switch (?keepHold=true) -> [10-Min Checkout Hold]
```

---

## 3. Hybrid Automatic Booking App Flow (API-First + Playwright Fallback)

```text
  +----------------------------+      +----------------------------+
  | One-Time Human Login       |      | Fast HTTP Release Poller   |
  | (Playwright + Turnstile)   |      | GET /inventory/api/shows   |
  | Saves __Host-kc_session    |      | (every 5-30s, zero auth)   |
  +-------------+--------------+      +-------------+--------------+
                | 30d Cookie                        | New matching showId
                v                                   v
  +----------------------------+      +----------------------------+
  | Token & Lock Manager       |<-----+ Smart Seat Selector        |
  | 1. GET /api/auth/token     |      | GET /shows/{id}/availability|
  | 2. POST /lock-seats (batch)|      | Contiguous + Row + Center  |
  | 3. POST /extend-lock (10m) |      | + Tier Fallback Algorithm  |
  +-------------+--------------+      +----------------------------+
                |
                | Inject sessionStorage["tenant-direct-checkout"]
                v
  +------------------------------------------------------------------+
  | Playwright Checkout Teleport (Desktop 1280x800, saved cookies)   |
  | 1. Open /checkout?lang=en (handles rotating Next.js action hash) |
  | 2. Verify totalPaisa -> Pick PSP -> Fill Phone -> Check Terms    |
  | 3. Click "Pay ৳..." -> Capture SSLCommerz URL or Bangla QR txnId |
  +-------------------------------+----------------------------------+
                                  |
             +--------------------+--------------------+
             |                                         |
             v                                         v
  +-------------------------+               +-------------------------+
  | Push SSLCommerz Link    |               | Render qrPayload -> PNG |
  | (Cards / 3-min window)  |               | Push to Telegram/Web UI |
  +-------------------------+               | (Scan in bKash / Nagad) |
                                            +-------------------------+
```

---

## 4. Full End-to-End Flowchart (Mermaid)

```mermaid
flowchart TD
    A["1. Catalog & Venues\nGET /catalog/api/venues, /halls, /movies"] --> B["2. Showtimes Poll\nGET /inventory/api/shows"]
    B --> C["3. Real-Time Seat Map\nGET /shows/{id}/availability\nSets kichole_inv_aff"]
    C --> D{"Authenticated?\nkc_hint=1"}
    D -- No --> E["4A. Save tenant-seat-intent\n/login + Cloudflare Turnstile\nPOST /api/auth/password/sign-in"]
    E --> F["Resume /seats?resume=1"]
    D -- Yes --> G["4B. GET /api/auth/token (5m JWT)\nPOST /lock-seats (4m TTL)"]
    F --> G
    G --> H["5. Click Continue\nPOST /extend-lock (10m TTL)\nSave tenant-direct-checkout"]
    H --> I["6. /checkout?lang=en\nNext.js Server Action Preview\nPhone + Terms v2 + Click Pay"]
    I --> J{"Selected PSP"}
    J -- "sslcommerz" --> K["7A. Hosted Gateway (3m)\npay.sslcommerz.com/{session}\nVisa / MC / AMEX / Nexus"]
    J -- "sslcommerz-banglaqr" --> L["7B. In-App Bangla QR\nPoll GET /banglaqr/{txnId} (3s)\nbKash / Nagad / Bank App"]
    L -- "Pay another way\n/switch?keepHold=true" --> I
    K -- "Paid" --> M["8. Confirmed Booking\nGET /ticketing/api/bookings"]
    L -- "Settled" --> M
    K -- "Cancel" --> N["Seats Released\n/shows/{id}/seats?released=1"]
    I -- "Cancel Checkout" --> O["POST /release-seats"]
```
