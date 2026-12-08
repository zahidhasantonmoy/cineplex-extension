import { fetchShowAvailability, fetchShows } from '../lib/api';
import { selectOptimalSeats } from '../lib/seatSelector';
import { findBestShowtimeCascade } from '../lib/showMatcher';
import {
  SITE_BASE,
  type BookingExecutionResponse,
  type BookingPreferences,
  type PaymentHandoffState,
  type SniperTelemetry,
} from '../lib/types';
import { isTrustedExtensionSender } from '../lib/validators';

const SNIPER_ALARM_NAME = 'sc_sniper_poll';
const PREWARM_ALARM_NAME = 'sc_drop_prewarm';
const LAUNCH_ALARM_NAME = 'sc_drop_launch';

const SNIPER_STATE_KEY = 'sc_sniper_active_prefs';
const SNIPER_TELEMETRY_KEY = 'sc_sniper_telemetry';
const SCHEDULE_STATE_KEY = 'sc_scheduled_drop';
const PAYMENT_HANDOFF_KEY = 'sc_payment_handoff';

const loginWatchTabs = new Set<number>();
let burstTimerId: ReturnType<typeof setTimeout> | null = null;
let precisionLaunchTimerId: ReturnType<typeof setTimeout> | null = null;
let sniperRunningTick = false;

interface ScheduledDropState {
  targetEpochMs: number; // target time in Star Cineplex server epoch ms
  serverOffsetMs: number;
  prewarmSeconds: number;
  prefs: BookingPreferences;
}

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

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
    if (targetUrl && tab.url !== targetUrl) {
      await chrome.tabs.update(tab.id!, { url: targetUrl, active: true });
      await waitForTabComplete(tab.id!);
    } else {
      await chrome.tabs.update(tab.id!, { active: true });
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
  return (await chrome.tabs.sendMessage(tab.id, message)) as T;
}

