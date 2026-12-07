# ০২ — সম্পূর্ণ API রেফারেন্স

সব ব্যাকএন্ড মাইক্রোসার্ভিস **`https://api.kichole.com`** ডোমেইনে হোস্ট করা, আর অথেনটিকেশন সেশন এন্ডপয়েন্ট ও চেকআউট Server Action-গুলো একই অরিজিন **`https://starcineplex.com`**-এ চলে।

---

## ১. বেস URL, টেন্যান্ট কনস্ট্যান্ট ও সাধারণ হেডার

| কনস্ট্যান্ট | মান |
|---|---|
| **ওয়েব অরিজিন** | `https://starcineplex.com` |
| **API বেস URL** | `https://api.kichole.com` |
| **মিডিয়া CDN** | `https://cdn.kichole.com` |
| **Star Cineplex Org UUID** | `0ab00001-0000-0000-0000-000000000001` |
| **Organizer Slug** | `star-cineplex` |
| **SSLCommerz Merchant Store ID** | `cineplexbd001live` |

### `api.kichole.com`-এর জন্য স্ট্যান্ডার্ড হেডার
```http
Accept: application/json
Content-Type: application/json
Origin: https://starcineplex.com
Referer: https://starcineplex.com/
Authorization: Bearer <accessToken>   # lock/extend/release/ticketing-এ আবশ্যক; catalog ও availability GET-এ ঐচ্ছিক
```
- **CSRF হেডার নেই:** `X-CSRF-TOKEN` ব্যবহার হয় না।
- **সেশন অ্যাফিনিটি কুকি:** `GET /inventory/api/*` কল করলে `api.kichole.com`-এ `HttpOnly; Secure; SameSite=None` কুকি `kichole_inv_aff=<hex>` সেট হয়। `availability` → `lock-seats` → `extend-lock` → `release-seats` কলগুলোতে এই কুকি জারটি সংরক্ষণ করুন।

---

## ২. অথেনটিকেশন ও সেশন API (`https://starcineplex.com`)

অথেনটিকেশনে **দুই স্তরের টোকেন আর্কিটেকচার** ব্যবহৃত হয়:
১. ৩০ দিন মেয়াদী HttpOnly কুকি **`__Host-kc_session`** (Keycloak realm `starcineplex`-ভিত্তিক HS256 JWT) এবং নন-HttpOnly কুকি **`kc_hint=1`**।
২. `GET /api/auth/token` থেকে পাওয়া শর্ট-লিভড (**৫ মিনিট / ৩০০ সেকেন্ড**) Bearer JWT (`typ: "at+jwt"`, `aud: "kichole-api"`), যা ক্লায়েন্টে **৫০ সেকেন্ড** ক্যাশ করা থাকে।

### ২.১ সাইন-ইন (Password + Cloudflare Turnstile)
- **এন্ডপয়েন্ট:** `POST https://starcineplex.com/api/auth/password/sign-in`
- **রিপ্লেযোগ্যতা:** **ব্রাউজার / হিউম্যান ইন্টারেকশন প্রয়োজন** (লাইভ Cloudflare Turnstile `turnstileToken` লাগে)।
- **রিকোয়েস্ট বডি:**
  ```json
  {
    "email": "user@example.com",
    "password": "********",
    "turnstileToken": "<cloudflare-turnstile-response-token>",
    "returnTo": "/shows/{showId}/seats?resume=1"
  }
  ```
- **রেসপন্স (`200 OK`):** `Set-Cookie: __Host-kc_session=...; Path=/; HttpOnly; Secure; SameSite=Lax` এবং `kc_hint=1` সেট করে।
  ```json
  { "ok": true, "returnTo": "/shows/{showId}/seats?resume=1" }
  ```

