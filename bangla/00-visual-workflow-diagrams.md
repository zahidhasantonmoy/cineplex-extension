# ০০ — ভিজ্যুয়াল ওয়ার্কফ্লো ডায়াগ্রাম (ASCII + Mermaid)

এই ফাইলে স্টার সিনেপ্লেক্স (`starcineplex.com`) টিকিট বুকিং প্রক্রিয়া, API কল, সিট-লক লাইফসাইকেল, DOM/স্টোরেজ হ্যান্ডঅফ এবং হাইব্রিড অটোমেশন আর্কিটেকচারের সহজ **ASCII ওয়ার্কফ্লো ডায়াগ্রাম** (যেকোনো টেক্সট এডিটরে সরাসরি দেখা যায়) এবং **Mermaid ডায়াগ্রাম** দেওয়া হয়েছে।

---

## ১. এন্ড-টু-এন্ড টিকিট বুকিং ও API ওয়ার্কফ্লো (ASCII)

```text
+-----------------------------------------------------------------------------+
| ধাপ ১: ক্যাটালগ ও ব্রাঞ্চ ডিসকভারি (পাবলিক REST — অথ লাগে না)               |
|  - GET api.kichole.com/catalog/api/venues          -> ৯টি ব্রাঞ্চ (BSC..FLS) |
|  - GET api.kichole.com/catalog/api/halls           -> ২৭টি হল ও টিয়ার       |
|  - GET api.kichole.com/catalog/api/movies?listing=active&orgId=0ab00001-... |
+--------------------------------------+--------------------------------------+
                                       |
                                       v
+-----------------------------------------------------------------------------+
| ধাপ ২: শোটাইম ও শিডিউল হরাইজন (পাবলিক REST — রিলিজ মনিটরিংয়ের মূল API)    |
|  - GET api.kichole.com/inventory/api/shows         -> সব ~২৩০টি অ্যাক্টিভ শো |
|  - GET api.kichole.com/ticketing/api/orgs/.../online-schedule-window (2d)   |
|  * UI (/showtimes): তারিখ ও ব্রাঞ্চ ফিল্টারিং ১০০% ক্লায়েন্ট-সাইড (০ কল)     |
|  * শো শুরুর ৬০ মিনিট আগে অনলাইন টিকিট বিক্রি বন্ধ হয়ে যায়                    |
+--------------------------------------+--------------------------------------+
                                       |  /shows/{showId}/seats ওপেন করুন
                                       v
+-----------------------------------------------------------------------------+
| ধাপ ৩: রিয়েল-টাইম সিট ম্যাপ ও সিট টাইপ (পাবলিক REST — অথ লাগে না)           |
|  - GET api.kichole.com/inventory/api/shows/{showId}                         |
|  - GET api.kichole.com/inventory/api/shows/{showId}/availability            |
|    -> কুকি সেট করে: kichole_inv_aff (লক/রিলিজ কলে সাথে রাখতে হবে!)          |
|    -> ফাঁকা কলাম সংখ্যা = আইল | ৭টি সিট ক্যাটাগরি | সর্বোচ্চ ১০টি সিট        |
|    -> পিওর HTML DOM: button[role="gridcell"][data-seat-id="A01"]            |
+--------------------------------------+--------------------------------------+
                                       |
                        +--------------+--------------+
                        | লগইন করা আছে? (kc_hint=1)   |
                        +--------------+--------------+
                       না              |              হ্যাঁ
                       |               |               |
                       v               |               v
+------------------------------------+ | +------------------------------------+
| ধাপ ৪ক: লগইন ছাড়া -> লগইন ওয়াল    | | | ধাপ ৪খ: লগইন অবস্থায় সিট লক       |
| ১. সিট ক্লিক = শুধু ক্লায়েন্ট-সাইড | | | ১. GET /api/auth/token (5m JWT)    |
| ২. Continue -> sessionStorage সেভ: | | | ২. সিট ক্লিক -> সাথে সাথে API:     |
|    "tenant-seat-intent"            | | |    POST /shows/{id}/lock-seats     |
| ৩. রিডাইরেক্ট -> /login?returnTo=..| | |    -> ৪ মিনিটের হোল্ড (240s)       |
| ৪. Email + Pass + CF Turnstile     | | | ৩. ডিসিলেক্ট -> POST /release-seats|
| ৫. POST /api/auth/password/sign-in | | | ৪. কনফ্লিক্ট -> HTTP 409/410/422  |
|    -> __Host-kc_session (30d) সেট  | | +------------------+-----------------+
| ৬. ফিরে আসে /seats?resume=1 -------+-+--------------------+
+------------------------------------+ |
                                       |  "Continue" ক্লিক করুন
                                       v
+-----------------------------------------------------------------------------+
| ধাপ ৫: হোল্ড বর্ধিতকরণ ও চেকআউট (Bearer JWT + Next.js Server Action)       |
|  ১. POST api.kichole.com/inventory/api/shows/{showId}/extend-lock           |
|     -> সিট হোল্ড ৪ মিনিট থেকে ১০ মিনিটে বর্ধিত হয়                           |
|  ২. sessionStorage["tenant-direct-checkout"] সেভ -> /checkout?lang=en       |
|  ৩. POST starcineplex.com/checkout?lang=en (Server Action: অর্ডার প্রিভিউ)   |
|     -> subtotalPaisa === totalPaisa (অতিরিক্ত কনভিনিয়েন্স ফি ৳০!)            |
|  ৪. GET  api.kichole.com/ticketing/api/payments/methods?orgId=...&inPageQr  |
|  ৫. GET  api.kichole.com/cms/api/checkout-terms/{orgId} (termsVersion: 2)   |
|  ৬. BD মোবাইল (01[3-9]xxxxxxxx) + Terms চেক + "Pay ৳..." বাটনে ক্লিক        |
|  ৭. POST starcineplex.com/checkout?lang=en (Server Action: পেমেন্ট শুরু)     |
+--------------------------------------+--------------------------------------+
                                       |
                     +-----------------+-----------------+
                     | সিলেক্ট করা পেমেন্ট প্রোভাইডার (psp)|
                     +-----------------+-----------------+
        psp = "sslcommerz"             |        psp = "sslcommerz-banglaqr"
        ("Cards & more")               |        ("Bangla QR")
                     |                 |                 |
                     v                 |                 v
+------------------------------------+ | +------------------------------------+
| ধাপ ৬ক: SSLCommerz হোস্টেড গেটওয়ে  | | | ধাপ ৬খ: Bangla QR (বিকাশ / নগদ)    |
| - রিডাইরেক্ট হয়:                   | | | - ইন-অ্যাপে থাকে:                  |
|   pay.sslcommerz.com/{40-hex}      | | |   /payment/return?channel=banglaqr |
| - ৩ মিনিটের গেটওয়ে টাইমার          | | | - প্রতি ৩০০০ms পরপর পোল:           |
| - চ্যানেল: VISA, MC, AMEX,         | | |   GET /payments/banglaqr/{txnId}   |
|   Diners, DBBL Nexus, Bangla QR    | | |   -> দেয় EMVCo qrPayload           |
| - Cancel -> সিট রিলিজ হয়ে যায়     | | | - "Pay another way":               |
|   (/shows/{id}/seats?released=1)   | | |   POST /banglaqr/{txnId}/switch    |
|                                    | | |   ?keepHold=true (১০মিনিট হোল্ড থাকে!)|
+------------------+-----------------+ | +------------------+-----------------+
                   |                   |                    |
                   +-------------------+--------------------+
                                       |  পেমেন্ট সম্পন্ন (Settled)
                                       v
+-----------------------------------------------------------------------------+
| ধাপ ৭: টিকিট কনফার্মেশন ও My Tickets                                        |
|  - GET api.kichole.com/ticketing/api/payments/intent/{txnId} -> "Settled"   |
|  - GET api.kichole.com/ticketing/api/bookings?userId={id}&page=1&pageSize=  |
|  - চেকআউটে দেওয়া মোবাইল নম্বরে SMS ই-টিকিট বুকিং কোড পাঠানো হয়              |
+-----------------------------------------------------------------------------+
```

