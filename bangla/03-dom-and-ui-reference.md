# ০৩ — DOM ও UI ম্যানিপুলেশন রেফারেন্স

এই গাইডে স্টার সিনেপ্লেক্সের ফ্রন্টএন্ড রানটাইম, ব্রাউজার স্টোরেজ স্টেট, প্রতিটি স্ক্রিনের যাচাইকৃত Playwright/CSS সিলেক্টর, সিট-ম্যাপ DOM জ্যামিতি এবং ডেস্কটপ (`1280×800`) বনাম মোবাইল (`375×812`)-এর পার্থক্যগুলো তুলে ধরা হয়েছে।

---

## ১. ফ্রন্টএন্ড আর্কিটেকচার ও ব্রাউজার স্টোরেজ

| স্তর | বিবরণ |
|---|---|
| **ফ্রেমওয়ার্ক** | Next.js App Router (React Server Components + Turbopack চাঙ্ক `/_next/static/chunks/turbopack-*.js`) |
| **হাইড্রেশন ফরম্যাট** | RSC ফ্লাইট পেলোড (`self.__next_f.push(...)`); পুরনো `__NEXT_DATA__` স্ক্রিপ্ট ট্যাগ **নেই** |
| **স্টাইল ও আইকন** | Tailwind CSS ইউটিলিটি ক্লাস + Lucide ইনলাইন SVG; `data-theme="star-cineplex"`, `data-branding-mode="locked-cinema"` |
| **সিলেক্টর স্থায়িত্ব** | অত্যন্ত নির্ভরযোগ্য — বুকিংয়ের প্রায় সব গুরুত্বপূর্ণ কন্ট্রোলে `data-testid`, `data-seat-*`, `role`, এবং `aria-*` অ্যাট্রিবিউট রয়েছে |

### ব্রাউজার কুকি ও স্টোরেজ কীসমূহ
| স্টোর | কী (Key) | স্কোপ / ফরম্যাট | কাজ |
|---|---|---|---|
| **Cookie** | `__Host-kc_session` | `starcineplex.com` (`HttpOnly`, `Secure`, ৩০ দিন) | Keycloak-ভিত্তিক মূল সেশন কুকি (HS256 JWT) |
| **Cookie** | `kc_hint` | `starcineplex.com` (`"1"`, JS পড়া যায়) | Next.js ক্লায়েন্টকে জানায় সেশন আছে, যাতে সে `/api/auth/token` কল করে |
| **Cookie** | `kichole_inv_aff` | `api.kichole.com` (`HttpOnly`, `Secure`, `SameSite=None`) | ইনভেন্টরি সার্ভিসের সেশন অ্যাফিনিটি কুকি |
| **`localStorage`** | `sc_branch` | ব্রাঞ্চ UUID স্ট্রিং | ইউজারের বাছাই করা ব্রাঞ্চ মনে রাখে |
| **`sessionStorage`** | `tenant-seat-intent` | `{"showId":"<uuid>","seatIds":["A01"]}` | লগইন ছাড়া Continue ক্লিক করলে সেভ হয় -> লগইন শেষে `/shows/{id}/seats?resume=1`-এ রিস্টোর হয় |
| **`sessionStorage`** | `tenant-direct-checkout` | `{"showId":"<uuid>","seatIds":["A01"],"seatLabels":["A01"],"lockTicketId":"<uuid>","holdExpiresAt":"<iso-utc>"}` | `/checkout?lang=en` পেজ মাউন্ট হওয়ার সময় **এই কী থেকেই** অর্ডার ডেটা পড়ে! |
| **`sessionStorage`** | `kichole-tenant-payment-{txnId}` | `{"lockTicketId":"<uuid>","movieTitle":"...","showFormat":"2D"}` | `checkoutUrl`-এ রিডাইরেক্টের ঠিক আগে সেভ হয় |

> [!TIP]
> **API-to-Playwright টেলিপোর্ট ট্রিক:** আপনার অটোমেশন যদি HTTP API দিয়ে সরাসরি সিট লক ও এক্সটেন্ড (`lock-seats` + `extend-lock`) করে নেয়, তাহলে DOM-এ সিট ক্লিক করারই দরকার নেই! লগইন করা Playwright কনটেক্সটে শুধু `sessionStorage.setItem("tenant-direct-checkout", JSON.stringify({ showId, seatIds, seatLabels, lockTicketId, holdExpiresAt }))` সেট করে সরাসরি `https://starcineplex.com/checkout?lang=en`-এ নেভিগেট করুন!