### ২.২ সাইন-আপ ও পাসওয়ার্ড রিসেট এন্ডপয়েন্টসমূহ
| মেথড ও পাথ | রিকোয়েস্ট বডি | রেসপন্স |
|---|---|---|
| `POST /api/auth/password/sign-up/start` | `{ email, displayName, turnstileToken, locale }` | `202 { "outcome": "code_sent", "challengeId": "..." }` |
| `POST /api/auth/password/sign-up/confirm` | `{ challengeId, code, password, displayName, email?, returnTo }` | `200 { "ok": true, "returnTo": "..." }` |
| `POST /api/auth/password/reset/start` | `{ email, turnstileToken, locale }` | `202 { "outcome": "code_sent", "challengeId": "..." }` |
| `POST /api/auth/password/reset/confirm` | `{ challengeId, code, newPassword, email?, returnTo }` | `200 { "ok": true, "returnTo": "..." }` |
| `POST /api/auth/password/challenge` | `{ challengeId }` | `200 { "email": "..." }` |

### ২.৩ শর্ট-লিভড API অ্যাক্সেস টোকেন সংগ্রহ
- **এন্ডপয়েন্ট:** `GET https://starcineplex.com/api/auth/token`
- **অথ:** কুকি `__Host-kc_session` (`credentials: "include"`)
- **রিপ্লেযোগ্যতা:** ব্রাউজার সেশন কুকি দিয়ে **সরাসরি HTTP রিপ্লেযোগ্য**!
- **রেসপন্স (`200 OK`, `cache-control: no-store`):**
  ```json
  {
    "accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6ImF0K2p3dCJ9...",
    "source": "pwd_access"
  }
  ```

### ২.৪ সেশন কুকি রিফ্রেশ
- **এন্ডপয়েন্ট:** `POST https://starcineplex.com/api/auth/refresh`
- **অথ:** কুকি `__Host-kc_session` (`credentials: "include"`)
- **আচরণ:** `/api/auth/token` থেকে `401` এলে একবার স্বয়ংক্রিয়ভাবে কল হয়। বারবার `401` এলে ফ্রন্টএন্ড `AUTH_CIRCUIT_OPEN` সার্কিট ব্রেকার চালু করে।

### ২.৫ ইউজার প্রোফাইল সংগ্রহ
- **এন্ডপয়েন্ট:** `GET https://starcineplex.com/api/auth/me`
- **অথ:** কুকি `__Host-kc_session`
- **রেসপন্স (`200 OK`):**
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

## ৩. ক্যাটালগ API (`https://api.kichole.com/catalog/api/*`)

সব ক্যাটালগ GET এন্ডপয়েন্ট **পাবলিক (অথ লাগে না)** এবং **১০০% সরাসরি HTTP রিপ্লেযোগ্য**।

### ৩.১ অ্যাক্টিভ মুভির তালিকা
- **এন্ডপয়েন্ট:** `GET /catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001`
  *(কোয়েরি প্যারাম ছাড়াও কল করা যায়: `GET /catalog/api/movies`)*
- **রেসপন্স (`200 OK`):** Movie অবজেক্টের অ্যারে (দেখুন [movies-sample.json](../samples/movies-sample.json))।
  - মূল ফিল্ড: `id`, `title.{en,bn}`, `slug`, `duration`, `releaseDate`, `localReleaseDate`, `bdReleaseMode`, `releaseClassification` (`"NowShowing"` / `"ComingSoon"`), `isNowShowing`, `isUpcoming`, `formats[]` (`["2D", "3D"]`), `certificate`, `tmdbId`, `organizerOrgId`.

### ৩.২ স্লাগ দিয়ে মুভির বিস্তারিত
- **এন্ডপয়েন্ট:** `GET /catalog/api/movies/{slug}` (যেমন: `/catalog/api/movies/avengers-endgame-encore`)
- **রেসপন্স (`200 OK`):** `cast[]`, `tagline`, এবং `enrichment` (TMDB `voteAverage`, `backdropUrl`, `trailerYoutubeId`) সহ মুভি অবজেক্ট।