---

## ২. সিট হোল্ড / লক TTL লাইফসাইকেল (ASCII)

```text
  [Available Seat]
         |
         |  সিট ক্লিক (লগইন অবস্থায়) -> POST /lock-seats
         v
  [৪ মিনিটের সিলেকশন হোল্ড] <--- আরেকটি সিট ক্লিক করলে টাইমার +৪ মিনিট রিসেট হয়
         |
         +--- সিট ডিসিলেক্ট ------> POST /release-seats -----> [Available]
         |
         |  "Continue" ক্লিক -----> POST /extend-lock
         v
  [১০ মিনিটের চেকআউট হোল্ড]
         |
         +--- "CANCEL AND RELEASE MY SEATS" ক্লিক -> POST /release-seats -> [Available]
         |
         +--- psp = "sslcommerz" ------------> [৩ মিনিটের SSLCommerz গেটওয়ে]
         |                                        |-- Paid ------> [Booked / Settled]
         |                                        +-- Cancelled -> [Available (রিলিজ)]
         |
         +--- psp = "sslcommerz-banglaqr" ---> [ইন-অ্যাপ Bangla QR (৩ সেকেন্ড পোল)]
                                                  |-- Paid ------> [Booked / Settled]
                                                  +-- Switch (?keepHold=true) -> [১০ মিনিটের হোল্ড বজায় থাকে]
```

