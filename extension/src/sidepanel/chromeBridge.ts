import {
  SITE_BASE,
  type AuthCheckResponse,
  type BookingExecutionResponse,
  type BookingPreferences,
  type ExtensionMessage,
} from '../lib/types';

const PREFS_STORAGE_KEY = 'sc_autobooker_prefs_v1';

export function isExtensionContext(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
}

export async function sendExtensionMessage<T>(message: ExtensionMessage): Promise<T> {
  if (!isExtensionContext()) {
    throw new Error('Preview mode: load dist/ as an unpacked Chrome Extension to execute live locks.');
  }
  return (await chrome.runtime.sendMessage(message)) as T;
}

export async function checkAuthStatus(): Promise<AuthCheckResponse> {
  if (!isExtensionContext()) {
    return {
      ok: true,
      authenticated: false,
      error: 'Preview mode (no Chrome extension runtime)',
    };
  }
  return sendExtensionMessage<AuthCheckResponse>({ type: 'CHECK_AUTH' });
}

export async function triggerBooking(
  payload: Extract<ExtensionMessage, { type: 'EXECUTE_BOOKING' }>['payload']
): Promise<BookingExecutionResponse> {
  return sendExtensionMessage<BookingExecutionResponse>({
    type: 'EXECUTE_BOOKING',
    payload,
  });
}

export async function triggerReleaseHold(
  payload: Extract<ExtensionMessage, { type: 'RELEASE_HOLD' }>['payload']
): Promise<{ ok: boolean; error?: string }> {
  return sendExtensionMessage<{ ok: boolean; error?: string }>({
    type: 'RELEASE_HOLD',
    payload,
  });
}

export async function startSniper(
  prefs: BookingPreferences
): Promise<{ ok: boolean; active?: boolean; error?: string }> {
  return sendExtensionMessage({ type: 'START_SNIPER', payload: prefs });
}

export async function stopSniper(): Promise<{ ok: boolean; active?: boolean }> {
  return sendExtensionMessage({ type: 'STOP_SNIPER' });
}

export async function getSniperStatus(): Promise<{ ok: boolean; active: boolean }> {
  if (!isExtensionContext()) return { ok: true, active: false };
  return sendExtensionMessage({ type: 'GET_SNIPER_STATUS' });
}

export function openLoginTab(): void {
  const loginUrl = `${SITE_BASE}/login`;
  if (isExtensionContext() && chrome.tabs?.create) {
    void chrome.tabs.create({ url: loginUrl, active: true });
  } else {
    window.open(loginUrl, '_blank', 'noopener,noreferrer');
  }
}

export async function loadSavedPreferences(): Promise<Partial<BookingPreferences>> {
  try {
    if (isExtensionContext() && chrome.storage?.local) {
      const res = await chrome.storage.local.get(PREFS_STORAGE_KEY);
      return (res[PREFS_STORAGE_KEY] as Partial<BookingPreferences>) ?? {};
    }
    const raw = localStorage.getItem(PREFS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Partial<BookingPreferences>) : {};
  } catch {
    return {};
  }
}

export async function savePreferences(prefs: BookingPreferences): Promise<void> {
  try {
    // Only persist non-sensitive user preferences (never tokens or cookies)
    if (isExtensionContext() && chrome.storage?.local) {
      await chrome.storage.local.set({ [PREFS_STORAGE_KEY]: prefs });
    } else {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // Ignore storage quota errors
  }
}
