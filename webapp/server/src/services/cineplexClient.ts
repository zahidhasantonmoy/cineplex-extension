import { randomUUID } from 'node:crypto';
import {
  API_BASE,
  SITE_BASE,
  STAR_CINEPLEX_ORG_ID,
  type AuthSessionState,
  type AvailabilityResponse,
  type Hall,
  type HallSeatMap,
  type Movie,
  type PaymentMethod,
  type Showtime,
  type Venue,
} from '../core/types.js';
import { isValidUuid } from '../core/validators.js';

const FALLBACK_PAYMENT_ACTION_HASH = '40b4ce00c5abe1cc8267719b6037dc504023f51e88';

let serverClockOffsetMs = 0;

export function getServerNowMs(): number {
  return Date.now() + serverClockOffsetMs;
}

export class CineplexApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'CineplexApiError';
  }
}

export function normalizeKcCookieValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const match = /__Host-kc_session=([^;\s]+)/i.exec(trimmed);
  if (match) return match[1];
  return trimmed.replace(/^Bearer\s+/i, '');
}

export function normalizeBearerToken(raw: string): string {
  return raw.trim().replace(/^Bearer\s+/i, '');
}

function decodeJwtExp(token: string): number | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      exp?: number;
    };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function unwrapArray<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of ['items', 'data', 'venues', 'movies', 'shows']) {
      if (Array.isArray(obj[key])) {
        return obj[key] as T[];
      }
    }
  }
  return [];
}

function extractSetCookie(res: Response, name: string): string | undefined {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  const cookies = anyHeaders.getSetCookie ? anyHeaders.getSetCookie() : [];
  for (const c of cookies) {
    const m = new RegExp(`${name}=([^;]+)`, 'i').exec(c);
    if (m) return `${name}=${m[1]}`;
  }
  const single = res.headers.get('set-cookie');
  if (single) {
    const m = new RegExp(`${name}=([^;]+)`, 'i').exec(single);
    if (m) return `${name}=${m[1]}`;
  }
  return undefined;
}

let kiCholeOffsetMs = 0;
let kiCholeClockSynced = false;

export function getKiCholeClock(): {
  serverNowMs: number;
  kiCholeNowMs: number;
  offsetMs: number;
  synced: boolean;
} {
  const now = Date.now();
  return {
    serverNowMs: now,
    kiCholeNowMs: now + kiCholeOffsetMs,
    offsetMs: kiCholeOffsetMs,
    synced: kiCholeClockSynced,
  };
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit & { timeoutMs?: number; retries?: number }
): Promise<{ data: T; affinityCookie?: string }> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const maxAttempts = init?.retries ?? (method === 'GET' ? 3 : 1);
  const timeoutMs = init?.timeoutMs ?? 12_000;
  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const reqStart = Date.now();
      const res = await fetch(url, {
        ...init,
        headers: {
          Accept: 'application/json',
          Origin: SITE_BASE,
          Referer: `${SITE_BASE}/`,
          ...(init?.headers ?? {}),
        },
        signal: controller.signal,
      });
      const reqEnd = Date.now();
      const dateHdr = res.headers.get('date');
      if (dateHdr) {
        const srvMs = Date.parse(dateHdr);
        if (!Number.isNaN(srvMs)) {
          const offset = Math.round(srvMs - (reqStart + reqEnd) / 2);
          serverClockOffsetMs = offset;
          kiCholeOffsetMs = offset;
          kiCholeClockSynced = true;
        }
      }
      const affinityCookie = extractSetCookie(res, 'kichole_inv_aff');
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        let errCode: string | undefined;
        try {
          const parsed = JSON.parse(text) as { code?: unknown };
          if (typeof parsed?.code === 'string') errCode = parsed.code;
        } catch {
          // ignore non-JSON error body
        }
        const apiErr = new CineplexApiError(
          `API ${res.status} (${new URL(url).pathname}): ${text.slice(0, 160)}`,
          res.status,
          errCode
        );
        const retryable = res.status === 429 || res.status >= 500;
        if (retryable && attempt < maxAttempts) {
          lastErr = apiErr;
          await new Promise((r) => setTimeout(r, 300 * attempt + Math.floor(Math.random() * 200)));
          continue;
        }
        throw apiErr;
      }
      const data = (await res.json()) as T;
      return { data, affinityCookie };
    } catch (err) {
      lastErr = err;
      if (err instanceof CineplexApiError && err.status < 500 && err.status !== 429) {
        throw err;
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 300 * attempt + Math.floor(Math.random() * 200)));
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr ?? new Error(`Failed to fetch ${url}`);
}

