# স্টার সিনেপ্লেক্স (`starcineplex.com`) — টিকিট বুকিং টেকনিক্যাল স্পেসিফিকেশন (বাংলা)

> **লাইভ সাইট যাচাইয়ের তারিখ:** ৭ ডিসেম্বর, ২০২৬ (`https://starcineplex.com`)
> **টার্গেট আর্কিটেকচার:** হাইব্রিড অটোমেশন (API-ফার্স্ট + Playwright/ব্রাউজার ফলব্যাক)

এই ডকুমেন্টেশন স্যুটটিতে স্টার সিনেপ্লেক্সের অনলাইন টিকিট বুকিং ওয়ার্কফ্লো, ব্যাকএন্ড REST API, Next.js Server Action, DOM সিলেক্টর, সিট-হোল্ড লাইফসাইকেল এবং মাল্টি-পেমেন্ট হ্যান্ডঅফ (SSLCommerz কার্ড এবং বিকাশ/নগদ/ব্যাংক অ্যাপের জন্য Bangla QR)-এর সম্পূর্ণ লাইভ-যাচাইকৃত রিভার্স-ইঞ্জিনিয়ারিং ব্লুপ্রিন্ট দেওয়া হয়েছে।

---

## সংক্ষিপ্ত সারসংক্ষেপ ও আর্কিটেকচার

স্টার সিনেপ্লেক্স (`https://starcineplex.com`) কোনো পুরনো কাস্টম মনো-অ্যাপ নয় — এটি **Ki Chole** টিকিটিং প্ল্যাটফর্মের একটি হোয়াইট-লেবেল টেন্যান্ট হিসেবে চলে:

| স্তর (Layer) | টেকনোলজি / হোস্ট | মূল বিবরণ |
|---|---|---|
| **ওয়েব ফ্রন্টএন্ড** | `https://starcineplex.com` | **Next.js App Router** (React Server Components + Turbopack), Tailwind CSS, Lucide আইকন |
| **API গেটওয়ে / মাইক্রোসার্ভিস** | `https://api.kichole.com` | `/catalog/api/*`, `/inventory/api/*`, `/ticketing/api/*`, `/cms/api/*` এর অধীনে মাইক্রোসার্ভিস |
| **মিডিয়া CDN** | `https://cdn.kichole.com` | মুভির পোস্টার, ব্যানার এবং প্রোমোশনাল ছবি |
| **টেন্যান্ট আইডেন্টিটি** | Org UUID `0ab00001-0000-0000-0000-000000000001` | `organizerSlug: "star-cineplex"`, `data-theme="star-cineplex"`, `data-branding-mode="locked-cinema"` |
| **অথেনটিকেশন** | Keycloak-ভিত্তিক (`__Host-kc_session`) + শর্ট-লিভড Bearer JWT | `/login` পেজে Email + Password + **Cloudflare Turnstile**; ৩০ দিনের HttpOnly সেশন কুকি `GET /api/auth/token` দিয়ে ৫ মিনিটের Bearer JWT দেয় |
| **এজ / WAF** | Cloudflare | ক্যাটালগ ও ইনভেন্টরি API-তে সাধারণ CDN প্রক্সি (পাবলিক GET-এ কোনো JS চ্যালেঞ্জ নেই); লগইন ফর্মে Turnstile সক্রিয় |
| **পেমেন্ট গেটওয়ে** | **SSLCommerz** (`pay.sslcommerz.com`) ও **Bangla QR** (ইন-অ্যাপ EMVCo QR) | হোস্টেড SSLCommerz-এ কার্ড (Visa/MC/AMEX/Diners/Nexus); **বিকাশ, নগদ ও ব্যাংক অ্যাপে** পেমেন্ট ইন-অ্যাপ Bangla QR (`sslcommerz-banglaqr`)-এর মাধ্যমে |
| **টাকার হিসাব** | ইন্টিজার **পয়সা** (`BDT × 100`) | যেমন `40000` = ৳৪০০.০০; চেকআউটে **৳০ অতিরিক্ত কনভিনিয়েন্স ফি / ভ্যাট** |

