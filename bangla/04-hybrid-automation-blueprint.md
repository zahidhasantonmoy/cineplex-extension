# ০৪ — হাইব্রিড অটোমেটিক টিকিট বুকিং সিস্টেম ব্লুপ্রিন্ট

এই ব্লুপ্রিন্টটিতে লাইভ API ও DOM ফাইন্ডিংস কাজে লাগিয়ে একটি প্রোডাকশন-রেডি **হাইব্রিড (API-ফার্স্ট + Playwright ফলব্যাক)** অটোমেটিক টিকিট বুকিং অ্যাপ বানানোর পূর্ণাঙ্গ আর্কিটেকচার দেওয়া হয়েছে।

---

## ১. সিস্টেম আর্কিটেকচারের মূল ধারণা

যেসব এন্ডপয়েন্ট ওপেন REST API সেগুলোতে **সরাসরি HTTP কল** ব্যবহার করুন (সর্বোচ্চ গতি, কম মেমরি, ব্রাউজার ওভারহেড নেই), আর শুধুমাত্র দুটি ব্রাউজার-নির্ভর ধাপে **Playwright** ব্যবহার করুন: **Turnstile-সুরক্ষিত লগইন** এবং **Next.js Server Action চেকআউট**।

```mermaid
flowchart TD
    subgraph API_Layer["ফাস্ট HTTP API লেয়ার (Node.js / Python)"]
        M["১. শোটাইম রিলিজ মনিটর\nGET /inventory/api/shows\nGET /catalog/api/movies, venues, halls"]
        S["২. স্মার্ট সিট সিলেক্টর\nGET /shows/{id}/availability\nপাশাপাশি + রো + টিয়ার স্কোরিং"]
        L["৩. সিট লক ও টোকেন ম্যানেজার\nGET /api/auth/token (50s ক্যাশ)\nPOST /lock-seats -> POST /extend-lock"]
        P["৫. পেমেন্ট ওয়াচার\nGET /ticketing/api/payments/banglaqr/{txnId}\nGET /ticketing/api/payments/intent/{txnId}"]
    end

    subgraph Browser_Layer["Playwright ব্রাউজার লেয়ার"]
        A["০. অথ বুটস্ট্র্যাপ (হিউম্যান লগইন)\n/login + Cloudflare Turnstile\n__Host-kc_session কুকি এক্সপোর্ট"]
        C["৪. চেকআউট হ্যান্ডঅফ রানার\nsessionStorage['tenant-direct-checkout'] ইনজেক্ট\n/checkout?lang=en -> Pay ক্লিক"]
    end

    subgraph Notify["ইউজার হ্যান্ডঅফ চ্যানেল (Telegram / Web UI)"]
        N1["SSLCommerz লিংক পাঠান\nhttps://pay.sslcommerz.com/{session}\n(৩ মিনিট কার্ড চেকআউট)"]
        N2["Bangla QR PNG ছবি পাঠান\nqrPayload (EMVCo) থেকে\n(বিকাশ / নগদ / ব্যাংক অ্যাপে স্ক্যান)"]
    end

    A -. "৩০ দিনের সেশন কুকি" .-> L
    M -->|"ম্যাচিং শোটাইম পেলে"| S
    S -->|"সেরা seatIds[]"| L
    L -->|"১০মিনিট এক্সটেন্ডেড lockTicketId"| C
    C -->|"psp=sslcommerz"| N1
    C -->|"psp=sslcommerz-banglaqr"| P
    P -->|"qrPayload PNG"| N2
```

---

## ২. কম্পোনেন্ট ১ — শোটাইম রিলিজ মনিটর