// Resilient in-memory cache for static catalog & transient upstream 5xx blips
let cachedVenues: { data: Venue[]; at: number } | null = null;
let cachedHalls: { data: Hall[]; at: number } | null = null;
let cachedMovies: { data: Movie[]; at: number } | null = null;
let cachedShows: { data: Showtime[]; at: number } | null = null;
const cachedAvailability = new Map<
  string,
  { availability: AvailabilityResponse; affinityCookie?: string; at: number }
>();

export async function fetchVenues(): Promise<Venue[]> {
  if (cachedVenues && Date.now() - cachedVenues.at < 5 * 60_000) {
    return cachedVenues.data;
  }
  try {
    const { data } = await fetchJson<unknown>(`${API_BASE}/catalog/api/venues`);
    const list = unwrapArray<Venue>(data)
      .filter((v) => v && v.isActive !== false)
      .sort((a, b) => (a.name?.en ?? '').localeCompare(b.name?.en ?? ''));
    if (list.length > 0) cachedVenues = { data: list, at: Date.now() };
    return list;
  } catch (err) {
    if (cachedVenues) return cachedVenues.data;
    throw err;
  }
}

export async function fetchHalls(): Promise<Hall[]> {
  if (cachedHalls && Date.now() - cachedHalls.at < 5 * 60_000) {
    return cachedHalls.data;
  }
  try {
    const { data } = await fetchJson<unknown>(`${API_BASE}/catalog/api/halls`);
    const list = unwrapArray<Hall>(data).sort((a, b) =>
      (a.name?.en ?? '').localeCompare(b.name?.en ?? '', undefined, { numeric: true })
    );
    if (list.length > 0) cachedHalls = { data: list, at: Date.now() };
    return list;
  } catch (err) {
    if (cachedHalls) return cachedHalls.data;
    throw err;
  }
}

export async function fetchActiveMovies(): Promise<Movie[]> {
  const [activeRes, upcomingRes] = await Promise.all([
    fetchJson<unknown>(
      `${API_BASE}/catalog/api/movies?listing=active&orgId=${STAR_CINEPLEX_ORG_ID}`
    )
      .then((r) => r.data)
      .catch(() => []),
    fetchJson<unknown>(
      `${API_BASE}/catalog/api/movies?listing=upcoming&orgId=${STAR_CINEPLEX_ORG_ID}`
    )
      .then((r) => r.data)
      .catch(() => []),
  ]);

  const byId = new Map<string, Movie>();
  for (const m of [...unwrapArray<Movie>(upcomingRes), ...unwrapArray<Movie>(activeRes)]) {
    if (m?.id) byId.set(m.id, m);
  }
  const result = Array.from(byId.values()).sort((a, b) => {
    const aUp = Boolean(a.isUpcoming && !a.isNowShowing);
    const bUp = Boolean(b.isUpcoming && !b.isNowShowing);
    if (aUp !== bUp) return aUp ? 1 : -1;
    return (a.title?.en ?? '').localeCompare(b.title?.en ?? '');
  });
  if (result.length > 0) {
    cachedMovies = { data: result, at: Date.now() };
    return result;
  }
  return cachedMovies?.data ?? [];
}

export async function fetchShows(params?: { movieId?: string; venueId?: string }): Promise<Showtime[]> {
  const search = new URLSearchParams();
  if (params?.movieId && isValidUuid(params.movieId)) {
    search.set('movieId', params.movieId);
  }
  if (params?.venueId && isValidUuid(params.venueId)) {
    search.set('venueId', params.venueId);
  }
  const qs = search.toString();
  try {
    const { data } = await fetchJson<unknown>(`${API_BASE}/inventory/api/shows${qs ? `?${qs}` : ''}`);
    const list = unwrapArray<Showtime>(data);
    if (!qs && list.length > 0) {
      cachedShows = { data: list, at: Date.now() };
    }
    return list;
  } catch (err) {
    if (!qs && cachedShows) return cachedShows.data;
    throw err;
  }
}

