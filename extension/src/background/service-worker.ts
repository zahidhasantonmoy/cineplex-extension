import { fetchActiveMovies, fetchShowAvailability, fetchShows } from '../lib/api';
import {
  computeDashboardStats,
  createRedactedAuditEntry,
  expireStaleOrders,
  matchMovieListing,
  validateStandingOrderForBooking,
} from '../lib/orderManager';
import { selectOptimalSeats } from '../lib/seatSelector';
import { findBestShowtimeCascade, resolveKeywordMovieIds } from '../lib/showMatcher';
import {
  API_BASE,
  SITE_BASE,
  type ActiveHold,
  type AuditEntry,
  type BookingExecutionResponse,
  type BookingPreferences,
  type ExecutionLease,
  type OrderStatus,
  type PaymentHandoffState,
  type SniperTelemetry,
  type StandingOrder,
} from '../lib/types';
import { formatBdt, isTrustedExtensionSender } from '../lib/validators';

const SNIPER_ALARM_NAME = 'sc_sniper_poll';
const ORDERS_ALARM_NAME = 'sc_standing_orders_poll';
const PREWARM_ALARM_NAME = 'sc_drop_prewarm';
const EARLY_PREWARM_ALARM_NAME = 'sc_drop_prewarm_early';
const LAUNCH_ALARM_NAME = 'sc_drop_launch';

const SNIPER_STATE_KEY = 'sc_sniper_active_prefs';
const LAST_SNIPER_PREFS_KEY = 'sc_sniper_last_prefs';
const SNIPER_TELEMETRY_KEY = 'sc_sniper_telemetry';
const SCHEDULE_STATE_KEY = 'sc_scheduled_drop_v1';
const PAYMENT_HANDOFF_KEY = 'sc_payment_handoff';

// Persistent storage keys (survive Chrome & Service Worker restarts — FR-01, FR-06, FR-09, FR-10)
const ORDERS_STORAGE_KEY = 'sc_standing_orders_v1';
const GLOBAL_PAUSE_KEY = 'sc_global_paused_v1';
const AUDIT_STORAGE_KEY = 'sc_audit_history_v1';
const ACTIVE_HOLD_KEY = 'sc_active_hold_v1';
const EXECUTION_LEASE_KEY = 'sc_execution_lease_v1';
const LOCAL_CREDS_KEY = 'sc_autobooker_local_creds_v1';
const SESSION_CREDS_KEY = 'sc_autobooker_session_creds';

const LEASE_TTL_MS = 25_000;
const WORKER_ID = `sw-${Math.random().toString(36).slice(2, 8)}`;

const loginWatchTabs = new Set<number>();
let burstTimerId: ReturnType<typeof setTimeout> | null = null;
let precisionLaunchTimerId: ReturnType<typeof setTimeout> | null = null;
let keepAliveHeartbeatId: ReturnType<typeof setInterval> | null = null;
let holdAutoExtendTimerId: ReturnType<typeof setInterval> | null = null;
const extendedHoldTicketIds = new Set<string>();
const temporarilySkippedShows = new Map<string, number>();
let cachedActiveMovies: { data: Awaited<ReturnType<typeof fetchActiveMovies>>; at: number } | null = null;

function stopKeepAliveHeartbeat(): void {
  if (keepAliveHeartbeatId !== null) {
    clearInterval(keepAliveHeartbeatId);
    keepAliveHeartbeatId = null;
  }
}

function startKeepAliveHeartbeat(): void {
  if (keepAliveHeartbeatId !== null) return;
  keepAliveHeartbeatId = setInterval(() => {
    void chrome.storage.session.get(SNIPER_STATE_KEY).catch(() => null);
  }, 18_000);
}