### DOM রুট ও ব্রাউজার স্টোরেজ ট্রানজিশন ডায়াগ্রাম

```text
  [/] অথবা [/showtimes]  (localStorage["sc_branch"])
     |  a[data-testid="tenant-showtime-chip"] ক্লিক
     v
  [/shows/{showId}/seats]  (পিওর HTML গ্রিড: button[role="gridcell"][data-seat-id])
     |
     +-- লগইন ছাড়া -> Continue ক্লিক -> sessionStorage["tenant-seat-intent"] সেভ
     |     |
     |     v
     |   [/login?returnTo=...]  (form[data-testid="password-sign-in"] + Turnstile)
     |     |  __Host-kc_session + kc_hint=1 সেট -> /seats?resume=1-এ ফেরে
     |     +---------------------------------------------+
     |                                                   |
     +-- লগইন অবস্থায় -> সিট ক্লিক করলেই সাথে সাথে লক <--+
           |  Continue ক্লিক -> POST /extend-lock -> sessionStorage["tenant-direct-checkout"] সেভ
           v
  [/checkout?lang=en]  (input#tenant-checkout-phone + input#tenant-terms-accept + Pay বাটন)
     |  sessionStorage["kichole-tenant-payment-{txnId}"] সেভ
     +--> psp="sslcommerz"          -> https://pay.sslcommerz.com/{40-hex-session}
     +--> psp="sslcommerz-banglaqr" -> /payment/return?txnId=...&channel=banglaqr
```

```mermaid
flowchart LR
    S1["/showtimes\nlocalStorage: sc_branch"] -->|শোটাইম চিপ ক্লিক| S2["/shows/{id}/seats\nbutton[role=gridcell]"]
    S2 -->|Anon Continue\ntenant-seat-intent| S3["/login\nTurnstile + Password"]
    S3 -->|?resume=1\n__Host-kc_session| S2
    S2 -->|Auth Continue\ntenant-direct-checkout| S4["/checkout?lang=en\nPhone + Terms + Pay"]
    S4 -->|sslcommerz| S5["pay.sslcommerz.com\nকার্ড (৩ মি)"]
    S4 -->|sslcommerz-banglaqr| S6["/payment/return\nBangla QR (বিকাশ/নগদ)"]
```

---

## ২. স্ক্রিন-অনুযায়ী যাচাইকৃত সিলেক্টরসমূহ

### ২.১ গ্লোবাল হেডার ও নেভিগেশন
| এলিমেন্ট | ডেস্কটপ (`1280×800`) সিলেক্টর | মোবাইল (`375×812`) সিলেক্টর |
|---|---|---|
| প্রাইমারি ন্যাভ | `nav[aria-label="Primary"]` | *লুকানো* — নিচে ফিক্সড `nav[aria-label="Main navigation"]` ট্যাব বার দেখায় |
| Buy Tickets বাটন | `header a[href="/showtimes"]` (`BUY TICKETS`) | *হেডারে লুকানো*; `nav[aria-label="Main navigation"] a[href="/showtimes"]` ব্যবহার করুন |
| My Tickets লিংক | `a[data-testid="header-my-tickets"]` (`href="/tickets"`) | `a[data-testid="bottom-nav-my-tickets"]` (`href="/tickets"`) |
| মোবাইল মেনু টগল | *লুকানো* | `button[aria-label="Open menu"][aria-controls="site-mobile-menu"]` |

### ২.২ হোমপেজ (`/`) ও মুভি কার্ড
| এলিমেন্ট | সিলেক্টর | নোট |
|---|---|---|
| "Tonight at" ব্রাঞ্চ ড্রপডাউন | `select#tonight-branch` | লোড হওয়া শোগুলো ক্লায়েন্ট-সাইডে ফিল্টার করে; কোনো নেটওয়ার্ক কল হয় না |
| Now Showing মুভি কার্ড লিংক | `main article.group a[href^="/movies/"]` | `/movies/{slug}` ওপেন করে |

