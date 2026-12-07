# ০১ — এন্ড-টু-এন্ড বুকিং ওয়ার্কফ্লো ও স্টেট মেশিন

এই ডকুমেন্টে `https://starcineplex.com`-এর প্রতিটি রুট, স্টেট ট্রানজিশন, হোল্ড টাইমার, ক্যান্সেলেশন পথ এবং শোটাইম রিলিজের নিয়মাবলি তুলে ধরা হয়েছে।

---

## ১. বুকিং স্টেট মেশিন

```mermaid
stateDiagram-v2
    [*] --> BrowseCatalog: GET / অথবা /showtimes অথবা /movies/{slug}
    BrowseCatalog --> SeatMap: /shows/{showId}/seats ওপেন

    state SeatMap {
        [*] --> ViewingAvailability: GET /shows/{showId} ও /availability
        ViewingAvailability --> SeatsSelectedAnon: সিট ক্লিক (লগইন ছাড়া, শুধু ক্লায়েন্ট-সাইড)
        ViewingAvailability --> SeatsLockedAuth: সিট ক্লিক (লগইন অবস্থায় -> POST /lock-seats, 4m TTL)
        SeatsLockedAuth --> SeatsLockedAuth: আরও সিট ক্লিক (সর্বোচ্চ ১০টি, TTL ৪মি রিসেট)
        SeatsLockedAuth --> ViewingAvailability: শেষ সিট ডিসিলেক্ট (POST /release-seats)
    }

    SeatsSelectedAnon --> LoginWall: Continue ক্লিক (tenant-seat-intent সেভ হয়)
    LoginWall --> SeatMap: POST /api/auth/password/sign-in + Turnstile -> /shows/{showId}/seats?resume=1

    SeatsLockedAuth --> Checkout: Continue ক্লিক -> POST /extend-lock (10m TTL) -> /checkout?lang=en

    state Checkout {
        [*] --> PreviewOrder: Server Action ভ্যালিডেশন + GET /payments/methods + /checkout-terms
        PreviewOrder --> ReadyToPay: PSP সিলেক্ট + Terms চেক + বৈধ BD মোবাইল (01[3-9]xxxxxxxx)
    }

    Checkout --> SeatMap: CANCEL AND RELEASE MY SEATS ক্লিক (POST /release-seats)
    ReadyToPay --> SSLCommerzHosted: Server Action (psp=sslcommerz) -> https://pay.sslcommerz.com/{session}
    ReadyToPay --> BanglaQRInApp: Server Action (psp=sslcommerz-banglaqr) -> /payment/return?txnId=...&channel=banglaqr

    SSLCommerzHosted --> PaymentConfirmed: পেমেন্ট সম্পন্ন -> /payment/return -> /tickets
    SSLCommerzHosted --> SeatMap: ইউজার ক্যান্সেল -> POST /payments/{txnId}/cancel -> /shows/{showId}/seats?released=1

    BanglaQRInApp --> PaymentConfirmed: পোল GET /banglaqr/{txnId} -> Settled
    BanglaQRInApp --> Checkout: "Pay another way" ক্লিক -> POST /banglaqr/{txnId}/switch?keepHold=true (হোল্ড থাকে!)
    BanglaQRInApp --> ExpiredOrFailed: payByUtc সময় শেষ অথবা গেটওয়ে ফেইল্ড

    PaymentConfirmed --> [*]
```

---

## ২. URL রুট ও নেভিগেশন এন্ট্রি পাথ

স্টার সিনেপ্লেক্সে টিকিট কাটার একাধিক পথ আছে, কিন্তু সব পথই শেষ পর্যন্ত সরাসরি লিংকযোগ্য `/shows/{showId}/seats` রুটে নিয়ে যায়:

| রুট | কাজ | ডেটা ফেচিং আচরণ |
|---|---|---|
| `/` | হোমপেজ: হিরো বিলবোর্ড, Now Showing / Coming Soon গ্রিড, "Tonight at" ব্রাঞ্চ পিকার | `/catalog/api/movies?listing=active&orgId=...`, `/catalog/api/venues`, `/inventory/api/shows` লোড করে। `#tonight-branch` পরিবর্তন করলে শুধু ক্লায়েন্ট-সাইডে ফিল্টার হয় (অতিরিক্ত কোনো API কল হয় না)। |
| `/showtimes` | সব ৯টি ব্রাঞ্চ ও ওপেন তারিখের সম্পূর্ণ শিডিউল | পেজ মাউন্ট হওয়ার সময় একবারই `/inventory/api/shows`, `/catalog/api/movies`, `/catalog/api/venues`, `/ticketing/api/orgs/{orgId}/online-schedule-window` লোড করে। তারিখ বা ব্রাঞ্চ বাটন বদলালে **১০০% ক্লায়েন্ট-সাইডে** ফিল্টার হয়, URL বদলায় না। |
| `/movies/{slug}` | একটি নির্দিষ্ট মুভির বিস্তারিত + ব্রাঞ্চ/তারিখ/ফরম্যাট অনুযায়ী শোটাইম | `/catalog/api/movies/{slug}`, `/inventory/api/shows?movieId={movieId}`, `/catalog/api/venues`, `/catalog/api/halls` লোড করে। |
| `/ticket-price` | টিকিটের মূল্যের তালিকা (`?branch={slug}` দিয়ে RSC নেভিগেশন) | SSR/RSC-তে ২৭টি স্ক্রিনের দাম সময় অনুযায়ী (`Weekday matinee`, `Weekday evening`, `Weekend and holidays`) দেখায়। |
| `/shows/{showId}/seats` | ইন্টারঅ্যাক্টিভ সিট ম্যাপ ও রিয়েল-টাইম সিট সিলেকশন | `/inventory/api/shows/{showId}` + `/inventory/api/shows/{showId}/availability` লোড করে। `showId` জানা থাকলে সরাসরি এই লিংকে যাওয়া যায়! `?resume=1` (লগইন-পরবর্তী রিস্টোর) এবং `?lang=en&released=1` (পেমেন্ট ক্যান্সেল রিটার্ন) সাপোর্ট করে। |
| `/login` | Cloudflare Turnstile সহ Email + Password সাইন-ইন | `?returnTo=%2Fshows%2F{showId}%2Fseats%3Fresume%3D1` প্যারাম গ্রহণ করে। |
| `/checkout?lang=en` | অর্ডার সামারি, পেমেন্ট মেথড সিলেকশন, T&C, SMS ফোন নম্বর | `sessionStorage["tenant-direct-checkout"]` থেকে ডেটা পড়ে এবং Next.js Server Action দিয়ে ভ্যালিডেট করে। |
| `/payment/return` | পেমেন্ট কনফার্মেশন, ক্যান্সেলেশন হ্যান্ডলার এবং ইন-পেজ Bangla QR ডিসপ্লে | কোয়েরি প্যারাম: `?txnId=kc_...&channel=banglaqr` (QR পোলিং) অথবা `?txnId=kc_...&status=cancelled` (SSLCommerz রিটার্ন)। |
| `/tickets` | ইউজারের কেনা টিকিট ও ক্যান্সেলেশন ইন্টারফেস | `GET /ticketing/api/bookings?userId={userId}&page=1&pageSize=100` লোড করে। |

---

## ৩. সিট হোল্ড / লক লাইফসাইকেল ও টাইমার

নির্ভরযোগ্য অটোমেশন বানানোর জন্য এই বহু-ধাপের TTL মডেলটি ভালোভাবে বোঝা জরুরি:

### ধাপ ক — প্রাথমিক সিট সিলেকশন লক (৪ মিনিট)
- **ট্রিগার (লগইন ইউজার):** `/shows/{showId}/seats` পেজে যেকোনো অ্যাভেইলেবল সিটে ক্লিক করার সাথে সাথেই।
- **ট্রিগার (লগইন ছাড়া ইউজার):** **কিছুই হয় না।** সিলেকশন শুধু React স্টেটে থাকে; লগইন করে `/shows/{showId}/seats?resume=1`-এ ফিরে এসে `sessionStorage["tenant-seat-intent"]` রিপ্লে না করা পর্যন্ত কোনো API লক হয় না।
- **পদ্ধতি:** ক্লায়েন্ট প্রতি বুকিং সেশনে একটি UUID v4 (`ticketId` = `bookingId`) তৈরি করে এবং নতুন কোনো সিটে ক্লিক করলেই `POST /inventory/api/shows/{showId}/lock-seats` কল করে।
- **TTL:** ব্যাকএন্ড `seatLockMinutes: 4` (`seatLockSeconds: 240`) এবং UTC `expiresAt` রিটার্ন করে। একই `ticketId` দিয়ে নতুন সিট লক করলে `expiresAt` নতুন করে +৪ মিনিটে রিসেট হয়।
- **ডিসিলেক্ট:** আগে সিলেক্ট করা কোনো সিটে আবার ক্লিক করলে সাথে সাথেই `POST /inventory/api/shows/{showId}/release-seats` কল হয়।