async function extendActiveHoldOnce(hold: ActiveHold): Promise<boolean> {
  if (extendedHoldTicketIds.has(hold.ticketId)) return false;
  const auth = await checkAuthDirect().catch(() => ({ authenticated: false, accessToken: undefined }));
  if (!auth.authenticated || !auth.accessToken) return false;
  try {
    const res = await fetch(`${API_BASE}/inventory/api/shows/${hold.showId}/extend-lock`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${auth.accessToken}`,
      },
      body: JSON.stringify({ ticketId: hold.ticketId, seatIds: hold.seatIds }),
    });
    if (!res.ok) return false;
    const data = (await res.json().catch(() => ({}))) as { extendedUntil?: string };
    if (!data.extendedUntil) return false;
    extendedHoldTicketIds.add(hold.ticketId);
    const updatedHold: ActiveHold = { ...hold, expiresAt: data.extendedUntil };
    await chrome.storage.local.set({ [ACTIVE_HOLD_KEY]: updatedHold });
    const hRes = await chrome.storage.session.get(PAYMENT_HANDOFF_KEY);
    const currHandoff = hRes[PAYMENT_HANDOFF_KEY] as PaymentHandoffState | undefined;
    if (currHandoff) {
      await chrome.storage.session.set({
        [PAYMENT_HANDOFF_KEY]: { ...currHandoff, expiresAt: data.extendedUntil, updatedAt: Date.now() },
      });
    }
    await appendAudit('info', 'HOLD_EXTENDED', `Auto-extended hold for ${hold.seatIds.join(', ')} until ${data.extendedUntil}.`);
    notifyUser('Seat Hold Extended!', `Extended hold for ${hold.seatIds.join(', ')} so you can finish paying.`);
    return true;
  } catch {
    return false;
  }
}

function ensureHoldAutoExtendWatcher(): void {
  if (holdAutoExtendTimerId !== null) return;
  holdAutoExtendTimerId = setInterval(() => {
    void (async () => {
      const { activeHold } = await loadOrdersState();
      if (!activeHold) return;
      const remainingMs = Date.parse(activeHold.expiresAt) - Date.now();
      if (remainingMs > 15_000 && remainingMs <= 90_000 && !extendedHoldTicketIds.has(activeHold.ticketId)) {
        await extendActiveHoldOnce(activeHold);
      }
    })().catch(() => null);
  }, 15_000);
}
ensureHoldAutoExtendWatcher();
let sniperRunningTick = false;
let ordersRunningTick = false;

interface ScheduledDropState {
  targetEpochMs: number;
  serverOffsetMs: number;
  prewarmSeconds: number;
  prefs: BookingPreferences;
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  void chrome.storage.local.remove(GLOBAL_PAUSE_KEY);
  void ensureOrdersAlarm();
  void restorePersistedScheduleOnBoot();
});

chrome.runtime.onStartup.addListener(() => {
  void chrome.storage.local.remove(GLOBAL_PAUSE_KEY);
  void ensureOrdersAlarm();
  void restorePersistedScheduleOnBoot();
  void syncKeepAwake();
});

async function ensureOrdersAlarm(): Promise<void> {
  const existing = await chrome.alarms.get(ORDERS_ALARM_NAME);
  if (!existing) {
    await chrome.alarms.create(ORDERS_ALARM_NAME, {
      delayInMinutes: 0.25,
      periodInMinutes: 0.5,
    });
  }
}

async function appendAudit(
  level: AuditEntry['level'],
  action: string,
  message: string,
  orderId?: string
): Promise<void> {
  const entry = createRedactedAuditEntry(level, action, message, orderId);
  const res = await chrome.storage.local.get(AUDIT_STORAGE_KEY);
  const prev = (res[AUDIT_STORAGE_KEY] as AuditEntry[] | undefined) ?? [];
  const next = [entry, ...prev].slice(0, 100);
  await chrome.storage.local.set({ [AUDIT_STORAGE_KEY]: next });
}

async function loadOrdersState(): Promise<{
  orders: StandingOrder[];
  globalPaused: boolean;
  activeHold: ActiveHold | null;
  audit: AuditEntry[];
}> {
  const res = await chrome.storage.local.get([
    ORDERS_STORAGE_KEY,
    GLOBAL_PAUSE_KEY,
    ACTIVE_HOLD_KEY,
    AUDIT_STORAGE_KEY,
  ]);
  let orders = (res[ORDERS_STORAGE_KEY] as StandingOrder[] | undefined) ?? [];
  const globalPaused = Boolean(res[GLOBAL_PAUSE_KEY]);
  let activeHold = (res[ACTIVE_HOLD_KEY] as ActiveHold | undefined) ?? null;
  const audit = (res[AUDIT_STORAGE_KEY] as AuditEntry[] | undefined) ?? [];

  // Expire any stale hold
  if (activeHold && Date.parse(activeHold.expiresAt) <= Date.now()) {
    activeHold = null;
    await chrome.storage.local.remove(ACTIVE_HOLD_KEY);
  }

  // FR-01: Auto-expire standing orders past expiresAt
  const expCheck = expireStaleOrders(orders);
  if (expCheck.changed) {
    orders = expCheck.orders;
    await chrome.storage.local.set({ [ORDERS_STORAGE_KEY]: orders });
  }

  return { orders, globalPaused, activeHold, audit };
}

/**
 * FR-09: Acquires a persistent distributed execution lease in chrome.storage.local
 * to prevent duplicate booking attempts across workers or Service Worker restarts.
 */
async function acquireExecutionLease(orderId: string): Promise<ExecutionLease | null> {
  const now = Date.now();
  const res = await chrome.storage.local.get(EXECUTION_LEASE_KEY);
  const current = res[EXECUTION_LEASE_KEY] as ExecutionLease | undefined;
  if (current && current.expiresAt > now && current.owner !== WORKER_ID) {
    return null;
  }
  const lease: ExecutionLease = {
    owner: WORKER_ID,
    orderId,
    idempotencyKey: crypto.randomUUID(),
    acquiredAt: now,
    expiresAt: now + LEASE_TTL_MS,
  };
  await chrome.storage.local.set({ [EXECUTION_LEASE_KEY]: lease });
  const verify = (await chrome.storage.local.get(EXECUTION_LEASE_KEY))[
    EXECUTION_LEASE_KEY
  ] as ExecutionLease | undefined;
  if (verify?.owner !== WORKER_ID || verify?.idempotencyKey !== lease.idempotencyKey) {
    return null;
  }
  return lease;
}

async function releaseExecutionLease(): Promise<void> {
  const res = await chrome.storage.local.get(EXECUTION_LEASE_KEY);
  const current = res[EXECUTION_LEASE_KEY] as ExecutionLease | undefined;
  if (current?.owner === WORKER_ID) {
    await chrome.storage.local.remove(EXECUTION_LEASE_KEY);
  }
}

async function waitForTabComplete(tabId: number, timeoutMs = 15_000): Promise<void> {
  await new Promise<void>((resolve) => {
    const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
      if (id === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }, timeoutMs);
  });
}

async function ensureCineplexTab(targetUrl?: string): Promise<chrome.tabs.Tab> {
  const existing = await chrome.tabs.query({ url: `${SITE_BASE}/*` });
  if (existing.length > 0 && existing[0].id !== undefined) {
    const tab = existing[0];
    if (
      targetUrl &&
      tab.url !== targetUrl &&
      !tab.url?.includes('/checkout') &&
      !tab.url?.includes('/seats') &&
      !tab.url?.includes('/login')
    ) {
      await chrome.tabs.update(tab.id!, { url: targetUrl, active: true });
      await waitForTabComplete(tab.id!);
    } else {
      await chrome.tabs.update(tab.id!, { active: true });
      if (tab.status === 'loading') {
        await waitForTabComplete(tab.id!);
      }
    }
    return tab;
  }
  const created = await chrome.tabs.create({
    url: targetUrl ?? `${SITE_BASE}/showtimes`,
    active: true,
  });
  if (created.id !== undefined) {
    await waitForTabComplete(created.id);
  }
  return created;
}

async function sendToCineplexTab<T>(message: unknown, targetUrl?: string): Promise<T> {
  const tab = await ensureCineplexTab(targetUrl);
  if (tab.id === undefined) {
    throw new Error('Could not acquire starcineplex.com tab.');
  }
  try {
    return (await chrome.tabs.sendMessage(tab.id, message)) as T;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isMissingReceiver =
      msg.includes('Receiving end does not exist') ||
      msg.includes('Could not establish connection') ||
      msg.includes('message port closed');
    if (!isMissingReceiver) {
      throw err;
    }
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ['content.js'],
    });
    await new Promise((r) => setTimeout(r, 150));
    return (await chrome.tabs.sendMessage(tab.id, message)) as T;
  }
}

function notifyUser(title: string, message: string): void {
  // Show Chrome OS desktop notification ONLY when Chrome is minimized or unfocused
  void chrome.windows
    .getLastFocused()
    .then((win) => {
      if (win?.focused && win.state !== 'minimized') {
        return;
      }
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title,
        message,
        priority: 2,
        requireInteraction: true,
      });
    })
    .catch(() => {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title,
        message,
        priority: 2,
        requireInteraction: true,
      });
    });
}

async function broadcastRuntimeError(
  title: string,
  message: string,
  source: 'background' | 'content' | 'checkout' | 'sniper' | 'auth' | 'payment' = 'background',
  notify = true
): Promise<void> {
  await appendAudit('error', source.toUpperCase(), `${title}: ${message}`);
  void chrome.runtime
    .sendMessage({
      type: 'RUNTIME_ERROR',
      payload: { title, message, source, notify },
    })
    .catch(() => {});
  if (notify) {
    notifyUser(title, message);
  }
}

chrome.notifications.onClicked.addListener((notificationId) => {
  chrome.notifications.clear(notificationId);
  void chrome.windows.getLastFocused().then((win) => {
    if (win?.id !== undefined) {
      void chrome.windows.update(win.id, { focused: true, state: 'normal' }).catch(() => {});
    }
  });
});

async function performLogout(): Promise<{ ok: boolean; error?: string }> {
  try {
    await fetch(`${SITE_BASE}/api/auth/logout`, {
      method: 'POST',
      credentials: 'include',
    }).catch(() => {});

    await Promise.all([
      chrome.cookies.remove({ url: SITE_BASE, name: '__Host-kc_session' }).catch(() => null),
      chrome.cookies.remove({ url: SITE_BASE, name: 'kc_hint' }).catch(() => null),
    ]);

    const tabs = await chrome.tabs.query({ url: `${SITE_BASE}/*` });
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        await chrome.tabs.reload(tab.id).catch(() => {});
      }
    }
    await appendAudit('info', 'LOGOUT', 'Owner logged out; session cookies cleared.');
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Logout failed.',
    };
  }
}

function clearBurstTimer(): void {
  if (burstTimerId !== null) {
    clearTimeout(burstTimerId);
    burstTimerId = null;
  }
}

async function publishTelemetry(telemetry: SniperTelemetry): Promise<void> {
  await chrome.storage.session.set({ [SNIPER_TELEMETRY_KEY]: telemetry });
  void chrome.runtime.sendMessage({ type: 'SNIPER_TELEMETRY', payload: telemetry }).catch(() => {});
}

async function syncKeepAwake(): Promise<void> {
  if (!chrome.power) return;
  try {
    const [sess, local] = await Promise.all([
      chrome.storage.session.get([SNIPER_STATE_KEY]),
      chrome.storage.local.get([ORDERS_STORAGE_KEY, GLOBAL_PAUSE_KEY, SCHEDULE_STATE_KEY]),
    ]);
    const orders = (local[ORDERS_STORAGE_KEY] as StandingOrder[] | undefined) ?? [];
    const globalPaused = Boolean(local[GLOBAL_PAUSE_KEY]);
    const hasActiveOrder = !globalPaused && orders.some((o) => o.status === 'active');
    const shouldStayAwake = Boolean(
      sess[SNIPER_STATE_KEY] || local[SCHEDULE_STATE_KEY] || hasActiveOrder
    );
    if (shouldStayAwake) {
      chrome.power.requestKeepAwake('system');
    } else {
      chrome.power.releaseKeepAwake();
    }
  } catch {
    // Ignore power API errors
  }
}

async function stopSniper(): Promise<void> {
  clearBurstTimer();
  await chrome.alarms.clear(SNIPER_ALARM_NAME);
  await chrome.storage.session.remove(SNIPER_STATE_KEY);
  await syncKeepAwake();
  const existing = (await chrome.storage.session.get(SNIPER_TELEMETRY_KEY))[
    SNIPER_TELEMETRY_KEY
  ] as SniperTelemetry | undefined;
  await publishTelemetry({
    active: false,
    pollCount: existing?.pollCount ?? 0,
    lastCheckedAt: existing?.lastCheckedAt,
    lastStatus: 'Stopped',
  });
}

async function cancelSchedule(): Promise<void> {
  if (precisionLaunchTimerId !== null) {
    clearTimeout(precisionLaunchTimerId);
    precisionLaunchTimerId = null;
  }
  stopKeepAliveHeartbeat();
  await chrome.alarms.clear(PREWARM_ALARM_NAME);
  await chrome.alarms.clear(EARLY_PREWARM_ALARM_NAME);
  await chrome.alarms.clear(LAUNCH_ALARM_NAME);
  await chrome.storage.local.remove(SCHEDULE_STATE_KEY);
  await syncKeepAwake();
}

async function triggerScheduledLaunch(): Promise<void> {
  const res = await chrome.storage.local.get(SCHEDULE_STATE_KEY);
  const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
  await cancelSchedule();
  if (!sched) return;

  // Pre-ensure Star Cineplex tab & content script are alive before firing
  const tab = await ensureCineplexTab().catch(() => null);
  if (tab?.id !== undefined) {
    const alive = await chrome.tabs
      .sendMessage(tab.id, { type: 'CHECK_AUTH' })
      .then(() => true)
      .catch(() => false);
    if (!alive) {
      await chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
        .catch(() => null);
    }
  }

  notifyUser('Scheduled Drop Started!', 'High-Speed Burst Sniper (2s) is now hunting seats.');
  // Burst ~2s for 5 minutes after launch, then relax to 10s polling until QR / Stop
  await activateSniper({
    ...sched.prefs,
    cascadeFallback: sched.prefs.cascadeFallback ?? true,
    burstMode: true,
    burstUntilMs: Date.now() + 300_000,
  });
}

async function triggerReauthFlow(reason: string): Promise<void> {
  await appendAudit('warn', 'REAUTH_REQUIRED', reason);
  notifyUser('Session Expired — Sign In Now!', reason);
  void chrome.runtime
    .sendMessage({ type: 'LOGIN_ALERT_TURNSTILE', message: reason })
    .catch(() => {});

  // Open /login and auto-fill saved credentials if available
  const [localCreds, sessCreds] = await Promise.all([
    chrome.storage.local.get(LOCAL_CREDS_KEY),
    chrome.storage.session.get(SESSION_CREDS_KEY),
  ]);
  const creds = (localCreds[LOCAL_CREDS_KEY] ?? sessCreds[SESSION_CREDS_KEY]) as
    | { email?: string; password?: string }
    | undefined;

  const tab = await ensureCineplexTab(`${SITE_BASE}/login`).catch(() => null);
  if (tab?.id !== undefined) {
    loginWatchTabs.add(tab.id);
    if (creds?.email || creds?.password) {
      void chrome.tabs
        .sendMessage(tab.id, {
          type: 'FILL_LOGIN_FORM',
          payload: { email: creds.email ?? '', password: creds.password ?? '' },
        })
        .catch(() => {});
    }
  }
}

async function armScheduleAlarms(sched: ScheduledDropState): Promise<void> {
  const localLaunchAt = sched.targetEpochMs - (sched.serverOffsetMs ?? 0);
  const now = Date.now();
  if (precisionLaunchTimerId !== null) {
    clearTimeout(precisionLaunchTimerId);
    precisionLaunchTimerId = null;
  }
  stopKeepAliveHeartbeat();
  await chrome.alarms.clear(PREWARM_ALARM_NAME);
  await chrome.alarms.clear(EARLY_PREWARM_ALARM_NAME);
  await chrome.alarms.clear(LAUNCH_ALARM_NAME);

  // T-5min early auth check: time to solve Turnstile / Sign In manually
  const earlyAt = localLaunchAt - 5 * 60_000;
  if (earlyAt > now + 2000) {
    await chrome.alarms.create(EARLY_PREWARM_ALARM_NAME, { when: earlyAt });
  }

  if (localLaunchAt <= now + 1500) {
    // Target time already arrived (e.g. user opened Chrome on release day!) -> launch immediately!
    const auth = await checkAuthDirect();
    if (!auth.authenticated) {
      await triggerReauthFlow('Scheduled drop ready, but session expired — please Sign In!');
    }
    await triggerScheduledLaunch();
    return;
  }

  const prewarmAt = localLaunchAt - (sched.prewarmSeconds || 30) * 1000;
  if (prewarmAt > now + 2000) {
    await chrome.alarms.create(PREWARM_ALARM_NAME, { when: prewarmAt });
  } else {
    const auth = await checkAuthDirect();
    if (!auth.authenticated) {
      await triggerReauthFlow('Drop launching soon & session expired — please Sign In!');
    }
    const leadMs = Math.max(0, Math.min(3000, Math.round(sched.prefs.preFireLeadMs ?? 350)));
    startKeepAliveHeartbeat();
    precisionLaunchTimerId = setTimeout(() => {
      precisionLaunchTimerId = null;
      stopKeepAliveHeartbeat();
      void triggerScheduledLaunch();
    }, Math.max(0, localLaunchAt - leadMs - Date.now()));
  }

  await chrome.alarms.create(LAUNCH_ALARM_NAME, { when: localLaunchAt });
  await syncKeepAwake();
}

async function restorePersistedScheduleOnBoot(): Promise<void> {
  const res = await chrome.storage.local.get(SCHEDULE_STATE_KEY);
  const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
  if (!sched) return;
  await armScheduleAlarms(sched);
}

/**
 * Direct API seat release from Service Worker — works even if user is on SSLCommerz
 * or closed the starcineplex.com seat map tab!
 */
async function releaseHoldDirect(payload: {
  showId: string;
  ticketId: string;
  seatIds: string[];
}): Promise<{ ok: boolean; error?: string }> {
  const auth = await checkAuthDirect();
  if (!auth.authenticated || !auth.accessToken) {
    // Fallback to content script if direct SW auth failed
    return sendToCineplexTab<{ ok: boolean; error?: string }>({
      type: 'RELEASE_HOLD',
      payload,
    });
  }

  const res = await fetch(
    `${API_BASE}/inventory/api/shows/${encodeURIComponent(payload.showId)}/release-seats`,
    {
      method: 'POST',
      credentials: 'include',
      headers: {
        Authorization: `Bearer ${auth.accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        ticketId: payload.ticketId,
        bookingId: payload.ticketId,
        seatIds: payload.seatIds,
      }),
    }
  );

  if (!res.ok) {
    const err = await res.text().catch(() => '');
    if (res.status === 404 || res.status === 410) {
      // Hold already expired or released on server — clear local hold cleanly so user isn't blocked
      await chrome.storage.local.remove(ACTIVE_HOLD_KEY);
      await chrome.storage.session.remove(PAYMENT_HANDOFF_KEY);
      return { ok: true };
    }
    return { ok: false, error: `Release failed (${res.status}): ${err || 'Try again.'}` };
  }

  await chrome.storage.local.remove(ACTIVE_HOLD_KEY);
  await chrome.storage.session.remove(PAYMENT_HANDOFF_KEY);

  // Also mark any 'held' standing order as 'paused' or 'cancelled' so it doesn't stay stuck in Held
  const { orders } = await loadOrdersState();
  const nextOrders = orders.map((o) =>
    o.status === 'held' && o.hold?.ticketId === payload.ticketId
      ? { ...o, status: 'paused' as const, hold: undefined, statusReason: 'Hold released by owner.' }
      : o
  );
  await chrome.storage.local.set({ [ORDERS_STORAGE_KEY]: nextOrders });
  await appendAudit('info', 'HOLD_RELEASED', `Released seats ${payload.seatIds.join(', ')}.`);
  return { ok: true };
}

async function checkAuthDirect(): Promise<{
  ok: boolean;
  authenticated: boolean;
  email?: string;
  source?: string;
  accessToken?: string;
}> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const fetchToken = () =>
      fetch(`${SITE_BASE}/api/auth/token`, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });

    const [tokenResInitial, meRes] = await Promise.all([
      fetchToken(),
      fetch(`${SITE_BASE}/api/auth/me`, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }).catch(() => null),
    ]);

    let tokenRes = tokenResInitial;
    if (tokenRes.status === 401) {
      const refreshRes = await fetch(`${SITE_BASE}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }).catch(() => null);
      if (refreshRes?.ok) {
        tokenRes = await fetchToken();
      }
    }

    if (!tokenRes.ok) {
      return { ok: true, authenticated: false };
    }

    const tokenData = (await tokenRes.json().catch(() => ({}))) as {
      accessToken?: string;
      source?: string;
    };
    if (!tokenData.accessToken) {
      return { ok: true, authenticated: false };
    }

    let email: string | undefined;
    if (meRes?.ok) {
      const meData = (await meRes.json().catch(() => ({}))) as {
        user?: { email?: string };
        email?: string;
      };
      email = meData.user?.email ?? meData.email;
    }

    return {
      ok: true,
      authenticated: true,
      email,
      source: tokenData.source,
      accessToken: tokenData.accessToken,
    };
  } catch {
    return { ok: true, authenticated: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * FR-08 & FR-09: Poll SSLCommerz payment intent status so Card bookings
 * distinguish `held` from authoritative `confirmed_paid` (`Settled`).
 */
function startSslCommerzIntentPoller(txnId: string, orderId?: string): void {
  let attempts = 0;
  const poll = async () => {
    attempts += 1;
    if (attempts > 60) return; // up to ~5 minutes
    const auth = await checkAuthDirect();
    if (!auth.authenticated || !auth.accessToken) return;

    try {
      const res = await fetch(
        `${API_BASE}/ticketing/api/payments/intent/${encodeURIComponent(txnId)}`,
        {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${auth.accessToken}`,
            Accept: 'application/json',
          },
        }
      );
      if (res.ok) {
        const data = (await res.json()) as { status?: string };
        const status = data.status ?? 'Pending';
        if (status === 'Settled' || status === 'Failed' || status === 'Expired') {
          await handlePaymentStatusUpdate(txnId, status, orderId);
          return;
        }
      }
    } catch {
      // retry
    }
    setTimeout(() => void poll(), 5000);
  };
  setTimeout(() => void poll(), 5000);
}

async function handlePaymentStatusUpdate(
  txnId: string | undefined,
  status: string,
  orderId?: string
): Promise<void> {
  const handoffRes = await chrome.storage.session.get(PAYMENT_HANDOFF_KEY);
  const current = handoffRes[PAYMENT_HANDOFF_KEY] as PaymentHandoffState | undefined;
  if (current) {
    await chrome.storage.session.set({
      [PAYMENT_HANDOFF_KEY]: { ...current, status, updatedAt: Date.now() },
    });
  }

  if (status === 'Settled') {
    await chrome.storage.local.remove(ACTIVE_HOLD_KEY);
    const { orders } = await loadOrdersState();
    let updated = false;
    const nextOrders = orders.map((o) => {
      if (
        (orderId && o.id === orderId) ||
        (txnId && o.txnId === txnId) ||
        o.status === 'held'
      ) {
        updated = true;
        return {
          ...o,
          status: 'confirmed_paid' as const,
          txnId: txnId ?? o.txnId,
          statusReason: 'Confirmed by payment provider (Settled).',
          updatedAt: new Date().toISOString(),
        };
      }
      return o;
    });
    if (updated) {
      await chrome.storage.local.set({ [ORDERS_STORAGE_KEY]: nextOrders });
    }
    await appendAudit('success', 'PAYMENT_SETTLED', `Payment settled (${txnId ?? 'provider'}).`, orderId);
    notifyUser('Ticket Confirmed!', 'Authoritative provider confirmation received (Settled).');
  }

  void chrome.runtime
    .sendMessage({ type: 'PAYMENT_STATUS_UPDATE', payload: { txnId, status } })
    .catch(() => {});
}

/**
 * FR-01..FR-10: Executes all active Standing Orders safely across Chrome restarts.
 */
async function processStandingOrdersTick(): Promise<void> {
  if (ordersRunningTick) return;
  ordersRunningTick = true;

  try {
    const { orders, globalPaused, activeHold } = await loadOrdersState();
    if (globalPaused) return;

    const activeOrders = orders.filter((o) => o.status === 'active');
    if (activeOrders.length === 0) return;

    // FR-06: Maximum 1 active hold allowed at any time
    if (activeHold && Date.parse(activeHold.expiresAt) > Date.now()) {
      return;
    }

    const [movies, shows] = await Promise.all([fetchActiveMovies(), fetchShows()]);

    for (const order of activeOrders) {
      // FR-03: Mandatory field check before touching checkout
      const fieldCheck = validateStandingOrderForBooking(order);
      if (!fieldCheck.valid) {
        await updateOrderInStorage(order.id, {
          status: 'paused',
          statusReason: fieldCheck.error,
        });
        await appendAudit('warn', 'ORDER_BLOCKED', fieldCheck.error ?? 'Invalid fields', order.id);
        continue;
      }

      // FR-02: Match normalized title + stable provider ID; flag ambiguous matches
      const movieMatch = matchMovieListing(movies, order.movieId, order.titleQuery);
      if (movieMatch.status === 'ambiguous') {
        await updateOrderInStorage(order.id, {
          status: 'needs_review',
          statusReason: 'Ambiguous movie title match — owner review required.',
          ambiguityCandidates: movieMatch.candidates,
        });
        await appendAudit(
          'warn',
          'AMBIGUOUS_MATCH',
          `Ambiguous match for "${order.titleQuery}" (${movieMatch.candidates.length} candidates).`,
          order.id
        );
        notifyUser('Review Required', `Ambiguous movie match for "${order.label}".`);
        continue;
      }
      if (movieMatch.status === 'none') {
        continue;
      }

      const showMatch = findBestShowtimeCascade({
        shows,
        movieId: movieMatch.movie.id,
        primaryVenueId: order.venueId,
        backupVenueIds: order.backupVenueIds,
        preferredDate: order.date || undefined,
        preferredTimeWindow: order.timeWindow,
        preferredTimeRangeStart: order.timeRangeStart,
        preferredTimeRangeEnd: order.timeRangeEnd,
        preferredFormat: order.preferredFormat,
        hallFilter: order.hallFilter,
        minSeats: order.seatCount,
        cascadeFallback: order.cascadeFallback,
      });

      if (!showMatch) continue;

      const availability = await fetchShowAvailability(showMatch.show.id);
      const seatPick = selectOptimalSeats({
        seats: availability.seats,
        pricing: showMatch.show.pricing,
        count: order.seatCount,
        category: order.category,
        zone: order.zone,
        fallbackToAnyCategory: order.fallbackToAnyCategory,
        allowNonContiguous: order.allowNonContiguous,
        allowSplitWithConfirm: true, // Always lock split seats rather than losing them, then ask confirmation!
      });

      if (!seatPick) continue;

      // FR-03 & FR-06: Validate total price including fees
      const priceCheck = validateStandingOrderForBooking(order, seatPick.totalPaisa);
      if (!priceCheck.valid) {
        await appendAudit('warn', 'PRICE_GATE', priceCheck.error ?? 'Over max price', order.id);
        continue;
      }

      // FR-10: Dry-run mode simulates match & seat ranking without locking
      if (order.dryRun) {
        await updateOrderInStorage(order.id, {
          status: 'paused',
          statusReason: `[DRY-RUN] Matched ${showMatch.show.date} ${showMatch.show.time} (${seatPick.seatIds.join(', ')}) ${formatBdt(seatPick.totalPaisa)}`,
        });
        await appendAudit(
          'info',
          'DRY_RUN_MATCH',
          `[DRY-RUN] Would lock ${seatPick.seatIds.join(', ')} (${formatBdt(seatPick.totalPaisa)}) for ${movieMatch.movie.title.en}.`,
          order.id
        );
        notifyUser(
          'Dry-Run Match Found',
          `${order.label}: ${seatPick.seatIds.join(', ')} (${formatBdt(seatPick.totalPaisa)})`
        );
        continue;
      }

      // FR-05: Verify authorized session before checkout; request reauth if logged out
      const auth = await checkAuthDirect();
      if (!auth.authenticated) {
        await updateOrderInStorage(order.id, {
          status: 'paused',
          statusReason: 'Session expired — owner reauthentication required.',
        });
        await triggerReauthFlow('Session expired during Standing Order — please Sign In!');
        continue;
      }

      // FR-09: Acquire persistent lease & prevent duplicate attempts
      const lease = await acquireExecutionLease(order.id);
      if (!lease) continue;

      try {
        const res = await sendToCineplexTab<BookingExecutionResponse>({
          type: 'EXECUTE_BOOKING',
          payload: {
            showId: showMatch.show.id,
            seatIds: seatPick.seatIds,
            phone: order.phone ?? '',
            paymentMethod: order.paymentMethod,
            autoClickPay: order.autoClickPay,
            forceDomMode: order.forceDomMode ?? false,
            requireConfirmBeforeCheckout: Boolean(seatPick.requiresConfirmation),
            maxTotalPaisa: order.maxTotalPaisa > 0 ? order.maxTotalPaisa : undefined,
            retryOptions: {
              count: order.seatCount,
              category: order.category,
              zone: order.zone,
              fallbackToAnyCategory: order.fallbackToAnyCategory,
              allowNonContiguous: order.allowNonContiguous,
              pricing: showMatch.show.pricing,
            },
          },
        });

        if (res.ok && res.hold) {
          const holdWithPrice: ActiveHold = {
            ...res.hold,
            totalPaisa: res.hold.totalPaisa || seatPick.totalPaisa,
          };
          await chrome.storage.local.set({ [ACTIVE_HOLD_KEY]: holdWithPrice });
          await updateOrderInStorage(order.id, {
            status: 'held',
            hold: holdWithPrice,
            lastAttemptKey: lease.idempotencyKey,
            statusReason: `Held ${holdWithPrice.seatIds.join(', ')} (${formatBdt(holdWithPrice.totalPaisa)})`,
          });
          await appendAudit(
            'success',
            'SEATS_HELD',
            `Locked ${holdWithPrice.seatIds.join(', ')} for ${formatBdt(holdWithPrice.totalPaisa)}.`,
            order.id
          );
          if (res.requiresConfirmation) {
            void chrome.runtime
              .sendMessage({
                type: 'SPLIT_CONFIRM_REQUIRED',
                payload: { hold: holdWithPrice, reason: seatPick.reason },
              })
              .catch(() => {});
            notifyUser(
              `Split Seats Locked (${formatBdt(holdWithPrice.totalPaisa)}) — Confirm Payment?`,
              `Seats ${holdWithPrice.seatIds.join(', ')} are separated. Open Side Panel to Proceed or Release.`
            );
          } else {
            notifyUser(
              `Seats Held (${formatBdt(holdWithPrice.totalPaisa)})`,
              `Seats: ${holdWithPrice.seatIds.join(', ')} · Hold expires ${new Date(
                holdWithPrice.expiresAt
              ).toLocaleTimeString()}`
            );
          }
          break; // FR-06: One active hold maximum
        } else {
          await appendAudit(
            'error',
            'LOCK_FAILED',
            res.error ?? 'Ambiguous lock failure — reconciled before retry.',
            order.id
          );
        }
      } finally {
        await releaseExecutionLease();
      }
    }
  } finally {
    ordersRunningTick = false;
  }
}

async function updateOrderInStorage(orderId: string, patch: Partial<StandingOrder>): Promise<void> {
  const res = await chrome.storage.local.get(ORDERS_STORAGE_KEY);
  const orders = (res[ORDERS_STORAGE_KEY] as StandingOrder[] | undefined) ?? [];
  const next = orders.map((o) =>
    o.id === orderId ? { ...o, ...patch, updatedAt: new Date().toISOString() } : o
  );
  await chrome.storage.local.set({ [ORDERS_STORAGE_KEY]: next });
  await syncKeepAwake();
}

async function runSniperTick(): Promise<void> {
  if (sniperRunningTick) return;
  sniperRunningTick = true;

  try {
    const [stored, localState] = await Promise.all([
      chrome.storage.session.get([SNIPER_STATE_KEY, SNIPER_TELEMETRY_KEY]),
      loadOrdersState(),
    ]);
    const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
    const prevTelemetry = stored[SNIPER_TELEMETRY_KEY] as SniperTelemetry | undefined;

    if (!prefs) {
      return;
    }

    // FR-06: Block if an active hold already exists
    if (localState.activeHold && Date.parse(localState.activeHold.expiresAt) > Date.now()) {
      await stopSniper();
      await broadcastRuntimeError(
        'Active Hold Exists',
        `Seats ${localState.activeHold.seatIds.join(', ')} are locked. Release them before watching for new drops.`,
        'sniper',
        true
      );
      return;
    }

    const nextCount = (prevTelemetry?.pollCount ?? 0) + 1;
    const checkedAt = new Date().toLocaleTimeString('en-US', { hour12: false });

    const shows = await fetchShows({
      movieId: prefs.movieId || undefined,
    });

    let keywordMovieIds: string[] = [];
    let showsPool = shows;
    if (prefs.titleKeyword?.trim()) {
      const useCache =
        shows.length > 0 && cachedActiveMovies && Date.now() - cachedActiveMovies.at < 15_000;
      const movies = useCache ? cachedActiveMovies!.data : await fetchActiveMovies();
      if (!useCache) {
        cachedActiveMovies = { data: movies, at: Date.now() };
      }
      keywordMovieIds = resolveKeywordMovieIds(movies, prefs.titleKeyword);
      if (keywordMovieIds.length > 0 || shows.length === 0) {
        // movieId-scoped fetch can hide newly-released or renamed movies; fetch full live pool
        showsPool = await fetchShows();
      }
    }

    // Filter out shows that just failed DOM hold in the last 60s (if alternatives exist)
    const nowSkipCheck = Date.now();
    for (const [sid, exp] of temporarilySkippedShows.entries()) {
      if (exp <= nowSkipCheck) temporarilySkippedShows.delete(sid);
    }
    if (temporarilySkippedShows.size > 0) {
      const nonSkipped = showsPool.filter((s) => !temporarilySkippedShows.has(s.id));
      if (nonSkipped.length > 0) {
        showsPool = nonSkipped;
      }
    }

    const match = findBestShowtimeCascade({
      shows: showsPool,
      movieId: prefs.movieId,
      keywordMovieIds,
      primaryVenueId: prefs.venueId,
      backupVenueIds: prefs.backupVenueIds ?? [],
      preferredShowId: prefs.showId || undefined,
      preferredDate: prefs.date || undefined,
      dateMode: prefs.dateMode ?? 'exact',
      preferredTimeWindow: prefs.timeWindow ?? 'any',
      preferredTimeRangeStart: prefs.timeRangeStart,
      preferredTimeRangeEnd: prefs.timeRangeEnd,
      preferredFormat: prefs.preferredFormat ?? 'any',
      formatPriority: prefs.formatPriority,
      hallFilter: prefs.hallFilter || undefined,
      minSeats: prefs.seatCount,
      cascadeFallback: prefs.cascadeFallback ?? true,
    });

    if (match) {
      const matchingShow = match.show;
      const availability = await fetchShowAvailability(matchingShow.id);
      const selection = selectOptimalSeats({
        seats: availability.seats,
        pricing: matchingShow.pricing,
        count: prefs.seatCount,
        category: prefs.category,
        zone: prefs.zone,
        manualSeatIds: prefs.manualSeatIds,
        fallbackToAnyCategory: prefs.fallbackToAnyCategory ?? true,
        allowNonContiguous: Boolean(prefs.allowNonContiguous),
        allowSplitWithConfirm: !prefs.allowNonContiguous,
      });

      if (selection) {
        const maxTotalPaisa =
          prefs.maxTotalBdt && prefs.maxTotalBdt > 0 ? Math.round(prefs.maxTotalBdt * 100) : 0;
        if (maxTotalPaisa > 0 && selection.totalPaisa > maxTotalPaisa) {
          await publishTelemetry({
            active: true,
            pollCount: nextCount,
            lastCheckedAt: checkedAt,
            lastStatus: `Matched ${formatBdt(selection.totalPaisa)} > max ${formatBdt(maxTotalPaisa)}`,
          });
          clearBurstTimer();
          const jitterMs = 150 + Math.floor(Math.random() * 300);
          burstTimerId = setTimeout(() => {
            void runSniperTick();
          }, (prefs.burstMode ? 2000 : 10_000) + jitterMs);
          return;
        }
        const auth = await checkAuthDirect();
        if (!auth.authenticated) {
          await stopSniper();
          await broadcastRuntimeError(
            'Session Expired',
            'Drop Watcher paused because your JWT session expired — Sign In on starcineplex.com.',
            'auth',
            true
          );
          await triggerReauthFlow('Sniper paused: session expired — please Sign In!');
          return;
        }

        const lease = await acquireExecutionLease('quick-sniper');
        if (!lease) return;

        try {
          await publishTelemetry({
            active: true,
            pollCount: nextCount,
            lastCheckedAt: checkedAt,
            lastStatus: `Found ${selection.seatIds.join(', ')} — locking...`,
          });

          const res = await sendToCineplexTab<BookingExecutionResponse>({
            type: 'EXECUTE_BOOKING',
            payload: {
              showId: matchingShow.id,
              seatIds: selection.seatIds,
              phone: prefs.phone ?? '',
              paymentMethod: prefs.paymentMethod,
              autoClickPay: prefs.autoClickPay,
              forceDomMode: prefs.forceDomMode ?? false,
              maxTotalPaisa: maxTotalPaisa > 0 ? maxTotalPaisa : undefined,
              requireConfirmBeforeCheckout: Boolean(selection.requiresConfirmation),
              retryOptions: {
                count: prefs.seatCount,
                category: prefs.category,
                zone: prefs.zone,
                fallbackToAnyCategory: prefs.fallbackToAnyCategory ?? true,
                allowNonContiguous: Boolean(prefs.allowNonContiguous),
                pricing: matchingShow.pricing,
              },
            },
          });

          if (res.ok && res.hold) {
            const holdWithPrice: ActiveHold = {
              ...res.hold,
              totalPaisa: res.hold.totalPaisa || selection.totalPaisa,
            };
            await chrome.storage.local.set({ [ACTIVE_HOLD_KEY]: holdWithPrice });
            await appendAudit(
              'success',
              'SNIPER_HELD',
              `Locked ${holdWithPrice.seatIds.join(', ')} (${formatBdt(holdWithPrice.totalPaisa)}).`
            );
            await stopSniper();
            if (res.requiresConfirmation) {
              void chrome.runtime
                .sendMessage({
                  type: 'SPLIT_CONFIRM_REQUIRED',
                  payload: { hold: holdWithPrice, reason: selection.reason },
                })
                .catch(() => {});
              notifyUser(
                `Split Seats Locked (${formatBdt(holdWithPrice.totalPaisa)}) — Confirm Payment?`,
                `Seats ${holdWithPrice.seatIds.join(', ')} are separated. Open Side Panel to Proceed or Release.`
              );
            } else {
              notifyUser(
                `Seats Locked (${formatBdt(holdWithPrice.totalPaisa)})`,
                `Seats: ${holdWithPrice.seatIds.join(', ')} · Hold expires ${new Date(
                  holdWithPrice.expiresAt
                ).toLocaleTimeString()}`
              );
            }
            return;
          } else if (res.ok && res.checkoutNavigated) {
            await appendAudit(
              'warn',
              'SNIPER_DOM_FALLBACK',
              `DOM fallback launched: ${res.domFallbackReason ?? 'API fallback'}`
            );
            await stopSniper();
            notifyUser(
              'DOM Fallback Active',
              res.domFallbackReason ?? 'Switched to DOM seat map — complete checkout.'
            );
            return;
          } else if (!res.ok) {
            const errMsg = res.error ?? 'Seat lock failed.';
            await publishTelemetry({
              active: true,
              pollCount: nextCount,
              lastCheckedAt: checkedAt,
              lastStatus: `Lock error: ${errMsg}`,
            });
            await broadcastRuntimeError('Auto-Book Lock Failed', errMsg, 'sniper', true);
          }
        } finally {
          await releaseExecutionLease();
        }
      }
    }

    await publishTelemetry({
      active: true,
      pollCount: nextCount,
      lastCheckedAt: checkedAt,
      lastStatus: match ? 'Show open, waiting for seats...' : 'Waiting for showtime drop...',
    });

    clearBurstTimer();
    const burstActive =
      prefs.burstMode && (!prefs.burstUntilMs || Date.now() < prefs.burstUntilMs);
    const baseMs = burstActive ? 2000 : 10_000;
    const jitter = Math.floor(Math.random() * 400);
    burstTimerId = setTimeout(() => {
      void runSniperTick();
    }, baseMs + jitter);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Drop Watcher poll failed.';
    const stored = await chrome.storage.session.get([SNIPER_STATE_KEY, SNIPER_TELEMETRY_KEY]);
    const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
    const prevTel = stored[SNIPER_TELEMETRY_KEY] as SniperTelemetry | undefined;
    await publishTelemetry({
      active: Boolean(prefs),
      pollCount: (prevTel?.pollCount ?? 0) + 1,
      lastCheckedAt: new Date().toLocaleTimeString('en-US', { hour12: false }),
      lastStatus: `Error: ${errMsg}`,
    });
    await broadcastRuntimeError('Drop Watcher Error', errMsg, 'sniper', false);
    const rateLimited = /\((429|502|503|504)\)/.test(errMsg);
    if (prefs) {
      clearBurstTimer();
      // 429/503: back off (350ms-1.5s jitter, grows with consecutive errors) so we don't get banned at T+0
      const attempt = Math.min(4, (prevTel?.pollCount ?? 0) % 5);
      const backoff = rateLimited
        ? Math.min(1500 * (attempt + 1), 6000) + Math.floor(Math.random() * 350)
        : prefs.burstMode
          ? 2500
          : 10_000;
      burstTimerId = setTimeout(() => {
        void runSniperTick();
      }, backoff);
    }
  } finally {
    sniperRunningTick = false;
  }
}

async function activateSniper(prefs: BookingPreferences): Promise<void> {
  await chrome.storage.session.set({
    [SNIPER_STATE_KEY]: prefs,
    [LAST_SNIPER_PREFS_KEY]: prefs,
  });
  await syncKeepAwake();
  await publishTelemetry({
    active: true,
    pollCount: 0,
    lastCheckedAt: new Date().toLocaleTimeString('en-US', { hour12: false }),
    lastStatus: 'Armed — scanning...',
  });
  await chrome.alarms.create(SNIPER_ALARM_NAME, {
    delayInMinutes: 0.5,
    periodInMinutes: 0.5,
  });
  void runSniperTick();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SNIPER_ALARM_NAME) {
    void runSniperTick();
    return;
  }

  if (alarm.name === ORDERS_ALARM_NAME) {
    void processStandingOrdersTick();
    return;
  }

  if (alarm.name === EARLY_PREWARM_ALARM_NAME) {
    void (async () => {
      const auth = await checkAuthDirect();
      if (!auth.authenticated) {
        await broadcastRuntimeError(
          'Drop in 5 minutes — Sign In now',
          'Session expired. Log in (solve Turnstile if shown) before the drop starts.',
          'auth',
          true
        );
        await triggerReauthFlow('Drop in 5 min & session expired — please Sign In!');
      } else {
        notifyUser('Drop in 5 minutes', 'Session is valid. Keep Chrome open.');
      }
    })();
    return;
  }

  if (alarm.name === PREWARM_ALARM_NAME) {
    void (async () => {
      const auth = await checkAuthDirect();
      if (!auth.authenticated) {
        await triggerReauthFlow('Drop in 30s & JWT session expired — Sign In immediately!');
      } else {
        notifyUser('Drop Pre-Warmed!', 'Session active & refreshed — millisecond launch timer armed.');
      }
      const res = await chrome.storage.local.get(SCHEDULE_STATE_KEY);
      const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
      if (!sched) return;
      const localLaunchAt = sched.targetEpochMs - (sched.serverOffsetMs ?? 0);
      const remainingMs = Math.max(0, localLaunchAt - Date.now());
      // T-10s warm-up: refresh token + prime API connection
      if (remainingMs > 11_000) {
        setTimeout(() => {
          void checkAuthDirect().catch(() => null);
          void fetchShows().catch(() => null);
        }, remainingMs - 10_000);
      }
      if (precisionLaunchTimerId !== null) clearTimeout(precisionLaunchTimerId);
      precisionLaunchTimerId = setTimeout(() => {
        precisionLaunchTimerId = null;
        void triggerScheduledLaunch();
      }, remainingMs);
    })();
    return;
  }

  if (alarm.name === LAUNCH_ALARM_NAME) {
    void triggerScheduledLaunch();
  }
});

async function enrichPaymentHandoff(base: PaymentHandoffState): Promise<PaymentHandoffState> {
  try {
    const { orders, activeHold } = await loadOrdersState();
    const matchedOrder =
      orders.find(
        (o) =>
          (base.lockTicketId && o.hold?.ticketId === base.lockTicketId) ||
          (activeHold && o.hold?.ticketId === activeHold.ticketId) ||
          o.status === 'held'
      ) ?? null;
    const hold = matchedOrder?.hold ?? activeHold;

    return {
      ...base,
      seatIds: base.seatIds?.length ? base.seatIds : hold?.seatIds,
      amountPaisa: base.amountPaisa || hold?.totalPaisa || undefined,
      seatCategory:
        base.seatCategory ?? (matchedOrder?.category && matchedOrder.category !== 'any' ? matchedOrder.category : undefined),
      movieTitle: base.movieTitle ?? matchedOrder?.label,
      venueName: base.venueName ?? matchedOrder?.venueId,
      hallName: base.hallName ?? matchedOrder?.hallFilter,
      format: base.format ?? (matchedOrder?.preferredFormat && matchedOrder.preferredFormat !== 'any' ? matchedOrder.preferredFormat : undefined),
      showDate: base.showDate ?? matchedOrder?.date,
    };
  } catch {
    return base;
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url ?? tab.url ?? '';

  if (loginWatchTabs.has(tabId)) {
    if (
      changeInfo.status === 'complete' &&
      url.startsWith(`${SITE_BASE}/`) &&
      !url.startsWith(`${SITE_BASE}/login`)
    ) {
      loginWatchTabs.delete(tabId);
      void chrome.runtime.sendMessage({ type: 'LOGIN_COMPLETED' }).catch(() => {});
    }
  }

  if (url.startsWith('https://pay.sslcommerz.com/')) {
    const baseHandoff: PaymentHandoffState = {
      channel: 'sslcommerz',
      url,
      tabId,
      expiresAt: new Date(Date.now() + 3 * 60_000).toISOString(),
      status: 'Pending',
      updatedAt: Date.now(),
    };
    void enrichPaymentHandoff(baseHandoff).then((handoff) => {
      void chrome.storage.session.set({ [PAYMENT_HANDOFF_KEY]: handoff });
      void chrome.runtime.sendMessage({ type: 'PAYMENT_HANDOFF_READY', payload: handoff }).catch(() => {});
    });
    notifyUser('SSLCommerz Payment Ready!', 'Link captured in Side Panel — complete within 3 minutes.');
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    if (message?.type === 'RUN_READINESS_CHECK') {
    void (async () => {
      const items: { id: string; label: string; ok: boolean; detail: string }[] = [];
      const auth = await checkAuthDirect().catch(() => ({ authenticated: false }) as { authenticated: boolean; email?: string });
      items.push({
        id: 'session',
        label: 'Login session (JWT)',
        ok: Boolean(auth.authenticated),
        detail: auth.authenticated ? 'Session valid' : 'Not logged in — Sign In first',
      });
      const tabs = await chrome.tabs.query({
        url: [`${SITE_BASE}/*`, 'https://www.starcineplex.com/*'],
      });
      items.push({
        id: 'tab',
        label: 'starcineplex.com tab',
        ok: tabs.length > 0,
        detail: tabs.length > 0 ? 'Tab open' : 'No tab open — one will be opened on launch',
      });
      let scAlive = false;
      let autoInjected = false;
      if (tabs[0]?.id !== undefined) {
        scAlive = await chrome.tabs
          .sendMessage(tabs[0].id, { type: 'CHECK_AUTH' })
          .then(() => true)
          .catch(() => false);
        if (!scAlive) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tabs[0].id },
              files: ['content.js'],
            });
            await new Promise((r) => setTimeout(r, 180));
            scAlive = await chrome.tabs
              .sendMessage(tabs[0].id, { type: 'CHECK_AUTH' })
              .then(() => true)
              .catch(() => false);
            autoInjected = scAlive;
          } catch {
            scAlive = false;
          }
        }
      }
      items.push({
        id: 'content',
        label: 'Content script',
        ok: scAlive,
        detail: scAlive
          ? autoInjected
            ? 'Ready (auto-injected into open tab)'
            : 'Responding'
          : 'Not responding — refresh the site tab',
      });
      sendResponse({ ok: true, report: { ok: items.every((i) => i.ok), items } });
    })().catch((err) =>
      sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Readiness check failed.' })
    );
    return true;
  }

  if (message?.type === 'NOTIFY_USER' && message.payload) {
    const p = message.payload as { title?: string; message?: string };
    notifyUser(p.title ?? 'Star Cineplex Auto-Booker', p.message ?? '');
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'RUNTIME_ERROR' && message.payload) {
    const p = message.payload as {
      title?: string;
      message?: string;
      source?: string;
      notify?: boolean;
    };
    void appendAudit(
      'error',
      (p.source ?? 'CONTENT').toUpperCase(),
      `${p.title ?? 'Error'}: ${p.message ?? 'Unknown error'}`
    );
    if (p.notify) {
      notifyUser(p.title ?? 'Star Cineplex Error', p.message ?? 'Check Side Panel for details.');
    }
    return false;
  }

  return false;
  }

  if (message?.type === 'CHECK_AUTH') {
    void checkAuthDirect().then(sendResponse);
    return true;
  }

  if (message?.type === 'EXECUTE_BOOKING') {
    void (async () => {
      const { activeHold } = await loadOrdersState();
      if (activeHold && Date.parse(activeHold.expiresAt) > Date.now()) {
        sendResponse({
          ok: false,
          error: 'One active hold maximum: release existing locked seats first.',
        });
        return;
      }
      const res = await sendToCineplexTab<BookingExecutionResponse>(message);
      if (res.ok && res.hold) {
        await chrome.storage.local.set({ [ACTIVE_HOLD_KEY]: res.hold });
        await appendAudit(
          'success',
          'MANUAL_BOOK_HELD',
          `Locked ${res.hold.seatIds.join(', ')} (${formatBdt(res.hold.totalPaisa)}).`
        );
      }
      sendResponse(res);
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to reach starcineplex.com tab.',
      })
    );
    return true;
  }

  if (message?.type === 'RELEASE_HOLD') {
    void releaseHoldDirect(message.payload)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Release failed.',
        })
      );
    return true;
  }

  if (message?.type === 'PROCEED_TO_CHECKOUT') {
    void sendToCineplexTab(message)
      .then(sendResponse)
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to reach starcineplex.com tab.',
        })
      );
    return true;
  }

  if (message?.type === 'SWITCH_QR_TO_CARD') {
    void sendToCineplexTab(message)
      .then((res) => sendResponse(res))
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to reach starcineplex.com tab.',
        })
      );
    return true;
  }

  if (message?.type === 'FOCUS_SENDER_TAB') {
    if (sender.tab?.id !== undefined) {
      void chrome.tabs.update(sender.tab.id, { active: true }).catch(() => {});
      if (sender.tab.windowId !== undefined) {
        void chrome.windows.update(sender.tab.windowId, { focused: true }).catch(() => {});
      }
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'OPEN_OR_FOCUS_SITE') {
    void ensureCineplexTab(`${SITE_BASE}/showtimes`)
      .then((tab) => {
        if (tab.id !== undefined) {
          void chrome.tabs
            .sendMessage(tab.id, {
              type: 'SHOW_STATUS_HUD',
              payload: {
                mode: 'api',
                step: 'Auto-Booker Connected',
                detail: 'Side Panel active — ready to monitor & book.',
              },
            })
            .catch(() => {});
        }
        sendResponse({ ok: true, tabId: tab.id });
      })
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === 'DOM_HUD_EVENT' && message.payload) {
    const ev = message.payload as { mode: 'api' | 'dom'; step: string; detail: string };
    void appendAudit('info', ev.mode === 'dom' ? 'DOM_FALLBACK' : 'API_STEP', `${ev.step}: ${ev.detail}`);
    return false;
  }

  if (message?.type === 'GET_ORDERS_STATE') {
    void loadOrdersState()
      .then((state) =>
        sendResponse({
          ok: true,
          ...state,
          stats: computeDashboardStats(state.orders, state.globalPaused),
        })
      )
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === 'SAVE_STANDING_ORDER') {
    const incoming = message.payload as StandingOrder;
    void (async () => {
      const { orders } = await loadOrdersState();
      const idx = orders.findIndex((o) => o.id === incoming.id);
      const next =
        idx >= 0
          ? orders.map((o, i) => (i === idx ? { ...incoming, updatedAt: new Date().toISOString() } : o))
          : [incoming, ...orders];
      await chrome.storage.local.set({ [ORDERS_STORAGE_KEY]: next });
      await appendAudit(
        'info',
        idx >= 0 ? 'ORDER_UPDATED' : 'ORDER_CREATED',
        `${idx >= 0 ? 'Updated' : 'Created'} standing order "${incoming.label}" (${incoming.dryRun ? 'DRY-RUN' : 'LIVE'}).`,
        incoming.id
      );
      await ensureOrdersAlarm();
      await syncKeepAwake();
      sendResponse({ ok: true, orders: next });
    })();
    return true;
  }

  if (message?.type === 'SET_ORDER_STATUS') {
    const { orderId, status, reason } = message.payload as {
      orderId: string;
      status: OrderStatus;
      reason?: string;
    };
    void updateOrderInStorage(orderId, { status, statusReason: reason })
      .then(() => appendAudit('info', 'ORDER_STATUS', `Order set to ${status}.`, orderId))
      .then(() => loadOrdersState())
      .then((state) => sendResponse({ ok: true, ...state }));
    return true;
  }

  if (message?.type === 'DELETE_STANDING_ORDER') {
    const { orderId } = message.payload as { orderId: string };
    void loadOrdersState().then(async ({ orders }) => {
      const next = orders.filter((o) => o.id !== orderId);
      await chrome.storage.local.set({ [ORDERS_STORAGE_KEY]: next });
      await appendAudit('info', 'ORDER_DELETED', 'Standing order deleted.', orderId);
      await syncKeepAwake();
      sendResponse({ ok: true, orders: next });
    });
    return true;
  }

  if (message?.type === 'SET_GLOBAL_PAUSE') {
    const { paused } = message.payload as { paused: boolean };
    void chrome.storage.local
      .set({ [GLOBAL_PAUSE_KEY]: paused })
      .then(async () => {
        if (paused) await stopSniper();
        await syncKeepAwake();
        await appendAudit('warn', 'GLOBAL_PAUSE', paused ? 'Global Pause enabled.' : 'Global Pause resumed.');
        sendResponse({ ok: true, paused });
      });
    return true;
  }

  if (message?.type === 'RUN_ORDERS_NOW') {
    void processStandingOrdersTick().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === 'CONFIRM_OWNER_RECEIPT') {
    const { orderId, txnId } = (message.payload ?? {}) as { orderId?: string; txnId?: string };
    void handlePaymentStatusUpdate(txnId, 'Settled', orderId).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === 'CLEAR_AUDIT_HISTORY') {
    void chrome.storage.local.remove(AUDIT_STORAGE_KEY).then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === 'LOGOUT') {
    void performLogout().then(sendResponse);
    return true;
  }

  if (message?.type === 'QUICK_LOGIN') {
    void ensureCineplexTab(`${SITE_BASE}/login`)
      .then(async (tab) => {
        if (tab.id === undefined) {
          return { ok: false, error: 'Could not open login tab.' };
        }
        loginWatchTabs.add(tab.id);
        return (await chrome.tabs.sendMessage(tab.id, {
          type: 'FILL_LOGIN_FORM',
          payload: message.payload,
        })) as { ok: boolean; error?: string };
      })
      .catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : 'Quick login failed.',
      }))
      .then(sendResponse);
    return true;
  }

  if (message?.type === 'START_SNIPER') {
    const prefs = message.payload as BookingPreferences;
    void (async () => {
      const localState = await loadOrdersState();
      if (localState.activeHold && Date.parse(localState.activeHold.expiresAt) > Date.now()) {
        sendResponse({
          ok: false,
          error: `Seats ${localState.activeHold.seatIds.join(', ')} are currently locked. Release them first.`,
        });
        return;
      }
      await cancelSchedule();
      await activateSniper(prefs);
      sendResponse({ ok: true, active: true });
    })().catch((err) =>
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to start sniper.',
      })
    );
    return true;
  }

  if (message?.type === 'STOP_SNIPER') {
    void stopSniper()
      .then(() => sendResponse({ ok: true, active: false }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === 'GET_SNIPER_STATUS') {
    void chrome.storage.session
      .get([SNIPER_STATE_KEY, SNIPER_TELEMETRY_KEY])
      .then((res) => {
        const active = Boolean(res[SNIPER_STATE_KEY]);
        const telemetry = (res[SNIPER_TELEMETRY_KEY] as SniperTelemetry | undefined) ?? {
          active,
          pollCount: 0,
        };
        sendResponse({ ok: true, active, telemetry: { ...telemetry, active } });
      })
      .catch(() => sendResponse({ ok: false, active: false }));
    return true;
  }

  if (message?.type === 'SCHEDULE_DROP') {
    const {
      targetEpochMs,
      serverOffsetMs = 0,
      prewarmSeconds = 30,
      prefs,
    } = message.payload as ScheduledDropState;
    const localLaunchAt = targetEpochMs - serverOffsetMs;
    const now = Date.now();
    if (!Number.isFinite(localLaunchAt) || localLaunchAt <= now + 3000) {
      sendResponse({ ok: false, error: 'Pick a future launch time (at least 5s from now).' });
      return false;
    }
    const clampedPrewarm = Math.max(5, Math.min(300, Math.round(prewarmSeconds || 30)));
    const sched: ScheduledDropState = {
      targetEpochMs,
      serverOffsetMs,
      prewarmSeconds: clampedPrewarm,
      prefs,
    };
    void stopSniper()
      .then(() => chrome.storage.local.set({ [SCHEDULE_STATE_KEY]: sched }))
      .then(() => armScheduleAlarms(sched))
      .then(() => sendResponse({ ok: true, targetEpochMs }))
      .catch((err) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : 'Failed to schedule drop.',
        })
      );
    return true;
  }

  if (message?.type === 'CANCEL_SCHEDULE') {
    void cancelSchedule()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === 'GET_SCHEDULE_STATUS') {
    void chrome.storage.local
      .get(SCHEDULE_STATE_KEY)
      .then((res) => {
        const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
        sendResponse({ ok: true, targetEpochMs: sched?.targetEpochMs ?? null });
      })
      .catch(() => sendResponse({ ok: false, targetEpochMs: null }));
    return true;
  }

  if (message?.type === 'DOM_BOOKING_FAILED_RESUME_SNIPER') {
    const p = (message.payload ?? {}) as { showId?: string; reason?: string };
    void (async () => {
      if (p.showId) {
        temporarilySkippedShows.set(p.showId, Date.now() + 60_000);
      }
      const { activeHold } = await loadOrdersState();
      if (activeHold && Date.parse(activeHold.expiresAt) > Date.now()) return;
      const res = await chrome.storage.session.get(LAST_SNIPER_PREFS_KEY);
      const lastPrefs = res[LAST_SNIPER_PREFS_KEY] as BookingPreferences | undefined;
      if (lastPrefs) {
        await appendAudit(
          'warn',
          'DOM_FAILED_SNIPER_RESUMED',
          `DOM fallback failed (${p.reason ?? 'sold out'}) — skipping show for 60s and resuming Sniper for next show/branch.`
        );
        await activateSniper({
          ...lastPrefs,
          burstMode: true,
          burstUntilMs: Date.now() + 180_000,
        });
      }
    })();
    return false;
  }

  if (message?.type === 'EXTEND_ACTIVE_HOLD') {
    void (async () => {
      const { activeHold } = await loadOrdersState();
      if (!activeHold) {
        sendResponse({ ok: false, error: 'No active hold to extend.' });
        return;
      }
      const ok = await extendActiveHoldOnce(activeHold);
      sendResponse({ ok });
    })();
    return true;
  }

  if (message?.type === 'PAYMENT_HANDOFF_READY') {
    const baseHandoff: PaymentHandoffState = {
      ...(message.payload as PaymentHandoffState),
      tabId: sender.tab?.id ?? (message.payload as PaymentHandoffState).tabId,
    };
    void enrichPaymentHandoff(baseHandoff).then((handoff) => {
      void chrome.storage.session.set({ [PAYMENT_HANDOFF_KEY]: handoff });
      if (handoff.channel === 'banglaqr') {
        const seatSummary = handoff.seatIds?.length ? ` · Seats: ${handoff.seatIds.join(', ')}` : '';
        notifyUser(
          `Bangla QR Ready (${handoff.amountPaisa ? formatBdt(handoff.amountPaisa) : ''})`,
          `Scan QR in Side Panel to complete payment${seatSummary}.`
        );
      }
    });
    return false;
  }

  if (message?.type === 'PAYMENT_STATUS_UPDATE') {
    const update = message.payload as { txnId?: string; status: string };
    void handlePaymentStatusUpdate(update.txnId, update.status);
    return false;
  }

  if (message?.type === 'GET_PAYMENT_HANDOFF') {
    void chrome.storage.session
      .get(PAYMENT_HANDOFF_KEY)
      .then((res) => sendResponse({ ok: true, handoff: res[PAYMENT_HANDOFF_KEY] ?? null }))
      .catch(() => sendResponse({ ok: false, handoff: null }));
    return true;
  }

  if (message?.type === 'CLEAR_PAYMENT_HANDOFF') {
    void chrome.storage.session
      .remove(PAYMENT_HANDOFF_KEY)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === 'FOCUS_TAB') {
    const { tabId, url } = (message.payload ?? {}) as { tabId?: number; url?: string };
    void (async () => {
      if (tabId !== undefined) {
        const updated = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
        if (updated) {
          sendResponse({ ok: true });
          return;
        }
      }
      if (url) {
        await chrome.tabs.create({ url, active: true });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (message?.type === 'RUN_READINESS_CHECK') {
    void (async () => {
      const items: { id: string; label: string; ok: boolean; detail: string }[] = [];
      const auth = await checkAuthDirect().catch(() => ({ authenticated: false }) as { authenticated: boolean; email?: string });
      items.push({
        id: 'session',
        label: 'Login session (JWT)',
        ok: Boolean(auth.authenticated),
        detail: auth.authenticated ? 'Session valid' : 'Not logged in — Sign In first',
      });
      const tabs = await chrome.tabs.query({
        url: [`${SITE_BASE}/*`, 'https://www.starcineplex.com/*'],
      });
      items.push({
        id: 'tab',
        label: 'starcineplex.com tab',
        ok: tabs.length > 0,
        detail: tabs.length > 0 ? 'Tab open' : 'No tab open — one will be opened on launch',
      });
      let scAlive = false;
      let autoInjected = false;
      if (tabs[0]?.id !== undefined) {
        scAlive = await chrome.tabs
          .sendMessage(tabs[0].id, { type: 'CHECK_AUTH' })
          .then(() => true)
          .catch(() => false);
        if (!scAlive) {
          try {
            await chrome.scripting.executeScript({
              target: { tabId: tabs[0].id },
              files: ['content.js'],
            });
            await new Promise((r) => setTimeout(r, 180));
            scAlive = await chrome.tabs
              .sendMessage(tabs[0].id, { type: 'CHECK_AUTH' })
              .then(() => true)
              .catch(() => false);
            autoInjected = scAlive;
          } catch {
            scAlive = false;
          }
        }
      }
      items.push({
        id: 'content',
        label: 'Content script',
        ok: scAlive,
        detail: scAlive
          ? autoInjected
            ? 'Ready (auto-injected into open tab)'
            : 'Responding'
          : 'Not responding — refresh the site tab',
      });
      sendResponse({ ok: true, report: { ok: items.every((i) => i.ok), items } });
    })().catch((err) =>
      sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Readiness check failed.' })
    );
    return true;
  }

  if (message?.type === 'NOTIFY_USER' && message.payload) {
    const p = message.payload as { title?: string; message?: string };
    notifyUser(p.title ?? 'Star Cineplex Auto-Booker', p.message ?? '');
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === 'RUNTIME_ERROR' && message.payload) {
    const p = message.payload as {
      title?: string;
      message?: string;
      source?: string;
      notify?: boolean;
    };
    void appendAudit(
      'error',
      (p.source ?? 'CONTENT').toUpperCase(),
      `${p.title ?? 'Error'}: ${p.message ?? 'Unknown error'}`
    );
    if (p.notify) {
      notifyUser(p.title ?? 'Star Cineplex Error', p.message ?? 'Check Side Panel for details.');
    }
    return false;
  }

  return false;
});

// Start SSLCommerz intent polling automatically when SSLCommerz handoff is captured
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'session' && changes[PAYMENT_HANDOFF_KEY]?.newValue) {
    const handoff = changes[PAYMENT_HANDOFF_KEY].newValue as PaymentHandoffState;
    if (handoff.channel === 'sslcommerz' && handoff.txnId) {
      startSslCommerzIntentPoller(handoff.txnId);
    }
  }
});