export async function fetchShowAvailability(
  showId: string
): Promise<{ availability: AvailabilityResponse; affinityCookie?: string }> {
  if (!isValidUuid(showId)) {
    throw new CineplexApiError('Invalid showId UUID', 400);
  }
  try {
    const { data, affinityCookie } = await fetchJson<AvailabilityResponse>(
      `${API_BASE}/inventory/api/shows/${showId}/availability`
    );
    cachedAvailability.set(showId, { availability: data, affinityCookie, at: Date.now() });
    return { availability: data, affinityCookie };
  } catch (err) {
    const cached = cachedAvailability.get(showId);
    if (cached && Date.now() - cached.at < 2 * 60_000) {
      return { availability: cached.availability, affinityCookie: cached.affinityCookie };
    }
    throw err;
  }
}

export async function fetchSeatMap(seatMapId: string): Promise<HallSeatMap> {
  if (!isValidUuid(seatMapId)) {
    throw new CineplexApiError('Invalid seatMapId UUID', 400);
  }
  const { data } = await fetchJson<{
    id?: string;
    hallId?: string;
    name?: string;
    sections?: Array<{ name?: string; category?: string; price?: number }>;
    orientation?: { reverseRowOrder?: boolean; reverseColumnOrder?: boolean };
  }>(`${API_BASE}/inventory/api/seat-maps/${seatMapId}`);
  return {
    id: data.id ?? seatMapId,
    hallId: data.hallId,
    name: data.name,
    sections: (data.sections ?? []).map((s) => ({
      name: s.name ?? s.category ?? 'Standard',
      category: s.category ?? (s.name ?? 'standard').toLowerCase(),
      price: s.price,
    })),
    orientation: data.orientation,
  };
}

export async function verifyAndExchangeSession(params: {
  kcSessionCookie?: string;
  manualAccessToken?: string;
}): Promise<{ authState: AuthSessionState; accessToken?: string }> {
  const nowIso = new Date().toISOString();
  const cookieVal = normalizeKcCookieValue(params.kcSessionCookie ?? '');

  if (cookieVal) {
    const cookieHeader = `__Host-kc_session=${cookieVal}; kc_hint=1`;
    const fetchToken = () =>
      fetch(`${SITE_BASE}/api/auth/token`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Cookie: cookieHeader,
          Origin: SITE_BASE,
          Referer: `${SITE_BASE}/`,
        },
      });

    try {
      const [tokenInit, meRes] = await Promise.all([
        fetchToken(),
        fetch(`${SITE_BASE}/api/auth/me`, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            Cookie: cookieHeader,
            Origin: SITE_BASE,
            Referer: `${SITE_BASE}/`,
          },
        }).catch(() => null),
      ]);

      let tokenRes = tokenInit;
      if (tokenRes.status === 401) {
        const refreshRes = await fetch(`${SITE_BASE}/api/auth/refresh`, {
          method: 'POST',
          headers: {
            Cookie: cookieHeader,
            Origin: SITE_BASE,
            Referer: `${SITE_BASE}/`,
          },
        }).catch(() => null);
        if (refreshRes?.ok) {
          tokenRes = await fetchToken();
        }
      }

      if (tokenRes.ok) {
        const tokenJson = (await tokenRes.json()) as { accessToken?: string };
        if (tokenJson.accessToken) {
          let user: AuthSessionState['user'];
          if (meRes?.ok) {
            const meJson = (await meRes.json().catch(() => ({}))) as {
              user?: AuthSessionState['user'];
            };
            user = meJson.user;
          }
          const expMs = decodeJwtExp(tokenJson.accessToken);
          return {
            accessToken: tokenJson.accessToken,
            authState: {
              authenticated: true,
              mode: 'cookie',
              user,
              tokenExpiresAt: expMs ? new Date(expMs).toISOString() : undefined,
              lastCheckedAt: nowIso,
            },
          };
        }
      }
      return {
        authState: {
          authenticated: false,
          mode: 'cookie',
          lastCheckedAt: nowIso,
          error: `Session cookie rejected (HTTP ${tokenRes.status}). Paste a fresh __Host-kc_session cookie.`,
        },
      };
    } catch (err) {
      return {
        authState: {
          authenticated: false,
          mode: 'cookie',
          lastCheckedAt: nowIso,
          error: err instanceof Error ? err.message : 'Failed to verify session cookie',
        },
      };
    }
  }

  const bearer = normalizeBearerToken(params.manualAccessToken ?? '');
  if (bearer) {
    const expMs = decodeJwtExp(bearer);
    if (expMs && Date.now() >= expMs - 10_000) {
      return {
        authState: {
          authenticated: false,
          mode: 'bearer',
          tokenExpiresAt: new Date(expMs).toISOString(),
          lastCheckedAt: nowIso,
          error: 'Bearer accessToken has expired. Paste a fresh token or __Host-kc_session cookie.',
        },
      };
    }
    return {
      accessToken: bearer,
      authState: {
        authenticated: true,
        mode: 'bearer',
        tokenExpiresAt: expMs ? new Date(expMs).toISOString() : undefined,
        lastCheckedAt: nowIso,
      },
    };
  }

  return {
    authState: {
      authenticated: false,
      mode: 'none',
      lastCheckedAt: nowIso,
      error: 'No session cookie or access token configured.',
    },
  };
}