### ৩.৩ ভেন্যু (ব্রাঞ্চ) তালিকা
- **এন্ডপয়েন্ট:** `GET /catalog/api/venues`
- **রেসপন্স (`200 OK`):** ৯টি অ্যাক্টিভ ব্রাঞ্চের তালিকা (সম্পূর্ণ ফিক্সচার: [venues.json](../samples/venues.json)):

| `shortCode` | `slug` | ব্রাঞ্চের নাম (`name.en`) | `venueId` (UUID) | `cineplexbdLocationId` |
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

### ৩.৪ হল / স্ক্রিন তালিকা
- **এন্ডপয়েন্ট:** `GET /catalog/api/halls`
- **রেসপন্স (`200 OK`):** ৯টি ব্রাঞ্চের মোট **২৭টি স্ক্রিন**।
  - মূল ফিল্ড: `id`, `venueId`, `name.{en,bn}`, `capacity`, `seatMapId`, `cineplexbdHallId`, `tier`, `isActive`.
  - **পর্যবেক্ষিত হল `tier` এনাম:** `"Regular"`, `"Premium"`, `"Atmos"`, `"VIP"`, `"Royal"`.

### ৩.৫ রেফারেন্স ক্যাটালগ এন্ডপয়েন্ট
| মেথড ও এন্ডপয়েন্ট | বিবরণ |
|---|---|
| `GET /catalog/api/genres` | জনরার তালিকা `[{ id, name: { bn, en }, slug }]` |
| `GET /catalog/api/cities` | শহরের তালিকা ও কোঅর্ডিনেট (`Dhaka`, `Chattogram`, `Narayanganj` ইত্যাদি) |
| `GET /catalog/api/languages` | ভাষা লুকআপ `[{ id, name: { bn, en }, code }]` |
| `GET /catalog/api/language-display?orgId=0ab00001-0000-0000-0000-000000000001` | সাবটাইটেল কনফিগ (`exemptLanguageCodes: ["bn", "en"]`) |

---

## ৪. ইনভেন্টরি API (`https://api.kichole.com/inventory/api/*`)

### ৪.১ সব অ্যাক্টিভ শোটাইম
- **এন্ডপয়েন্ট:** `GET /inventory/api/shows` (ঐচ্ছিক ফিল্টার: `?movieId={movieUuid}`)
- **অথ:** প্রয়োজন নেই (সরাসরি HTTP রিপ্লেযোগ্য)
- **রেসপন্স (`200 OK`):** Show অবজেক্টের অ্যারে (দেখুন [show-sample.json](../samples/show-sample.json))।
  - **মূল ফিল্ড:** `id` (UUID), `movieId`, `venueId`, `hallId`, `seatMapId`, `date` (`"YYYY-MM-DD"`), `time` (`"HH:mm"` ঢাকা লোকাল সময়), `format` (`"2D"` | `"3D"`), `status` (`"Selling"`), `totalSeats`, `availableSeats`, `effectiveSalesChannel` (`"Both"`), `effectiveOnlineSalesCutoffMinutes` (`60`), `pricing[]`, `priceRange`.

#### পর্যবেক্ষিত সিট ক্যাটাগরি এনাম ও দামের সীমা (পয়সা = টাকা × ১০০)
| `category` | সাধারণ দামের সীমা (পয়সা) | সাধারণ দামের সীমা (টাকা) |
|---|---|---|
| `premium` | `30000` – `75000` | ৳৩০০ – ৳৭৫০ |
| `regular` | `40000` – `65000` | ৳৪০০ – ৳৬৫০ |
| `lounger` | `40000` – `65000` | ৳৪০০ – ৳৬৫০ |
| `semi-recliner` | `50000` – `75000` | ৳৫০০ – ৳৭৫০ |
| `vip` | `65000` – `120000` | ৳৬৫০ – ৳১,২০০ |
| `recliner` | `120000` – `160000` | ৳১,২০০ – ৳১,৬০০ |
| `royal` | `100000` – `180000` | ৳১,০০০ – ৳১,৮০০ |