### ২.৩ শোটাইম শিডিউল (`/showtimes`) ও মুভি ডিটেইল (`/movies/{slug}`)
| এলিমেন্ট | সিলেক্টর | নোট |
|---|---|---|
| তারিখ ফিল্টার বাটন | `main button.pick` (যেমন `button.pick:has-text("Tue 08 Dec")`) | অ্যাক্টিভ স্টেট: `[aria-pressed="true"]` এবং `.pick--on` |
| ব্রাঞ্চ ফিল্টার বাটন | `main button.pick` (যেমন `button.pick:has-text("Bashundhara City")`) | **মোবাইল সতর্কতা:** `375px`-এ `"All branches"` বাটনটি লুকানো (`hidden sm:inline-flex`) থাকে! |
| বুকযোগ্য শোটাইম চিপ | `a[data-testid="tenant-showtime-chip"][href^="/shows/"]` | `href="/shows/{showId}/seats"`, `aria-label="11:00 AM 2D"` |
| ফরম্যাট ব্যাজ | `span[data-testid="show-format-badge"][data-format="2D"]` | `"2D"` বা `"3D"` |
| বন্ধ শোটাইম চিপ | `span[data-testid="tenant-showtime-chip-closed"][aria-disabled="true"]` | `title="Booking closed"` |

### ২.৪ সিট ম্যাপ (`/shows/{showId}/seats`)
সিট ম্যাপটি সম্পূর্ণ **পিওর HTML `<button role="gridcell">` এলিমেন্ট** দিয়ে তৈরি (কোনো `<canvas>` বা `<svg>` গ্রিড নয়), তাই DOM ইনস্পেকশন ও Playwright ক্লিক ১০০% নির্ভুলভাবে কাজ করে।

| এলিমেন্ট | সিলেক্টর | অ্যাট্রিবিউট / আচরণ |
|---|---|---|
| পেজ টাইটেল | `h1[data-testid="tenant-seats-title"]` | মুভির নাম ও শোটাইম |
| সিট ম্যাপ সেকশন | `section#seat-map` | `aria-label`-এ সিলেক্ট করা সিট ও সর্বোচ্চ সীমা (১০) দেখায় |
| রো জাম্প ও জুম | `select[aria-label="Jump to row"]`, `button[aria-label="Zoom in"]`, `button[aria-label="Zoom out"]`, `button[aria-label="Fit the whole hall on screen"]` | মোবাইলে Fit ও Zoom out শুরুতে `disabled` থাকে |
| ক্যাটাগরি ব্যান্ড হেডার | `div[data-testid="seat-category-band"]` | যেমন `"Premium ৳400"`, `"Semi Recliner ৳500"`, `"VIP ৳650"` |
| সিট গ্রিড কন্টেইনার | `div[data-testid="seat-grid"][role="grid"]` | ভেতরে প্রতিটি রো হলো `div[role="row"]` |
| **একক সিট বাটন** | `button[role="gridcell"][data-seat-id="A01"]` | `div[role="row"]`-এর ভেতর `position: absolute; left: <px>`-এ বসানো |
| — খালি (Available) সিট | `button[role="gridcell"][data-seat-state="available"][data-status="available"][aria-selected="false"]` | ক্লিকযোগ্য; `aria-disabled` নেই |
| — সিলেক্টেড (Selected) সিট | `button[role="gridcell"][data-seat-state="selected"][aria-selected="true"]` | ভেতরে স্টার SVG দেখায় |
| — বিক্রি হওয়া (Sold) সিট | `button[role="gridcell"][data-seat-state="sold"][data-status="booked"][aria-disabled="true"]` | **নোট:** HTML `disabled` অ্যাট্রিবিউট থাকে না — `aria-disabled="true"` এবং `data-seat-state` চেক করুন! |
| — ক্যাটাগরি ফিল্টার | `button[role="gridcell"][data-category="premium"]` | এছাড়া `"regular"`, `"lounger"`, `"semi-recliner"`, `"vip"`, `"recliner"`, `"royal"` |
| এরর / কনফ্লিক্ট অ্যালার্ট | `p[data-testid="tenant-seats-notice"][role="alert"]` | `409` কনফ্লিক্ট, ১০ সিটের সীমা বা শো বন্ধের নোটিশ দেখায় |
| স্টিকি বুকিং বার | `div[role="region"][aria-label="Booking summary"]` | নিচে ফিক্সড বার |
| হোল্ড কাউন্টডাউন টাইমার | `p[data-testid="tenant-seat-hold-countdown"][role="timer"]` | যেমন `"3:50 left"` |
| Continue বাটন | `div[role="region"][aria-label="Booking summary"] button[aria-label^="Proceed to checkout"]` | লগইন থাকলে `POST /extend-lock` চালায়, নাহলে `/login`-এ পাঠায় |