### ধাপ খ — চেকআউট এক্সটেনশন লক (১০ মিনিট)
- **ট্রিগার:** `/shows/{showId}/seats` পেজে **Continue** বাটনে ক্লিক করলে।
- **পদ্ধতি:** `{ ticketId, seatIds }` সহ `POST /inventory/api/shows/{showId}/extend-lock` কল হয়।
- **TTL:** ব্যাকএন্ড হোল্ড সময় বাড়িয়ে **~১০ মিনিট** (`extendedUntil` UTC টাইমস্ট্যাম্প) করে এবং `seatsExtended[]` ও `failedSeats[]` রিটার্ন করে।
- **স্টোরেজ হ্যান্ডঅফ:** ক্লায়েন্ট `sessionStorage["tenant-direct-checkout"]`-এ নিচের JSON সেভ করে:
  ```json
  {
    "showId": "af517b58-6747-4f00-be15-b3986a1d3383",
    "seatIds": ["A01"],
    "seatLabels": ["A01"],
    "lockTicketId": "8cd187b5-336b-4ffd-8f5a-e92c88b5d318",
    "holdExpiresAt": "2026-12-07T14:50:36.6061294Z"
  }
  ```

### ধাপ গ — পেমেন্ট গেটওয়ে উইন্ডো
- **SSLCommerz ("Cards & more"):** হোস্টেড গেটওয়ে সেশনে (`pay.sslcommerz.com/{session}`) `max_duration_min: "3"` (**৩ মিনিটের কাউন্টডাউন**) থাকে।
  - ইউজার যদি SSLCommerz-এ **"Go back to previous page"** ক্লিক করে, তাহলে সেটি `/payment/return?txnId=...&status=cancelled`-এ ফিরে আসে, পেমেন্ট ইন্টেন্ট `Failed` হয় (`gateway_failed:CANCELLED:Cancelled by User`) এবং **সিটগুলো রিলিজ হয়ে যায়** (`/shows/{showId}/seats?lang=en&released=1`)।
- **Bangla QR (`sslcommerz-banglaqr`):** ইন-অ্যাপ QR স্ক্রিন `payByUtc` পর্যন্ত প্রতি `3000` ms পরপর `GET /ticketing/api/payments/banglaqr/{txnId}` পোল করে।
  - ইউজার যদি **"Pay another way"** বাটনে ক্লিক করে, তাহলে `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId={uuid}&keepHold=true` কল হয়, যা QR ইন্টেন্ট ক্যান্সেল করে কিন্তু **অ্যাক্টিভ সিট হোল্ডটি ধরে রাখে** (`holdExpiresAt` রিটার্ন করে), যাতে সিট না হারিয়েই `/checkout?lang=en`-এ অন্য পেমেন্ট মেথড নেওয়া যায়!

### ধাপ ঘ — পরিষ্কার ক্যান্সেলেশন / রিলিজ
- `/checkout?lang=en` পেজে **"CANCEL AND RELEASE MY SEATS"** (`button[data-testid="tenant-checkout-cancel"]`) ক্লিক করলে `POST /inventory/api/shows/{showId}/release-seats` কল হয়, `sessionStorage["tenant-direct-checkout"]` মুছে যায় এবং `/showtimes`-এ ফিরে আসে।
- ট্যাব বন্ধ করলে ফ্রন্টএন্ড `keepalive: true` দিয়ে `release-seats` কল করতে পারে।

---

## ৪. ব্যবসায়িক নিয়মাবলি, সীমাবদ্ধতা ও এজ কেস

| নিয়ম / সীমাবদ্ধতা | যাচাইকৃত মান / আচরণ |
|---|---|
| **প্রতি ট্রানজেকশনে সর্বোচ্চ সিট** | **১০টি সিট** (ক্লায়েন্ট ও সার্ভার উভয় দিকেই `SEAT_LIMIT_EXCEEDED` চেক আছে)। |
| **অরফ্যান / সিঙ্গেল-সিট গ্যাপ নিয়ম** | **নেই।** বুক করা সিটের পাশে ১টি ফাঁকা সিট রেখেও সিট সিলেক্ট করা যায়; কোনো কন্টিগুয়াস বাধ্যবাধকতা নেই। |
| **অনলাইন সেলস কাটঅফ** | `effectiveOnlineSalesCutoffMinutes: 60` — শো শুরু হওয়ার **৬০ মিনিট আগে** অনলাইন বুকিং বন্ধ হয়ে যায়। বন্ধ চিপগুলোতে `Booking closed` / `Started` দেখায়। |
| **অনলাইন শিডিউল হরাইজন** | `GET /ticketing/api/orgs/{orgId}/online-schedule-window` থেকে `{"visibilityHorizonDays": 2}` আসে (অর্থাৎ আজ + পরবর্তী ২ দিন = মোট ৩ দিনের শো দেখায়)। |
| **গেস্ট চেকআউট** | **বন্ধ** (`guestCheckoutEnabled: false`)। অ্যাকাউন্টে লগইন করা বাধ্যতামূলক। |
| **কনভিনিয়েন্স ফি / ভ্যাট** | অনলাইনে অতিরিক্ত **৳০.০০** (`subtotalPaisa === totalPaisa`)। টিকিটের দামেই ট্যাক্স অন্তর্ভুক্ত। |
| **মোবাইল নম্বরের শর্ত** | ই-টিকিটের গোপন SMS বুকিং কোড পাঠানোর জন্য বৈধ বাংলাদেশি মোবাইল নম্বর `/^01[3-9]\d{8}$/` দিতে হয় (স্পেস/`()`/`-`/`+880` অটোমেটিক `01...` ফরম্যাটে নেয়)। প্রোফাইলে নম্বর সেভ না থাকলে চেকআউটে দেওয়া নম্বর **প্রোফাইলে সেভ হয় না** — প্রতিবার নতুন করে লিখতে হয়। |
| **রিফান্ড / এক্সচেঞ্জ নীতি** | Terms (`version: 2`) অনুযায়ী অনলাইন টিকিট অফেরতযোগ্য ও পরিবর্তনযোগ্য নয় (যদিও পলিসি অনুযায়ী এলিজিবল ক্যান্সেলেশনের জন্য ব্যাকএন্ডে `/cancel-quote` ও `/cancel` API রয়েছে)। |
| **কনকারেন্ট লক কনফ্লিক্ট** | আগে থেকেই লক বা বুক হয়ে যাওয়া সিট লক করতে গেলে HTTP `409`, `410`, বা `422` আসে; তখন নতুন করে `GET /availability` নিয়ে আবার সিট বাছাই করতে হবে। |
| **মাল্টি-ক্যাটাগরি সিলেকশন** | একটি হলে একাধিক ক্যাটাগরির সিট থাকতে পারে (যেমন Hall 2-তে `premium` ৳৪০০ এবং `semi-recliner` ৳৫০০)। একই অর্ডারে মিশিয়ে সিট নেওয়া যায়। |