### ৪.২ একক শো মেটাডেটা
- **এন্ডপয়েন্ট:** `GET /inventory/api/shows/{showId}`
- **অথ:** প্রয়োজন নেই
- **রেসপন্স (`200 OK`):** `pricing[]` ও `pricingResolvedAtUtc` সহ সম্পূর্ণ Show অবজেক্ট।

### ৪.৩ রিয়েল-টাইম সিট ম্যাপ ও অ্যাভেইলেবিলিটি
- **এন্ডপয়েন্ট:** `GET /inventory/api/shows/{showId}/availability`
- **অথ:** প্রয়োজন নেই (`kichole_inv_aff` কুকি সেট করে; সরাসরি HTTP রিপ্লেযোগ্য)
- **হেডার:** `cache-control: no-store, no-cache, must-revalidate`
- **রেসপন্স (`200 OK`):** (দেখুন [availability-sample.json](../samples/availability-sample.json))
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
- **সিট `status` মান:** `"Available"`, `"Booked"`, `"Locked"` (পাশাপাশি `onlineLocked: true` বা `onlineHold: true` চেক করুন)।
- **আইল / ফাঁকা জায়গা:** অনুপস্থিত `column` ইন্টিজারগুলোই বাস্তব হলের আইল বা হাঁটার পথ নির্দেশ করে।

### ৪.৪ সিট লক করা (৪ মিনিটের হোল্ড)
- **এন্ডপয়েন্ট:** `POST /inventory/api/shows/{showId}/lock-seats`
- **অথ:** `Authorization: Bearer <accessToken>` (আবশ্যক; Bearer JWT সহ সরাসরি HTTP রিপ্লেযোগ্য)
- **রিকোয়েস্ট বডি:**
  ```json
  {
    "ticketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "bookingId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "seatIds": ["A01", "A02"]
  }
  ```
- **রেসপন্স (`200 OK`):**
  ```json
  {
    "message": "Seats locked successfully.",
    "expiresAt": "2026-12-07T14:43:46.4200256Z",
    "seatLockMinutes": 4,
    "seatLockSeconds": 240
  }
  ```
- **এরর রেসপন্স:** `401 Unauthorized` (টোকেন মেয়াদোত্তীর্ণ), `409` / `410` / `422` (সিট ইতিমধ্যে বুক বা লক হয়ে গেছে), এছাড়া `SEAT_LIMIT_EXCEEDED`, `ONLINE_SALES_CLOSED`, `SHOW_ALREADY_STARTED`।

### ৪.৫ সিট লক বাড়ানো (১০ মিনিটের চেকআউট হোল্ড)
- **এন্ডপয়েন্ট:** `POST /inventory/api/shows/{showId}/extend-lock`
- **অথ:** `Authorization: Bearer <accessToken>`
- **রিকোয়েস্ট বডি:** `{ "ticketId": "<uuid>", "seatIds": ["A01", "A02"] }`
- **রেসপন্স (`200 OK`):** `{ "extendedUntil": "2026-12-07T14:50:36.6061294Z", "seatsExtended": ["A01", "A02"], "failedSeats": [] }`

### ৪.৬ লক করা সিট রিলিজ করা
- **এন্ডপয়েন্ট:** `POST /inventory/api/shows/{showId}/release-seats`
- **অথ:** `Authorization: Bearer <accessToken>` (`keepalive: true` সাপোর্ট করে)
- **রিকোয়েস্ট বডি:** `{ "ticketId": "<uuid>", "bookingId": "<uuid>", "seatIds": ["A01"] }`
- **রেসপন্স (`200 OK`):** `{ "message": "Seats released.", "count": 1, "bookedReleasedCount": 0 }`

---

## ৫. চেকআউট Server Actions (`https://starcineplex.com/checkout?lang=en`)