function notifyUser(title: string, message: string): void {
  // Show Chrome OS desktop notification ONLY when Chrome is minimized or unfocused
  void chrome.windows
    .getLastFocused()
    .then((win) => {
      if (win?.focused && win.state !== 'minimized') {
        return; // Chrome is already open & focused — Side Panel alarm/banner handles it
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
    const res = await chrome.storage.session.get([SNIPER_STATE_KEY, SCHEDULE_STATE_KEY]);
    const shouldStayAwake = Boolean(res[SNIPER_STATE_KEY] || res[SCHEDULE_STATE_KEY]);
    if (shouldStayAwake) {
      chrome.power.requestKeepAwake('system');
    } else {
      chrome.power.releaseKeepAwake();
    }
  } catch {
    // Ignore power API errors in environments without power permission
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
  await chrome.alarms.clear(PREWARM_ALARM_NAME);
  await chrome.alarms.clear(LAUNCH_ALARM_NAME);
  await chrome.storage.session.remove(SCHEDULE_STATE_KEY);
  await syncKeepAwake();
}

async function triggerScheduledLaunch(): Promise<void> {
  const res = await chrome.storage.session.get(SCHEDULE_STATE_KEY);
  const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
  await cancelSchedule();
  if (!sched) return;
  notifyUser('Scheduled Drop Started!', 'High-Speed Burst Sniper (2s) is now hunting seats.');
  await activateSniper({ ...sched.prefs, burstMode: true });
}

async function runSniperTick(): Promise<void> {
  if (sniperRunningTick) return;
  sniperRunningTick = true;

  try {
    const stored = await chrome.storage.session.get([SNIPER_STATE_KEY, SNIPER_TELEMETRY_KEY]);
    const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
    const prevTelemetry = stored[SNIPER_TELEMETRY_KEY] as SniperTelemetry | undefined;

    if (!prefs) {
      await stopSniper();
      return;
    }

    const nextCount = (prevTelemetry?.pollCount ?? 0) + 1;
    const checkedAt = new Date().toLocaleTimeString('en-US', { hour12: false });

    // Fetch all shows for the movie (across primary & backup branches)
    const shows = await fetchShows({
      movieId: prefs.movieId || undefined,
    });

    const match = findBestShowtimeCascade({
      shows,
      movieId: prefs.movieId,
      primaryVenueId: prefs.venueId,
      backupVenueIds: prefs.backupVenueIds ?? [],
      preferredShowId: prefs.showId || undefined,
      preferredDate: prefs.date || undefined,
      preferredTimeWindow: prefs.timeWindow ?? 'any',
      preferredFormat: prefs.preferredFormat ?? 'any',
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
      });

      if (selection) {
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
            retryOptions: {
              count: prefs.seatCount,
              category: prefs.category,
              zone: prefs.zone,
              fallbackToAnyCategory: prefs.fallbackToAnyCategory ?? true,
              pricing: matchingShow.pricing,
            },
          },
        });

        if (res.ok) {
          await stopSniper();
          notifyUser(
            'Seats Locked! Complete Payment',
            `Locked ${(res.hold?.seatIds ?? selection.seatIds).join(', ')} (${match.reason}).`
          );
          return;
        }
      }
    }

    await publishTelemetry({
      active: true,
      pollCount: nextCount,
      lastCheckedAt: checkedAt,
      lastStatus: match ? 'Show open, waiting for seats...' : 'Waiting for showtime drop...',
    });

    // Poll every 2s in Burst Mode or every 10s in standard Upcoming Watch mode
    clearBurstTimer();
    const baseMs = prefs.burstMode ? 2000 : 10_000;
    const jitter = Math.floor(Math.random() * 400);
    burstTimerId = setTimeout(() => {
      void runSniperTick();
    }, baseMs + jitter);
  } catch {
    const stored = await chrome.storage.session.get(SNIPER_STATE_KEY);
    const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
    if (prefs) {
      clearBurstTimer();
      burstTimerId = setTimeout(() => {
        void runSniperTick();
      }, prefs.burstMode ? 2500 : 10_000);
    }
  } finally {
    sniperRunningTick = false;
  }
}

async function activateSniper(prefs: BookingPreferences): Promise<void> {
  await chrome.storage.session.set({ [SNIPER_STATE_KEY]: prefs });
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

  if (alarm.name === PREWARM_ALARM_NAME) {
    void checkAuthDirect().catch(() => {});
    void chrome.storage.session.get(SCHEDULE_STATE_KEY).then((res) => {
      const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
      if (!sched) return;
      // Arm a millisecond-accurate timer for exact server-time launch (eliminates alarm jitter)
      const localLaunchAt = sched.targetEpochMs - (sched.serverOffsetMs ?? 0);
      const remainingMs = Math.max(0, localLaunchAt - Date.now());
      if (precisionLaunchTimerId !== null) clearTimeout(precisionLaunchTimerId);
      precisionLaunchTimerId = setTimeout(() => {
        precisionLaunchTimerId = null;
        void triggerScheduledLaunch();
      }, remainingMs);
    });
    notifyUser('Drop Pre-Warmed!', 'Session refreshed — millisecond launch timer armed.');
    return;
  }

  if (alarm.name === LAUNCH_ALARM_NAME) {
    void triggerScheduledLaunch();
  }
});

// Watch tabs for:
// 1. Post-login navigation away from /login -> auto-sync Side Panel
// 2. Redirect to https://pay.sslcommerz.com/... -> capture Payment Link in Side Panel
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
    const handoff: PaymentHandoffState = {
      channel: 'sslcommerz',
      url,
      tabId,
      expiresAt: new Date(Date.now() + 3 * 60_000).toISOString(),
      status: 'Pending',
      updatedAt: Date.now(),
    };
    void chrome.storage.session.set({ [PAYMENT_HANDOFF_KEY]: handoff });
    void chrome.runtime.sendMessage({ type: 'PAYMENT_HANDOFF_READY', payload: handoff }).catch(() => {});
    notifyUser('SSLCommerz Payment Ready!', 'Link captured in Side Panel — complete within 3 minutes.');
  }
});