১. **রেফারেন্স ক্যাশ (প্রতি ১০–১৫ মিনিটে রিফ্রেশ করুন):**
   - `GET https://api.kichole.com/catalog/api/venues` → `shortCode` (`BSC`, `SKS`, `SNY`, `CPU`) থেকে `venueId` ম্যাপিং।
   - `GET https://api.kichole.com/catalog/api/halls` → `hallId` থেকে হলের নাম ও `tier` (`VIP`, `Royal`, `Atmos`, `Regular`)।
   - `GET https://api.kichole.com/catalog/api/movies?listing=active&orgId=0ab00001-0000-0000-0000-000000000001` → টার্গেট `movieId` খুঁজে বের করা।
   - `GET https://api.kichole.com/ticketing/api/orgs/0ab00001-0000-0000-0000-000000000001/online-schedule-window` → শিডিউল হরাইজন (`visibilityHorizonDays`) চেক করা।
২. **অ্যাক্টিভ শো পোলার:**
   - `GET https://api.kichole.com/inventory/api/shows` পোল করুন (সাধারণ সময়ে ৩০–৬০ সেকেন্ড, টিকিট ড্রপের সময় ৫–১০ সেকেন্ড জিটারসহ)।
   - `show.status === "Selling"`, `show.availableSeats >= seatCount`, `show.effectiveSalesChannel !== "Counter"`, এবং ঢাকা সময়ে `showStartMs - (effectiveOnlineSalesCutoffMinutes * 60000)` চেক করে বুকযোগ্য শো বাছাই করুন।

---

## ৩. কম্পোনেন্ট ২ — স্মার্ট সিট সিলেকশন ইঞ্জিন

`GET /inventory/api/shows/{showId}/availability` প্রতিটি সিটের পূর্ণাঙ্গ `(row, column)` এবং `category` দেয় (এবং আইলগুলো ফাঁকা `column` সংখ্যা দিয়ে বোঝা যায়), তাই আপনার ইঞ্জিন ১ মিলিসেকেন্ডেরও কম সময়ে সেরা পাশাপাশি সিট বেছে নিতে পারবে।

### অ্যালগরিদমের মূল ধাপ (পাশাপাশি সিট + পছন্দের রো + সেন্টার বায়াস + টিয়ার ফলব্যাক)
1. সব সিটের `min(column)` ও `max(column)` থেকে হলের ঠিক মাঝখানের কলাম (`hallCenterCol`) বের করুন।
2. শুধু `status === "Available" && !onlineLocked && !onlineHold` সিটগুলো নিন।
3. ইউজারের **টিয়ার প্রায়োরিটি লিস্ট** অনুযায়ী (যেমন `['vip', 'semi-recliner', 'premium', 'regular']`) একের পর এক ক্যাটাগরি চেষ্টা করুন।
4. প্রতিটি রো-তে `column` অনুযায়ী সাজিয়ে `column[i+1] === column[i] + 1` চেক করে **নিরবচ্ছিন্ন (Contiguous) ব্লক** বের করুন — এতে দুই সিটের মাঝে ভুল করেও আইল পড়বে না!
5. পছন্দের রো (`preferredRows`, যেমন `['F', 'G', 'H']`) এবং `hallCenterCol`-এর সবচেয়ে কাছের ব্লককে সর্বোচ্চ স্কোর দিন।
6. স্টার সিনেপ্লেক্সে **কোনো সিঙ্গেল-সিট গ্যাপ (Orphan Seat) নিয়ম নেই**, তাই পাশে ১টি সিট ফাঁকা পড়লেও কোনো সমস্যা হবে না।