> [!WARNING]
> **ডিপ্লয়মেন্ট-সংবেদনশীল অ্যাকশন হ্যাশ:** Next.js Server Action-এ `next-action` হেডার হ্যাশ (যেমন `400b778dca3988ccce65332d7d27710d41b04e6900`) **প্রতিটি নতুন ফ্রন্টএন্ড ডিপ্লয়মেন্টে বদলে যেতে পারে।** তাই প্রোডাকশন অ্যাপে চেকআউট ধাপটি Playwright দিয়ে চালানোই সবচেয়ে নির্ভরযোগ্য।

সাধারণ হেডার:
`Content-Type: text/plain;charset=UTF-8`, `Accept: text/x-component`, `Cookie: __Host-kc_session=...; kc_hint=1`, `next-action: <hash>`

### ৫.১ অর্ডার প্রিভিউ ও ভ্যালিডেশন
- **রিকোয়েস্ট বডি:** `[{ "showId": "...", "seatIds": ["A01"], "holdExpiresAt": "..." }]`
- **রেসপন্স (`200 OK`):** `{ "ok": true, "order": { "subtotalPaisa": 40000, "totalPaisa": 40000, "movieTitle": "...", "hallName": "Hall 2", ... } }`

### ৫.২ পেমেন্ট ইনিশিয়েশন (SSLCommerz ও Bangla QR উভয়ের জন্যই এক)
- **পর্যবেক্ষিত `next-action` হ্যাশ (ডিসেম্বর ২০২৬):** `400b778dca3988ccce65332d7d27710d41b04e6900`
- **রিকোয়েস্ট বডি:**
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
  - `psp`: `"sslcommerz"` ("Cards & more") অথবা `"sslcommerz-banglaqr"` ("Bangla QR" — বিকাশ/নগদ/ব্যাংক)।
- **রেসপন্স (`200 OK`):**
  ```json
  {
    "ok": true,
    "txnId": "kc_0123456789abcdef012345678",
    "lockTicketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "checkoutUrl": "https://pay.sslcommerz.com/<40-hex-session-key>"
  }
  ```
  - `sslcommerz-banglaqr`-এর ক্ষেত্রে `checkoutUrl` হয়: `https://starcineplex.com/payment/return?txnId=kc_...&channel=banglaqr`

---

## ৬. টিকিটিং, পেমেন্ট স্ট্যাটাস ও CMS API (`https://api.kichole.com`)

| মেথড ও এন্ডপয়েন্ট | অথ | কাজ ও রেসপন্স |
|---|---|---|
| `GET /ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window` | নেই | `{ "visibilityHorizonDays": 2 }` |
| `GET /ticketing/api/payments/methods?orgId=...&inPageQr=true&amountPaisa=40000` | Bearer | উপলব্ধ PSP (`sslcommerz`, `sslcommerz-banglaqr`), `guestCheckoutEnabled: false` |
| `GET /ticketing/api/payments/ticket-food/menu?showId={showId}` | Bearer | ফুড মেনু (বর্তমানে `enabled: false`) |
| `GET /cms/api/checkout-terms/0ab00001-0000-0000-0000-000000000001` | নেই | শর্তাবলি (`version: 2`, ইংরেজি ও বাংলা) |
| `GET /ticketing/api/payments/intent/{txnId}` | Bearer | `status`: `"Pending" \| "Settled" \| "Failed" \| "Expired" \| "ConflictRefundPending" \| "Refunded" \| "RefundFailed"` |
| `POST /ticketing/api/payments/{txnId}/cancel?lockTicketId={uuid}&keepHold=true` | Bearer | হোস্টেড পেমেন্ট ইন্টেন্ট ক্যান্সেল করে |
| `GET /ticketing/api/payments/banglaqr/{txnId}` | Bearer | প্রতি ৩০০০ms-এ পোল করে; `qrPayload` (`"000201..."`), `payByUtc`, `pollAfterMs: 3000` রিটার্ন করে |
| `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId={uuid}&keepHold=true` | Bearer | QR ক্যান্সেল করে কিন্তু **সিট হোল্ড বজায় রাখে** (`holdExpiresAt` রিটার্ন করে) |
| `GET /ticketing/api/bookings?userId={userId}&page=1&pageSize=100` | Bearer | ইউজারের কেনা টিকিটের তালিকা (`items[]`, `totalCount`) |
| `GET /ticketing/api/bookings/{bookingId}/cancel-quote` | Bearer | ক্যান্সেল চার্জ ও রিফান্ড হিসাব |
| `POST /ticketing/api/bookings/{bookingId}/cancel` | Bearer | `{ reason, expectedChargePaisa }` |