---

## ৫. শোটাইম রিলিজ মনিটরিং কৌশল

স্টার সিনেপ্লেক্স যেহেতু কোনো অথেনটিকেশন ছাড়াই একটি মাত্র API কলে সব অ্যাক্টিভ শো দেয়, তাই নতুন মুভি, তারিখ বা শোটাইম রিলিজ মনিটর করা খুবই সহজ ও হালকা:

১. **মূল পোলিং টার্গেট:** `GET https://api.kichole.com/inventory/api/shows`
   - ৯টি ব্রাঞ্চের সব অ্যাক্টিভ শো (~২৩০টি অবজেক্ট) একসাথে পাওয়া যায়।
   - **অথেনটিকেশন লাগে না**; ডাইনামিক রেসপন্স হওয়ায় আপডেট সাথে সাথে দেখা যায়।
২. **মেটাডেটা এনরিচমেন্ট (ধীরে রিফ্রেশ করুন — প্রতি ৫–১৫ মিনিটে):**
   - `GET https://api.kichole.com/catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001` — নতুন `isNowShowing: true` বা `ComingSoon` মুভি শনাক্ত করতে (`slug`, `tmdbId`, বা `title.en` দিয়ে ম্যাচ করুন)।
   - `GET https://api.kichole.com/catalog/api/venues` — `venueId` থেকে ব্রাঞ্চ `shortCode` (`BSC`, `SKS`, `SNY`, `CPU` ইত্যাদি) ম্যাপিং।
   - `GET https://api.kichole.com/catalog/api/halls` — `hallId` থেকে হলের নাম (`Hall 5 (VIP)`) ও `tier` (`Regular`, `Premium`, `Atmos`, `VIP`, `Royal`) ম্যাপিং।
   - `GET https://api.kichole.com/ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window` — বড় ব্লকবাস্টার প্রি-সেলের আগে `visibilityHorizonDays` বাড়ানো হলো কি না তা দেখতে।
৩. **নতুন রিলিজ শনাক্তের ফিল্টার:**
   - আগে দেখা `show.id` (অথবা `${show.movieId}:${show.venueId}:${show.date}:${show.time}:${show.hallId}`) সেট হিসেবে রাখুন।
   - কার্যকর শো ফিল্টার শর্ত:
     - `show.status === "Selling"`
     - `show.availableSeats >= desiredTicketCount`
     - `show.effectiveSalesChannel` হলো `"Both"` অথবা `"Online"`
     - বর্তমান ঢাকা সময় (`UTC+6`) `showStartTime - show.effectiveOnlineSalesCutoffMinutes`-এর আগে হতে হবে।
৪. **সুপারিশকৃত পোলিং ব্যবধান:**
   - সাধারণ সময়ে: জিটারসহ প্রতি **৩০–৬০ সেকেন্ড** পরপর।
   - প্রত্যাশিত টিকিট ড্রপের সময়: প্রতি **৫–১০ সেকেন্ড** পরপর (HTTP `429`/`5xx` পেলে এক্সপোনেনশিয়াল ব্যাকঅফ)। Cloudflare রেট-লিমিট এড়াতে সাব-সেকেন্ড পোলিং করবেন না।