### অটোমেশনের জন্য মূল শিক্ষণীয় বিষয়
১. **পাবলিক ক্যাটালগ ও রিয়েল-টাইম সিট অ্যাভেইলেবিলিটি ওপেন REST API:** `GET /catalog/api/movies`, `/catalog/api/venues`, `/catalog/api/halls`, `/inventory/api/shows`, এবং `/inventory/api/shows/{showId}/availability` কোনো অথেনটিকেশন বা ব্রাউজার চ্যালেঞ্জ ছাড়াই সরাসরি HTTP-তে কাজ করে।
২. **লগইন অবস্থায় সিটে ক্লিক করলেই সাথে সাথে সিট লক হয়:** অ্যাভেইলেবল সিটে ক্লিক করলে সাথে সাথে `POST /inventory/api/shows/{showId}/lock-seats` কল হয় (৪ মিনিটের হোল্ড)। **Continue** বাটনে ক্লিক করলে `POST /inventory/api/shows/{showId}/extend-lock` দিয়ে হোল্ড ১০ মিনিটে বর্ধিত হয়।
৩. **চেকআউট ভ্যালিডেশন ও পেমেন্ট ইনিশিয়েশন Next.js Server Action ব্যবহার করে:** চেকআউট প্রিভিউ এবং পেমেন্ট শুরু করা (`sslcommerz` বা `sslcommerz-banglaqr`) — উভয়ই `POST https://starcineplex.com/checkout?lang=en` এন্ডপয়েন্টে `next-action` হ্যাশ হেডার ও `__Host-kc_session` কুকি পাঠায়। যেহেতু ফ্রন্টএন্ড ডিপ্লয়মেন্টে Server Action হ্যাশ বদলে যেতে পারে, তাই **লগইন এবং চেকআউট/পেমেন্ট ইনিশিয়েশন ধাপে Playwright ফলব্যাক ব্যবহার করা সবচেয়ে নিরাপদ**, আর মনিটরিং, সিট সিলেকশন ও সিট লকিং API দিয়ে দ্রুতগতিতে করা যাবে।
৪. **সিঙ্গেল-সিট গ্যাপ (Orphan Seat) নিয়ম নেই:** সিট ম্যাপে প্রতি ট্রানজেকশনে সর্বোচ্চ **১০টি সিট** নেওয়া যায়; মাঝে ১টি সিট ফাঁকা রাখলে কোনো ব্লক বা এরর আসে না।
৫. **গেস্ট চেকআউট বন্ধ:** `guestCheckoutEnabled: false`। সিট লক বা পেমেন্ট করার জন্য লগইন থাকা বাধ্যতামূলক।

---

## এন্ড-টু-এন্ড বুকিং সিকোয়েন্স ডায়াগ্রাম

```mermaid
sequenceDiagram
    autonumber
    actor User as অটোমেশন / ইউজার
    participant Web as starcineplex.com (Next.js)
    participant API as api.kichole.com
    participant PSP as SSLCommerz / Bangla QR

    Note over User,API: ধাপ ১ — ডিসকভারি ও শোটাইম মনিটরিং (অথ লাগে না)
    User->>API: GET /catalog/api/venues & /catalog/api/movies?listing=active&orgId=...
    API-->>User: ৯টি ব্রাঞ্চ + অ্যাক্টিভ মুভি তালিকা
    User->>API: GET /inventory/api/shows (অথবা ?movieId=...)
    API-->>User: অ্যাক্টিভ শোটাইম (id, venueId, hallId, date, time, format, pricing[])
    User->>API: GET /inventory/api/shows/{showId}/availability
    API-->>User: রিয়েল-টাইম সিট গ্রিড (seatId, row, column, category, status)

    Note over User,Web: ধাপ ২ — অথেনটিকেশন ও শর্ট-লিভড টোকেন সংগ্রহ
    User->>Web: /login দিয়ে লগইন (Email + Password + Cloudflare Turnstile)
    Web-->>User: Set-Cookie: __Host-kc_session (HttpOnly, 30d) + kc_hint=1
    User->>Web: GET /api/auth/token (Cookie: __Host-kc_session)
    Web-->>User: { accessToken: "<5-min JWT>" }

    Note over User,API: ধাপ ৩ — সিট লক ও চেকআউট ট্রানজিশন
    User->>API: POST /inventory/api/shows/{showId}/lock-seats (Bearer JWT)
    API-->>User: 200 OK { expiresAt: +4 min, seatLockSeconds: 240 }
    User->>API: POST /inventory/api/shows/{showId}/extend-lock (Bearer JWT)
    API-->>User: 200 OK { extendedUntil: +10 min, seatsExtended: [...] }

    Note over User,PSP: ধাপ ৪ — চেকআউট ও পেমেন্ট হ্যান্ডঅফ
    User->>Web: POST /checkout?lang=en (Next.js Server Action: অর্ডার ভ্যালিডেশন)
    Web-->>User: অর্ডার সামারি (subtotalPaisa == totalPaisa)
    User->>API: GET /ticketing/api/payments/methods?orgId=...&inPageQr=true&amountPaisa=...
    API-->>User: ["sslcommerz", "sslcommerz-banglaqr"]
    User->>Web: POST /checkout?lang=en (Server Action: psp + phone + termsVersion সহ পেমেন্ট শুরু)
    Web-->>User: { ok: true, txnId, lockTicketId, checkoutUrl }

    alt psp == "sslcommerz" (কার্ড / Visa / MC / AMEX / Nexus)
        User->>PSP: https://pay.sslcommerz.com/<40-hex-session> এ রিডাইরেক্ট (৩ মিনিট টাইমার)
        PSP-->>Web: POST /payment/return?txnId=...&status=success|cancelled
    else psp == "sslcommerz-banglaqr" (বিকাশ / নগদ / ব্যাংক অ্যাপ)
        User->>Web: /payment/return?txnId=...&channel=banglaqr এ নেভিগেট
        loop প্রতি ৩০০০ ms পরপর পোল
            User->>API: GET /ticketing/api/payments/banglaqr/{txnId}
            API-->>User: { status: "Pending"|"Settled", qrPayload: "000201...", payByUtc }
        end
    end
```