async function checkAuthDirect(): Promise<{
  ok: boolean;
  authenticated: boolean;
  email?: string;
  source?: string;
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

    // Run /api/auth/token and /api/auth/me in parallel directly from Service Worker (no tab needed!)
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

    return { ok: true, authenticated: true, email, source: tokenData.source };
  } catch {
    return { ok: true, authenticated: false };
  } finally {
    clearTimeout(timer);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

  if (message?.type === 'CHECK_AUTH') {
    void checkAuthDirect().then(sendResponse);
    return true;
  }

  if (
    message?.type === 'EXECUTE_BOOKING' ||
    message?.type === 'RELEASE_HOLD' ||
    message?.type === 'SWITCH_QR_TO_CARD'
  ) {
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
    void cancelSchedule()
      .then(() => activateSniper(prefs))
      .then(() => sendResponse({ ok: true, active: true }))
      .catch((err) =>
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
    void stopSniper()
      .then(() =>
        chrome.storage.session.set({
          [SCHEDULE_STATE_KEY]: {
            targetEpochMs,
            serverOffsetMs,
            prewarmSeconds: clampedPrewarm,
            prefs,
          },
        })
      )
      .then(async () => {
        if (precisionLaunchTimerId !== null) {
          clearTimeout(precisionLaunchTimerId);
          precisionLaunchTimerId = null;
        }
        await chrome.alarms.clear(PREWARM_ALARM_NAME);
        await chrome.alarms.clear(LAUNCH_ALARM_NAME);

        const prewarmAt = localLaunchAt - clampedPrewarm * 1000;
        if (prewarmAt > now + 2000) {
          await chrome.alarms.create(PREWARM_ALARM_NAME, { when: prewarmAt });
        } else {
          // Already inside prewarm window: refresh auth now & arm millisecond timer!
          void checkAuthDirect().catch(() => {});
          precisionLaunchTimerId = setTimeout(() => {
            precisionLaunchTimerId = null;
            void triggerScheduledLaunch();
          }, Math.max(0, localLaunchAt - Date.now()));
        }

        // Backup alarm in case SW sleeps
        await chrome.alarms.create(LAUNCH_ALARM_NAME, { when: localLaunchAt });
        await syncKeepAwake();
      })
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
    void chrome.storage.session
      .get(SCHEDULE_STATE_KEY)
      .then((res) => {
        const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
        sendResponse({ ok: true, targetEpochMs: sched?.targetEpochMs ?? null });
      })
      .catch(() => sendResponse({ ok: false, targetEpochMs: null }));
    return true;
  }

  if (message?.type === 'PAYMENT_HANDOFF_READY') {
    const handoff: PaymentHandoffState = {
      ...(message.payload as PaymentHandoffState),
      tabId: sender.tab?.id ?? (message.payload as PaymentHandoffState).tabId,
    };
    void chrome.storage.session.set({ [PAYMENT_HANDOFF_KEY]: handoff });
    if (handoff.channel === 'banglaqr') {
      notifyUser('Bangla QR Ready!', 'Scan the QR code in the Side Panel to complete payment.');
    }
    return false;
  }

  if (message?.type === 'PAYMENT_STATUS_UPDATE') {
    const update = message.payload as { txnId?: string; status: string };
    void chrome.storage.session.get(PAYMENT_HANDOFF_KEY).then((res) => {
      const current = res[PAYMENT_HANDOFF_KEY] as PaymentHandoffState | undefined;
      if (current) {
        void chrome.storage.session.set({
          [PAYMENT_HANDOFF_KEY]: { ...current, status: update.status, updatedAt: Date.now() },
        });
      }
    });
    if (update.status === 'Settled') {
      notifyUser('Ticket Confirmed!', 'Your Star Cineplex payment has settled.');
    }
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

  return false;
});