export async function lockSeats(params: {
  showId: string;
  seatIds: string[];
  accessToken: string;
  affinityCookie?: string;
  ticketId?: string;
}): Promise<{
  ticketId: string;
  bookingId: string;
  seatsLocked: string[];
}> {
  const ticketId = params.ticketId ?? randomUUID();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.accessToken}`,
  };
  if (params.affinityCookie) {
    headers.Cookie = params.affinityCookie;
  }

  await fetchJson<unknown>(`${API_BASE}/inventory/api/shows/${params.showId}/lock-seats`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ticketId,
      bookingId: ticketId,
      seatIds: params.seatIds,
    }),
  });

  return {
    ticketId,
    bookingId: ticketId,
    seatsLocked: params.seatIds,
  };
}

export async function extendLock(params: {
  showId: string;
  ticketId: string;
  seatIds: string[];
  accessToken: string;
  affinityCookie?: string;
}): Promise<{
  extendedUntil: string;
  seatsExtended: string[];
}> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.accessToken}`,
  };
  if (params.affinityCookie) {
    headers.Cookie = params.affinityCookie;
  }

  const { data } = await fetchJson<{
    extendedUntil: string;
    seatsExtended?: string[];
  }>(`${API_BASE}/inventory/api/shows/${params.showId}/extend-lock`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ticketId: params.ticketId,
      seatIds: params.seatIds,
    }),
  });

  return {
    extendedUntil: data.extendedUntil,
    seatsExtended: data.seatsExtended?.length ? data.seatsExtended : params.seatIds,
  };
}

