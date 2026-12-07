import {
  fetchShowAvailability,
  fetchShows,
  isShowBookable,
  matchesTimeWindow,
} from '../lib/api';
import { selectOptimalSeats } from '../lib/seatSelector';
import {
  SITE_BASE,
  type BookingExecutionResponse,
  type BookingPreferences,
} from '../lib/types';
import { isTrustedExtensionSender } from '../lib/validators';

const SNIPER_ALARM_NAME = 'sc_sniper_poll';
const PREWARM_ALARM_NAME = 'sc_drop_prewarm';
const LAUNCH_ALARM_NAME = 'sc_drop_launch';

const SNIPER_STATE_KEY = 'sc_sniper_active_prefs';
const SCHEDULE_STATE_KEY = 'sc_scheduled_drop';

const loginWatchTabs = new Set<number>();
let burstTimerId: ReturnType<typeof setTimeout> | null = null;
let sniperRunningTick = false;

interface ScheduledDropState {
  targetEpochMs: number;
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
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon-128.png',
    title,
    message,
    priority: 2,
  });
}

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

async function stopSniper(): Promise<void> {
  clearBurstTimer();
  await chrome.alarms.clear(SNIPER_ALARM_NAME);
  await chrome.storage.session.remove(SNIPER_STATE_KEY);
}

async function cancelSchedule(): Promise<void> {
  await chrome.alarms.clear(PREWARM_ALARM_NAME);
  await chrome.alarms.clear(LAUNCH_ALARM_NAME);
  await chrome.storage.session.remove(SCHEDULE_STATE_KEY);
}

async function runSniperTick(): Promise<void> {
  if (sniperRunningTick) return;
  sniperRunningTick = true;

  try {
    const stored = await chrome.storage.session.get(SNIPER_STATE_KEY);
    const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
    if (!prefs) {
      await stopSniper();
      return;
    }

    const shows = await fetchShows({
      movieId: prefs.movieId || undefined,
      venueId: prefs.venueId || undefined,
    });

    const matchingShow = prefs.showId
      ? shows.find((s) => s.id === prefs.showId && isShowBookable(s))
      : shows.find(
          (s) =>
            (!prefs.date || s.date === prefs.date) &&
            matchesTimeWindow(s.time, prefs.timeWindow ?? 'any') &&
            isShowBookable(s) &&
            s.availableSeats >= prefs.seatCount
        );

    if (matchingShow) {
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
            `Locked ${(res.hold?.seatIds ?? selection.seatIds).join(', ')} — redirected to checkout.`
          );
          return;
        }
      }
    }

    // If Burst Mode is enabled (2s high-traffic polling), schedule next rapid tick
    if (prefs.burstMode) {
      clearBurstTimer();
      const jitter = Math.floor(Math.random() * 400);
      burstTimerId = setTimeout(() => {
        void runSniperTick();
      }, 2000 + jitter);
    }
  } catch {
    // Keep polling on transient 429/5xx network errors during blockbuster drops
    const stored = await chrome.storage.session.get(SNIPER_STATE_KEY);
    const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
    if (prefs?.burstMode) {
      clearBurstTimer();
      burstTimerId = setTimeout(() => {
        void runSniperTick();
      }, 2500);
    }
  } finally {
    sniperRunningTick = false;
  }
}

async function activateSniper(prefs: BookingPreferences): Promise<void> {
  await chrome.storage.session.set({ [SNIPER_STATE_KEY]: prefs });
  // Keep-alive alarm (Chrome enforces minimum ~30s for alarms, while burstMode polls every 2s in-memory)
  const periodInMinutes = Math.max(0.5, (prefs.sniperIntervalSec || 15) / 60);
  await chrome.alarms.create(SNIPER_ALARM_NAME, {
    delayInMinutes: 0.5,
    periodInMinutes,
  });
  void runSniperTick();
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SNIPER_ALARM_NAME) {
    void runSniperTick();
    return;
  }

  if (alarm.name === PREWARM_ALARM_NAME) {
    // Pre-warm auth token 30s before scheduled drop so 0ms is wasted at T-0
    void sendToCineplexTab({ type: 'CHECK_AUTH' }).catch(() => {});
    notifyUser('Drop Launching in 30s', 'Session pre-warmed — Burst Sniper armed!');
    return;
  }

  if (alarm.name === LAUNCH_ALARM_NAME) {
    void chrome.storage.session.get(SCHEDULE_STATE_KEY).then(async (res) => {
      const sched = res[SCHEDULE_STATE_KEY] as ScheduledDropState | undefined;
      await cancelSchedule();
      if (!sched) return;
      notifyUser('Scheduled Drop Started!', 'High-Speed Burst Sniper (2s) is now hunting seats.');
      await activateSniper({ ...sched.prefs, burstMode: true });
    });
  }
});

// Detect post-login navigation away from /login and notify Side Panel to auto-sync
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!loginWatchTabs.has(tabId)) return;
  const url = changeInfo.url ?? tab.url ?? '';
  if (
    changeInfo.status === 'complete' &&
    url.startsWith(`${SITE_BASE}/`) &&
    !url.startsWith(`${SITE_BASE}/login`)
  ) {
    loginWatchTabs.delete(tabId);
    void chrome.runtime.sendMessage({ type: 'LOGIN_COMPLETED' }).catch(() => {});
  }
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isTrustedExtensionSender(sender, chrome.runtime.id)) {
    return false;
  }

  if (
    message?.type === 'CHECK_AUTH' ||
    message?.type === 'EXECUTE_BOOKING' ||
    message?.type === 'RELEASE_HOLD'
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
    void activateSniper(prefs)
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
      .get(SNIPER_STATE_KEY)
      .then((res) => sendResponse({ ok: true, active: Boolean(res[SNIPER_STATE_KEY]) }))
      .catch(() => sendResponse({ ok: false, active: false }));
    return true;
  }

  if (message?.type === 'SCHEDULE_DROP') {
    const { targetEpochMs, prefs } = message.payload as ScheduledDropState;
    const now = Date.now();
    if (!Number.isFinite(targetEpochMs) || targetEpochMs <= now + 3000) {
      sendResponse({ ok: false, error: 'Pick a future launch time (at least 5s from now).' });
      return false;
    }
    void chrome.storage.session
      .set({ [SCHEDULE_STATE_KEY]: { targetEpochMs, prefs } })
      .then(async () => {
        await chrome.alarms.clear(PREWARM_ALARM_NAME);
        await chrome.alarms.clear(LAUNCH_ALARM_NAME);
        const prewarmAt = targetEpochMs - 30_000;
        if (prewarmAt > now + 2000) {
          await chrome.alarms.create(PREWARM_ALARM_NAME, { when: prewarmAt });
        }
        await chrome.alarms.create(LAUNCH_ALARM_NAME, { when: targetEpochMs });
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

  return false;
});