---

## ডকুমেন্টেশন সূচিপত্র (বাংলা)

| ডকুমেন্ট | বিষয়বস্তু |
|---|---|
| [00-visual-workflow-diagrams.md](./00-visual-workflow-diagrams.md) | সম্পূর্ণ বুকিং পাইপলাইন, সিট-হোল্ড TTL লাইফসাইকেল এবং হাইব্রিড অটোমেশনের সহজ ASCII ও Mermaid ভিজ্যুয়াল ডায়াগ্রাম |
| [01-booking-workflow.md](./01-booking-workflow.md) | সম্পূর্ণ বুকিং স্টেট মেশিন, URL রুট, সিট-হোল্ড TTL লাইফসাইকেল, এরর স্টেট এবং শোটাইম রিলিজ মনিটরিং গাইড |
| [02-api-reference.md](./02-api-reference.md) | প্রতিটি REST ও Next.js Server Action API-এর বিস্তারিত স্পেসিফিকেশন: হেডার, কুকি, রিকোয়েস্ট/রেসপন্স স্কিমা, ব্রাঞ্চ/হল/সিট-ক্যাটাগরি এনাম এবং রিপ্লেযোগ্যতা |
| [03-dom-and-ui-reference.md](./03-dom-and-ui-reference.md) | ফ্রন্টএন্ড আর্কিটেকচার, ব্রাউজার স্টোরেজ কী, প্রতিটি স্ক্রিনের যাচাইকৃত CSS/`data-testid`/ARIA সিলেক্টর, সিট ম্যাপ জ্যামিতি এবং ডেস্কটপ বনাম মোবাইল (`375px`) পার্থক্য |
| [04-hybrid-automation-blueprint.md](./04-hybrid-automation-blueprint.md) | হাইব্রিড (API-ফার্স্ট + Playwright ফলব্যাক) অটো-বুকিং অ্যাপ বানানোর পূর্ণাঙ্গ ইঞ্জিনিয়ারিং আর্কিটেকচার ও কোড লজিক |

### স্যানিটাইজড JSON স্যাম্পল ফিক্সচার (`../samples/`)

| স্যাম্পল ফাইল | বিষয়বস্তু |
|---|---|
| [venues.json](../samples/venues.json) | ৯টি অ্যাক্টিভ স্টার সিনেপ্লেক্স ব্রাঞ্চের তালিকা (UUID, `shortCode`, `slug`, `cineplexbdLocationId`, `houseHours`) |
| [movies-sample.json](../samples/movies-sample.json) | মুভি ও হল ক্যাটালগ আইটেম স্কিমা |
| [show-sample.json](../samples/show-sample.json) | `pricing[]`, `priceRange`, `effectiveOnlineSalesCutoffMinutes` সহ শোটাইম ও শিডিউল হরাইজন কনফিগ |
| [availability-sample.json](../samples/availability-sample.json) | লাইভ সিট-ম্যাপ রেসপন্স (স্পার্স কলাম আইল, Available/Booked স্ট্যাটাস, মাল্টি-ক্যাটাগরি সিট) |
| [lock-and-extend.json](../samples/lock-and-extend.json) | `lock-seats`, `extend-lock`, এবং `release-seats` রিকোয়েস্ট/রেসপন্স |
| [checkout-and-payment.json](../samples/checkout-and-payment.json) | চেকআউট অর্ডার প্রিভিউ, পেমেন্ট মেথড, Server Action ইনিশিয়েশন, SSLCommerz এবং Bangla QR পোলিং পেলোড |