### ২.৫ লগইন ওয়াল (`/login`)
| এলিমেন্ট | সিলেক্টর | নোট |
|---|---|---|
| সাইন-ইন ফর্ম | `form[data-testid="password-sign-in"]` | ইমেইল + পাসওয়ার্ড + Turnstile |
| ইমেইল ইনপুট | `input[name="email"][type="email"]` | `autocomplete="email"` |
| পাসওয়ার্ড ইনপুট | `input[name="password"][type="password"]` | `autocomplete="current-password"` |
| Cloudflare Turnstile টোকেন | `input[name="cf-turnstile-response"]` | Turnstile যাচাই শেষে হিডেন ইনপুটে টোকেন বসে |
| সাবমিট বাটন | `form[data-testid="password-sign-in"] button[type="submit"]` | `"SIGN IN"` |

### ২.৬ চেকআউট পেজ (`/checkout?lang=en`)
| এলিমেন্ট | সিলেক্টর | নোট |
|---|---|---|
| চেকআউট হোল্ড টাইমার | `div[data-testid="tenant-checkout-timer"] span[data-testid="tenant-checkout-timer-value"]` | যেমন `"9:52 left"` |
| অর্ডার সামারি | `span[data-testid="tenant-checkout-show"]`, `span[data-testid="tenant-checkout-date"]`, `span[data-testid="tenant-checkout-hall"]`, `span[data-testid="tenant-checkout-seats"]`, `span[data-testid="tenant-checkout-venue"]` | — |
| মোট মূল্য | `dd[data-testid="tenant-checkout-total"]` | যেমন `৳400.00` (৳০ অতিরিক্ত ফি) |
| পেমেন্ট মেথড: Cards & more | `button[role="radio"]:has-text("Cards & more")` | ডিফল্টভাবে সিলেক্টেড (`psp: "sslcommerz"`) |
| পেমেন্ট মেথড: Bangla QR | `button[role="radio"]:has-text("Bangla QR")` | বিকাশ / নগদ / ব্যাংক অ্যাপ (`psp: "sslcommerz-banglaqr"`) |
| Terms চেকবক্স (আবশ্যক) | `input#tenant-terms-accept[data-testid="tenant-checkout-terms-checkbox"]` | চেক না করলে Pay বাটন নিষ্ক্রিয় থাকে |
| ই-টিকিট SMS ফোন নম্বর | `input#tenant-checkout-phone[type="tel"]` | `/^01[3-9]\d{8}$/`; প্রোফাইলে সেভ না থাকলে প্রতিবার দিতে হয় |
| Pay বাটন | `button[aria-label^="Pay "]` | যেমন `button[aria-label="Pay ৳400.00"]` |
| Cancel & Release বাটন | `button[data-testid="tenant-checkout-cancel"]` | `POST /release-seats` কল করে হোল্ড ছেড়ে দেয় |

---

## ৩. ডেস্কটপ (`1280×800`) বনাম মোবাইল (`375×812`) সতর্কতা

Playwright/Puppeteer চালালে **সবসময় ডেস্কটপ ভিউপোর্ট (`{ width: 1280, height: 800 }`) ব্যবহার করুন**, কারণ মোবাইলে নিচের পরিবর্তনগুলো ঘটে:
১. `/showtimes`-এ `"All branches"` বাটন লুকিয়ে যায় এবং অটোমেটিক একটি সিঙ্গেল ব্রাঞ্চ (`Bali Arcade, Chattogram BLI`) সিলেক্ট হয়ে থাকে।
২. হেডারের নেভিগেশন লিংক ও `BUY TICKETS` বাটন লুকিয়ে নিচে বটম ট্যাব বার চলে আসে।
৩. সিট বাটনগুলো `44×44px` থেকে ছোট হয়ে `13×13px` হয়ে যায় (যদিও `data-seat-id` সিলেক্টর একই থাকে)।
৪. `/shows/{id}/seats` পেজে বটম ট্যাব বার লুকিয়ে যায় যাতে নিচের স্টিকি `Booking summary` বারের সাথে সংঘর্ষ না হয়।