### SSLCommerz গেটওয়ের তথ্য (লাইভ যাচাইকৃত)
- **হোস্টেড URL:** `https://pay.sslcommerz.com/<40-hex-session-key>` (`store_id: "cineplexbd001live"`, **৩ মিনিটের কাউন্টডাউন** `max_duration_min: "3"`)।
- **সক্রিয় চ্যানেল:** **VISA**, **Mastercard**, **AMEX**, **Diners Club**, **DBBL Nexus** এবং **Bangla QR** (`is_bangla_qr_enabled: 1`)।
- **গুরুত্বপূর্ণ নোট:** SSLCommerz-এ সরাসরি `mobilebanking` ও `internetbanking` ট্যাব ফাঁকা রাখা আছে — তাই **বিকাশ ও নগদ পেমেন্টের জন্য Bangla QR ব্যবহার করা হয়**!

---

## ৭. সরাসরি HTTP রিপ্লেযোগ্যতা ম্যাট্রিক্স

| ফ্লো ধাপ | সরাসরি HTTP ক্লায়েন্টে চলবে? | শর্ত / সতর্কতা |
|---|---|---|
| ক্যাটালগ (`movies`, `venues`, `halls`, `genres`, `cities`) | **হ্যাঁ (অথ ছাড়া)** | সাধারণ `GET` কল |
| শোটাইম (`shows`, `shows/{id}`, `online-schedule-window`) | **হ্যাঁ (অথ ছাড়া)** | ব্যাকগ্রাউন্ড পোলিংয়ের জন্য আদর্শ |
| রিয়েল-টাইম সিট ম্যাপ (`shows/{id}/availability`) | **হ্যাঁ (অথ ছাড়া)** | লক কলের জন্য `kichole_inv_aff` কুকি সংরক্ষণ করুন |
| লগইন (`POST /api/auth/password/sign-in`) | **না (ব্রাউজার/মানুষ)** | **Cloudflare Turnstile** দ্বারা সুরক্ষিত |
| টোকেন এক্সচেঞ্জ (`GET /api/auth/token`, `POST /api/auth/refresh`) | **হ্যাঁ (কুকি সহ)** | ব্রাউজার লগইন থেকে পাওয়া `__Host-kc_session` কুকি লাগবে |
| সিট লক / এক্সটেন্ড / রিলিজ | **হ্যাঁ (Bearer সহ)** | `Authorization: Bearer` + `kichole_inv_aff` কুকি |
| চেকআউট ও পেমেন্ট ইনিশিয়েশন (`POST /checkout?lang=en`) | **শর্তসাপেক্ষ (Playwright উত্তম)** | প্রতিটি বিল্ডে `next-action` হ্যাশ বদলাতে পারে |
| Bangla QR পোলিং (`GET /ticketing/api/payments/banglaqr/{txnId}`) | **হ্যাঁ (Bearer সহ)** | ৩ সেকেন্ড পরপর `GET` পোল; `qrPayload` দিয়ে সাথে সাথে QR PNG বানানো যায় |
| পেমেন্ট সম্পন্ন করা (SSLCommerz / Bangla QR স্ক্যান) | **ইউজার হ্যান্ডঅফ** | কার্ড OTP/3DS বা মোবাইল অ্যাপ দিয়ে QR স্ক্যান ইউজার নিজে করবে |