---

## ৩. হাইব্রিড অটোমেটিক বুকিং অ্যাপ ফ্লো (API-ফার্স্ট + Playwright ফলব্যাক)

```text
  +----------------------------+      +----------------------------+
  | একবার হিউম্যান লগইন         |      | ফাস্ট HTTP রিলিজ পোলার     |
  | (Playwright + Turnstile)   |      | GET /inventory/api/shows   |
  | __Host-kc_session সেভ রাখে |      | (প্রতি ৫-৩০ সেকেন্ড, অথ ছাড়া)|
  +-------------+--------------+      +-------------+--------------+
                | 30d কুকি                          | নতুন ম্যাচিং showId
                v                                   v
  +----------------------------+      +----------------------------+
  | টোকেন ও লক ম্যানেজার        |<-----+ স্মার্ট সিট সিলেক্টর       |
  | ১. GET /api/auth/token     |      | GET /shows/{id}/availability|
  | ২. POST /lock-seats (ব্যাচ)|      | পাশাপাশি + পছন্দের রো +    |
  | ৩. POST /extend-lock (10m) |      | সেন্টার + টিয়ার ফলব্যাক     |
  +-------------+--------------+      +----------------------------+
                |
                | sessionStorage["tenant-direct-checkout"] ইনজেক্ট করুন
                v
  +------------------------------------------------------------------+
  | Playwright চেকআউট টেলিপোর্ট (ডেস্কটপ 1280x800, সেভ করা কুকি সহ)    |
  | ১. /checkout?lang=en ওপেন (বদলানো next-action হ্যাশের ঝামেলা নেই)|
  | ২. totalPaisa যাচাই -> PSP সিলেক্ট -> ফোন ও Terms -> Pay ক্লিক    |
  | ৩. SSLCommerz URL অথবা Bangla QR txnId ক্যাপচার                   |
  +-------------------------------+----------------------------------+
                                  |
             +--------------------+--------------------+
             |                                         |
             v                                         v
  +-------------------------+               +-------------------------+
  | SSLCommerz লিংক পাঠান   |               | qrPayload -> PNG বানিয়ে  |
  | (কার্ড / ৩ মিনিট সময়)    |               | Telegram/Web UI-তে পাঠান |
  +-------------------------+               | (বিকাশ / নগদ দিয়ে স্ক্যান)|
                                            +-------------------------+
```

---

## ৪. সম্পূর্ণ এন্ড-টু-এন্ড ফ্লোচার্ট (Mermaid)

```mermaid
flowchart TD
    A["১. ক্যাটালগ ও ব্রাঞ্চ\nGET /catalog/api/venues, /halls, /movies"] --> B["২. শোটাইম পোল\nGET /inventory/api/shows"]
    B --> C["৩. রিয়েল-টাইম সিট ম্যাপ\nGET /shows/{id}/availability\nkichole_inv_aff সেট হয়"]
    C --> D{"লগইন আছে?\nkc_hint=1"}
    D -- না --> E["৪ক. tenant-seat-intent সেভ\n/login + Cloudflare Turnstile\nPOST /api/auth/password/sign-in"]
    E --> F["ফিরে আসা /seats?resume=1"]
    D -- হ্যাঁ --> G["৪খ. GET /api/auth/token (5m JWT)\nPOST /lock-seats (4m TTL)"]
    F --> G
    G --> H["৫. Continue ক্লিক\nPOST /extend-lock (10m TTL)\ntenant-direct-checkout সেভ"]
    H --> I["৬. /checkout?lang=en\nNext.js Server Action প্রিভিউ\nফোন + Terms v2 + Pay ক্লিক"]
    I --> J{"সিলেক্ট করা PSP"}
    J -- "sslcommerz" --> K["৭ক. হোস্টেড গেটওয়ে (৩মি)\npay.sslcommerz.com/{session}\nVisa / MC / AMEX / Nexus"]
    J -- "sslcommerz-banglaqr" --> L["৭খ. ইন-অ্যাপ Bangla QR\nGET /banglaqr/{txnId} (৩সে পোল)\nবিকাশ / নগদ / ব্যাংক অ্যাপ"]
    L -- "Pay another way\n/switch?keepHold=true" --> I
    K -- "Paid" --> M["৮. কনফার্মড বুকিং\nGET /ticketing/api/bookings"]
    L -- "Settled" --> M
    K -- "Cancel" --> N["সিট রিলিজ\n/shows/{id}/seats?released=1"]
    I -- "Cancel Checkout" --> O["POST /release-seats"]
```