*(সম্পূর্ণ TypeScript ইমপ্লিমেন্টেশন দেখুন: [04-hybrid-automation-blueprint.md](../04-hybrid-automation-blueprint.md#L68-L162))*

---

## ৪. কম্পোনেন্ট ৩ — সেশন, টোকেন ও সিট-লক ম্যানেজার

1. **একবার হিউম্যান লগইন (Turnstile মেনে চলা):**
   - কখনোই প্রোগ্রাম্যাটিকভাবে Cloudflare Turnstile বাইপাস করার চেষ্টা করবেন না।
   - অ্যাপে একটি `"Connect Star Cineplex Account"` বাটন রাখুন যা ভিজিবল Playwright ব্রাউজারে `https://starcineplex.com/login` ওপেন করবে। ইউজার নিজে লগইন করলে `__Host-kc_session` কুকি ৩০ দিনের জন্য সেভ হয়ে যাবে।
2. **টোকেন ক্যাশ ও রিফ্রেশ:**
   - `GET /api/auth/token` থেকে পাওয়া ৫ মিনিটের Bearer JWT মেমোরিতে **৫০ সেকেন্ড** ক্যাশ করুন।
   - `401` এলে একবার `POST /api/auth/refresh` কল করে আবার টোকেন নিন; আবারও `401` এলে সার্কিট ব্রেকার ট্রিপ করে ইউজারকে পুনরায় লগইন করতে বলুন।
3. **অ্যাটমিক সিট লক ও এরর রিকভারি:**
   - একটি `lockTicketId = crypto.randomUUID()` জেনারেট করুন এবং `GET /availability` থেকে পাওয়া `kichole_inv_aff` কুকি ধরে রাখুন।
   - সবগুলো বাছাই করা সিট একবারে `POST /lock-seats`-এ পাঠান (৪ মিনিটের হোল্ড)। `409`/`410`/`422` পেলে সাথে সাথে নতুন `/availability` এনে অন্য সিটে রিট্রাই করুন (সর্বোচ্চ ৩ বার)।
   - লক সফল হলে সাথে সাথে `POST /extend-lock` কল করে হোল্ড **১০ মিনিট** (`extendedUntil`) বাড়িয়ে নিন।
   - কোনো কারণে চেকআউটে যাওয়ার আগে ব্যর্থ হলে `finally` ব্লকে অবশ্যই `POST /release-seats` কল করে সিট রিলিজ করে দিন।

---

## ৫. কম্পোনেন্ট ৪ — চেকআউট টেলিপোর্ট ও মাল্টি-পেমেন্ট হ্যান্ডঅফ

যেহেতু `/checkout?lang=en` পেজের Next.js `next-action` হ্যাশ প্রতি ডিপ্লয়মেন্টে বদলে যায়, তাই **Playwright টেলিপোর্ট প্যাটার্ন** সবচেয়ে টেকসই:

1. সেভ করা অথেনটিকেটেড `storageState` নিয়ে একটি Playwright পেজ ওপেন করুন (`viewport: { width: 1280, height: 800 }`)।
2. `sessionStorage`-এ `tenant-direct-checkout` সেট করুন (`{ showId, seatIds, seatLabels, lockTicketId, holdExpiresAt }`) এবং সরাসরি `https://starcineplex.com/checkout?lang=en`-এ নেভিগেট করুন।
3. ডিসপ্লে হওয়া মোট দাম (`dd[data-testid="tenant-checkout-total"]`) বাজেটের সাথে মিলিয়ে নিন।
4. পেমেন্ট মেথড বাছাই করুন:
   - **বিকাশ / নগদ / ব্যাংক অ্যাপের জন্য:** `button[role="radio"]:has-text("Bangla QR")` ক্লিক করুন।
   - **কার্ডের (Visa/MC/AMEX/Nexus) জন্য:** ডিফল্ট `Cards & more` রাখুন।
5. `input#tenant-checkout-phone` (খালি থাকলে `01[3-9]xxxxxxxx`), `input[data-testid="tenant-checkout-terms-checkbox"]` চেক করে `button[aria-label^="Pay "]` বাটনে ক্লিক করুন।

### পেমেন্ট চ্যানেল হ্যান্ডলিং
- **Bangla QR (`sslcommerz-banglaqr`):** `/payment/return?txnId=...&channel=banglaqr` থেকে `txnId` নিয়ে `GET /ticketing/api/payments/banglaqr/{txnId}` কল করুন। রেসপন্সের `qrPayload` (`"000201..."`) দিয়ে PNG QR কোড বানিয়ে সাথে সাথে Telegram বা ওয়েব ড্যাশবোর্ডে ইউজারকে পাঠান যাতে সে বিকাশ/নগদ দিয়ে স্ক্যান করে। যদি ইউজার কার্ডে সুইচ করতে চায়, তাহলে `POST /ticketing/api/payments/banglaqr/{txnId}/switch?lockTicketId={uuid}&keepHold=true` কল করলে **১০ মিনিটের সিট হোল্ড না হারিয়েই** কার্ড পেমেন্টে যাওয়া যাবে!
- **SSLCommerz (`sslcommerz`):** রিডাইরেক্ট হওয়া `https://pay.sslcommerz.com/<40-hex>` লিংকটি সাথে সাথে ইউজারকে পাঠান (৩ মিনিটের গেটওয়ে টাইমার) এবং `GET /ticketing/api/payments/intent/{txnId}` দিয়ে পেমেন্ট `Settled` হলো কি না মনিটর করুন।

---

## ৬. নিরাপত্তা ও নৈতিক নির্দেশিকা
- `__Host-kc_session` বা কোনো সেশন স্টোরেজ কখনোই প্লেইনটেক্সটে Git-এ কমিট করবেন না।
- Cloudflare Turnstile বা পেমেন্ট OTP/পিন কখনোই অটো-বাইপাস বা সংরক্ষণ করবেন না — পেমেন্টের চূড়ান্ত অনুমোদন ইউজার নিজেই করবে।
- কোনো সিট ব্যবহার না করলে সাথে সাথে `POST /release-seats` দিয়ে ছেড়ে দিন।
- ক্লাউডফ্লেয়ার রেট-লিমিট এড়াতে জিটারসহ পোলিং (`5s–60s`) এবং `401` সার্কিট ব্রেকার মেনে চলুন।

---

## ৭. ক্রোম এক্সটেনশন (Manifest V3 + TypeScript) অ্যাডাপ্টেশন

আপনি যদি এটি **Chrome Extension (`manifest_version: 3`)** হিসেবে ইউজারের নিজস্ব লগইন-করা ব্রাউজারে চালান, তাহলে Turnstile বা কুকি ম্যানেজমেন্টের ঝামেলা থাকে না—কারণ `__Host-kc_session` ও `kichole_inv_aff` ব্রাউজারেই থাকে:

- **Background Service Worker (`background.ts`):** `host_permissions`-এ `https://starcineplex.com/*` ও `https://api.kichole.com/*` রেখে `fetch()` দিয়ে পাবলিক শো ও সিট ম্যাপ পোল করবে।
- **Content Script (`content.ts` on `starcineplex.com`):**
  1. `fetch('/api/auth/token', { credentials: 'include' })` দিয়ে ৫ মিনিটের Bearer JWT নেবে।
  2. `credentials: 'include'` + `Authorization: Bearer ...` সহ `lock-seats` ও `extend-lock` কল করবে।
  3. `sessionStorage.setItem('tenant-direct-checkout', ...)` সেট করে `/checkout?lang=en`-এ নেভিগেট করবে।
- **React ইনপুট ফিল্ড আপডেট:** React অ্যাপে সরাসরি `el.value = ...` কাজ করে না, তাই `HTMLInputElement.prototype` এর `value` setter কল করে `input` ও `change` ইভেন্ট ডিসপ্যাচ করতে হবে (`input#tenant-checkout-phone` ও `input#tenant-terms-accept`)।
- **DOM ওয়েটিং:** `setTimeout` এর বদলে `MutationObserver` ব্যবহার করে `[role="grid"] button[data-seat-id]` বা `input#tenant-checkout-phone` লোড হওয়া পর্যন্ত অপেক্ষা করুন।