export async function cancelPaymentIntent(params: {
  txnId: string;
  ticketId: string;
  accessToken: string;
}): Promise<void> {
  await fetch(
    `${API_BASE}/ticketing/api/payments/${encodeURIComponent(params.txnId)}/cancel?lockTicketId=${encodeURIComponent(params.ticketId)}&keepHold=false`,
    {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.accessToken}`,
        Origin: SITE_BASE,
        Referer: `${SITE_BASE}/`,
      },
      body: '{}',
    }
  ).catch(() => null);
}

export async function releaseSeats(params: {
  showId: string;
  ticketId: string;
  seatIds: string[];
  accessToken: string;
}): Promise<{ count: number }> {
  const { data } = await fetchJson<{ count?: number }>(
    `${API_BASE}/inventory/api/shows/${params.showId}/release-seats`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        ticketId: params.ticketId,
        bookingId: params.ticketId,
        seatIds: params.seatIds,
      }),
    }
  );
  return { count: data.count ?? params.seatIds.length };
}

let cachedCheckoutActionHash: { hash: string; at: number } | null = null;

async function discoverCheckoutActionHash(cookieHeader: string): Promise<string> {
  if (cachedCheckoutActionHash && Date.now() - cachedCheckoutActionHash.at < 30 * 60_000) {
    return cachedCheckoutActionHash.hash;
  }
  try {
    const htmlRes = await fetch(`${SITE_BASE}/checkout?lang=en`, {
      headers: { Cookie: cookieHeader, Accept: 'text/html' },
    });
    if (!htmlRes.ok) return FALLBACK_PAYMENT_ACTION_HASH;
    const html = await htmlRes.text();

    const scriptUrls = Array.from(
      new Set(
        Array.from(html.matchAll(/(\/_next\/static\/chunks\/[^"\\]+\.js)/g)).map(
          (m) => `${SITE_BASE}${m[1]}`
        )
      )
    );

    const chunks = await Promise.all(
      scriptUrls.slice(0, 35).map((url) =>
        fetch(url)
          .then((r) => (r.ok ? r.text() : ''))
          .catch(() => '')
      )
    );

    for (const jsText of chunks) {
      if (!jsText.includes('createServerReference')) continue;
      const directMatch =
        /createServerReference\)\("([0-9a-f]{40,42})"[^;]{0,160}"startDirectPayment"/.exec(
          jsText
        );
      if (directMatch) {
        cachedCheckoutActionHash = { hash: directMatch[1], at: Date.now() };
        return directMatch[1];
      }
    }

    for (const jsText of chunks) {
      if (!jsText.includes('createServerReference')) continue;
      const tenantMatch =
        /createServerReference\)\("([0-9a-f]{40,42})"[^;]{0,160}"startTenantPayment"/.exec(
          jsText
        );
      if (tenantMatch) {
        cachedCheckoutActionHash = { hash: tenantMatch[1], at: Date.now() };
        return tenantMatch[1];
      }
    }
  } catch {
    // fallback below
  }
  return cachedCheckoutActionHash?.hash ?? FALLBACK_PAYMENT_ACTION_HASH;
}

export async function warmCheckoutActionHash(kcSessionCookie: string): Promise<void> {
  const cookieVal = normalizeKcCookieValue(kcSessionCookie);
  if (!cookieVal) return;
  await discoverCheckoutActionHash(`__Host-kc_session=${cookieVal}; kc_hint=1`).catch(() => null);
}

export async function initiateCheckoutPayment(params: {
  kcSessionCookie: string;
  showId: string;
  seatIds: string[];
  lockTicketId: string;
  psp: PaymentMethod;
  phone: string;
  shownTotalPaisa: number;
}): Promise<{ ok: boolean; txnId?: string; checkoutUrl?: string; error?: string }> {
  const cookieVal = normalizeKcCookieValue(params.kcSessionCookie);
  if (!cookieVal) {
    return {
      ok: false,
      error:
        'Checkout Server Action requires __Host-kc_session cookie. Seats are locked; paste cookie to auto-checkout.',
    };
  }
  const cookieHeader = `__Host-kc_session=${cookieVal}; kc_hint=1`;

  let termsVersion = 2;
  try {
    const termsRes = await fetchJson<{ version?: number }>(
      `${API_BASE}/cms/api/checkout-terms/${STAR_CINEPLEX_ORG_ID}`
    );
    if (typeof termsRes.data?.version === 'number') {
      termsVersion = termsRes.data.version;
    }
  } catch {
    // default version 2
  }

  const actionHash = await discoverCheckoutActionHash(cookieHeader);
  const res = await fetch(`${SITE_BASE}/checkout?lang=en`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      Accept: 'text/x-component',
      Cookie: cookieHeader,
      Origin: SITE_BASE,
      Referer: `${SITE_BASE}/checkout?lang=en`,
      'next-action': actionHash,
    },
    body: JSON.stringify([
      {
        showId: params.showId,
        seatIds: params.seatIds,
        lockTicketId: params.lockTicketId,
        psp: params.psp,
        termsAccepted: true,
        termsVersion,
        typedPhone: params.phone,
        shownTotalPaisa: params.shownTotalPaisa,
        lang: 'en',
        food: [],
      },
    ]),
  });

  const text = await res.text();
  if (!res.ok) {
    return { ok: false, error: `Checkout HTTP ${res.status}: ${text.slice(0, 140)}` };
  }

  // Parse RSC stream lines for JSON containing txnId / checkoutUrl / error
  for (const line of text.split('\n')) {
    const colonIdx = line.indexOf(':');
    const jsonCandidate = colonIdx >= 0 ? line.slice(colonIdx + 1).trim() : line.trim();
    if (!jsonCandidate.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(jsonCandidate) as {
        ok?: boolean;
        txnId?: string;
        checkoutUrl?: string;
        error?: string;
        code?: string;
      };
      if (parsed.txnId || parsed.checkoutUrl) {
        return {
          ok: true,
          txnId: parsed.txnId,
          checkoutUrl: parsed.checkoutUrl,
        };
      }
      if (parsed.ok === false || parsed.error || parsed.code) {
        return { ok: false, error: parsed.error ?? parsed.code ?? 'Checkout rejected' };
      }
    } catch {
      // ignore non-json RSC lines
    }
  }

  return { ok: false, error: 'Could not parse checkout response from Star Cineplex.' };
}

export async function fetchBanglaQrPayload(params: {
  txnId: string;
  accessToken: string;
  attempts?: number;
}): Promise<{
  qrPayload?: string;
  amountPaisa?: number;
  payByUtc?: string;
  status?: string;
}> {
  const attempts = params.attempts ?? 4;
  for (let i = 0; i < attempts; i++) {
    const { data } = await fetchJson<{
      qrPayload?: string;
      amountPaisa?: number;
      payByUtc?: string;
      status?: string;
      pollAfterMs?: number;
    }>(`${API_BASE}/ticketing/api/payments/banglaqr/${params.txnId}`, {
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
      },
    });
    if (data.qrPayload) {
      return {
        qrPayload: data.qrPayload,
        amountPaisa: data.amountPaisa,
        payByUtc: data.payByUtc,
        status: data.status,
      };
    }
    await new Promise((r) => setTimeout(r, Math.min(3000, data.pollAfterMs ?? 1500)));
  }
  return {};
}

export async function fetchPaymentStatus(params: {
  channel: 'banglaqr' | 'sslcommerz';
  txnId: string;
  accessToken: string;
}): Promise<{ status?: string; amountPaisa?: number; payByUtc?: string }> {
  const endpoint =
    params.channel === 'banglaqr'
      ? `${API_BASE}/ticketing/api/payments/banglaqr/${encodeURIComponent(params.txnId)}`
      : `${API_BASE}/ticketing/api/payments/intent/${encodeURIComponent(params.txnId)}`;
  const { data } = await fetchJson<{
    status?: string;
    paymentStatus?: string;
    amountPaisa?: number;
    payByUtc?: string;
  }>(endpoint, {
    headers: {
      Authorization: `Bearer ${params.accessToken}`,
    },
  });
  return {
    status: data.status ?? data.paymentStatus,
    amountPaisa: data.amountPaisa,
    payByUtc: data.payByUtc,
  };
}

export async function switchBanglaQrToCard(params: {
  txnId: string;
  lockTicketId: string;
  accessToken: string;
  kcSessionCookie: string;
  showId: string;
  seatIds: string[];
  phone: string;
  shownTotalPaisa: number;
}): Promise<{ ok: boolean; txnId?: string; checkoutUrl?: string; error?: string }> {
  const qs = new URLSearchParams({ keepHold: 'true', lockTicketId: params.lockTicketId });
  const switchRes = await fetch(
    `${API_BASE}/ticketing/api/payments/banglaqr/${encodeURIComponent(params.txnId)}/switch?${qs.toString()}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.accessToken}`,
        Accept: 'application/json',
        Origin: SITE_BASE,
        Referer: `${SITE_BASE}/`,
      },
    }
  );
  if (!switchRes.ok) {
    const errText = await switchRes.text().catch(() => '');
    return {
      ok: false,
      error: `Switch QR→Card failed (${switchRes.status}): ${errText.slice(0, 120)}`,
    };
  }

  return initiateCheckoutPayment({
    kcSessionCookie: params.kcSessionCookie,
    showId: params.showId,
    seatIds: params.seatIds,
    lockTicketId: params.lockTicketId,
    psp: 'sslcommerz',
    phone: params.phone,
    shownTotalPaisa: params.shownTotalPaisa,
  });
}
