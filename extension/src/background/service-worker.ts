import { fetchShowAvailability, fetchShows, isShowBookable } from '../lib/api';
import { selectOptimalSeats } from '../lib/seatSelector';
import {
  SITE_BASE,
  type BookingExecutionResponse,
  type BookingPreferences,
} from '../lib/types';
import { isTrustedExtensionSender, isWithinBudget } from '../lib/validators';

const SNIPER_ALARM_NAME = 'sc_sniper_poll';
const SNIPER_STATE_KEY = 'sc_sniper_active_prefs';

chrome.runtime.onInstalled.addListener(() => {
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

async function ensureCineplexTab(): Promise<chrome.tabs.Tab> {
  const existing = await chrome.tabs.query({ url: `${SITE_BASE}/*` });
  if (existing.length > 0 && existing[0].id !== undefined) {
    const tab = existing[0];
    await chrome.tabs.update(tab.id!, { active: true });
    return tab;
  }
  const created = await chrome.tabs.create({ url: `${SITE_BASE}/showtimes`, active: true });
  await new Promise<void>((resolve) => {
    const onUpdated = (tabId: number, info: chrome.tabs.TabChangeInfo) => {
      if (tabId === created.id && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }, 15_000);
  });
  return created;
}

async function sendToCineplexTab<T>(message: unknown): Promise<T> {
  const tab = await ensureCineplexTab();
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

async function runSniperTick(): Promise<void> {
  const stored = await chrome.storage.session.get(SNIPER_STATE_KEY);
  const prefs = stored[SNIPER_STATE_KEY] as BookingPreferences | undefined;
  if (!prefs) {
    await chrome.alarms.clear(SNIPER_ALARM_NAME);
    return;
  }

  try {
    const shows = await fetchShows({
      movieId: prefs.movieId || undefined,
      venueId: prefs.venueId || undefined,
    });

    const matchingShow = prefs.showId
      ? shows.find((s) => s.id === prefs.showId && isShowBookable(s))
      : shows.find(
          (s) =>
            (!prefs.date || s.date === prefs.date) &&
            isShowBookable(s) &&
            s.availableSeats >= prefs.seatCount
        );

    if (!matchingShow) return;

    const availability = await fetchShowAvailability(matchingShow.id);
    const selection = selectOptimalSeats({
      seats: availability.seats,
      pricing: matchingShow.pricing,
      count: prefs.seatCount,
      category: prefs.category,
      zone: prefs.zone,
      manualSeatIds: prefs.manualSeatIds,
    });

    if (!selection) return;

    const maxBudgetPaisa = Math.round(prefs.maxBudgetBdt * 100);
    if (!isWithinBudget(selection.totalPaisa, maxBudgetPaisa)) {
      notifyUser(
        'Sniper Paused — Over Budget',
        `Found ${selection.seatIds.join(', ')} (৳${selection.totalPaisa / 100}), exceeds ৳${prefs.maxBudgetBdt}.`
      );
      await stopSniper();
      return;
    }

    const res = await sendToCineplexTab<BookingExecutionResponse>({
      type: 'EXECUTE_BOOKING',
      payload: {
        showId: matchingShow.id,
        seatIds: selection.seatIds,
        phone: prefs.phone,
        paymentMethod: prefs.paymentMethod,
        maxBudgetPaisa,
        autoClickPay: prefs.autoClickPay,
      },
    });

    if (res.ok) {
      await stopSniper();
      notifyUser(
        'Seats Locked! Complete Payment',
        `Locked ${selection.seatIds.join(', ')} — redirected to checkout.`
      );
    }
  } catch {
    // Keep polling on transient network errors
  }
}

async function stopSniper(): Promise<void> {
  await chrome.alarms.clear(SNIPER_ALARM_NAME);
  await chrome.storage.session.remove(SNIPER_STATE_KEY);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SNIPER_ALARM_NAME) {
    void runSniperTick();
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

  if (message?.type === 'START_SNIPER') {
    const prefs = message.payload as BookingPreferences;
    const periodInMinutes = Math.max(0.25, (prefs.sniperIntervalSec || 15) / 60);
    void chrome.storage.session
      .set({ [SNIPER_STATE_KEY]: prefs })
      .then(() =>
        chrome.alarms.create(SNIPER_ALARM_NAME, {
          delayInMinutes: 0.05,
          periodInMinutes,
        })
      )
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

  return false;
});
