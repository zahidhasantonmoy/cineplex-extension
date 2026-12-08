import {
  SITE_BASE,
  type ActiveHold,
  type AuditEntry,
  type AuthCheckResponse,
  type BookingExecutionResponse,
  type BookingPreferences,
  type ExtensionMessage,
  type OrderDashboardStats,
  type OrderStatus,
  type PaymentHandoffState,
  type ReadinessReport,
  type SniperTelemetry,
  type StandingOrder,
} from '../lib/types';

const PREFS_STORAGE_KEY = 'sc_autobooker_prefs_v1';
const SESSION_CREDS_KEY = 'sc_autobooker_session_creds';
const LOCAL_CREDS_KEY = 'sc_autobooker_local_creds_v1';

export interface SavedCredentials {
  email: string;
  password: string;
  rememberLocally: boolean;
}

export function isExtensionContext(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
}

export async function sendExtensionMessage<T>(message: ExtensionMessage): Promise<T> {
  if (!isExtensionContext()) {
    throw new Error(
      'Preview mode: load dist/ as an unpacked Chrome Extension to execute live actions.'
    );
  }
  const res = (await chrome.runtime.sendMessage(message)) as T | undefined;
  if (res === undefined) {
    throw new Error(
      'Extension background did not respond. Click Reload (↻) in chrome://extensions and retry.'
    );
  }
  return res;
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

export async function triggerLogout(): Promise<{ ok: boolean; error?: string }> {
  return sendExtensionMessage<{ ok: boolean; error?: string }>({ type: 'LOGOUT' });
}

export async function triggerQuickLogin(creds: {
  email: string;
  password: string;
}): Promise<{ ok: boolean; error?: string }> {
  return sendExtensionMessage<{ ok: boolean; error?: string }>({
    type: 'QUICK_LOGIN',
    payload: creds,
  });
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

export async function runReadinessCheck(): Promise<{
  ok: boolean;
  report?: ReadinessReport;
  error?: string;
}> {
  return sendExtensionMessage({ type: 'RUN_READINESS_CHECK' });
}

export function notifyDesktopError(title: string, message: string): void {
  if (!isExtensionContext()) return;
  void sendExtensionMessage({
    type: 'NOTIFY_USER',
    payload: { title, message },
  }).catch(() => {});
}

export async function startSniper(
  prefs: BookingPreferences
): Promise<{ ok: boolean; active?: boolean; error?: string }> {
  return sendExtensionMessage({ type: 'START_SNIPER', payload: prefs });
}

export async function stopSniper(): Promise<{ ok: boolean; active?: boolean }> {
  return sendExtensionMessage({ type: 'STOP_SNIPER' });
}

export async function getSniperStatus(): Promise<{
  ok: boolean;
  active: boolean;
  telemetry?: SniperTelemetry;
}> {
  if (!isExtensionContext()) return { ok: true, active: false };
  return sendExtensionMessage({ type: 'GET_SNIPER_STATUS' });
}

export async function scheduleDrop(
  targetEpochMs: number,
  serverOffsetMs: number,
  prewarmSeconds: number,
  prefs: BookingPreferences
): Promise<{ ok: boolean; targetEpochMs?: number; error?: string }> {
  return sendExtensionMessage({
    type: 'SCHEDULE_DROP',
    payload: { targetEpochMs, serverOffsetMs, prewarmSeconds, prefs },
  });
}

export async function cancelScheduledDrop(): Promise<{ ok: boolean }> {
  return sendExtensionMessage({ type: 'CANCEL_SCHEDULE' });
}

export async function getScheduleStatus(): Promise<{
  ok: boolean;
  targetEpochMs: number | null;
}> {
  if (!isExtensionContext()) return { ok: true, targetEpochMs: null };
  return sendExtensionMessage({ type: 'GET_SCHEDULE_STATUS' });
}

export async function getPaymentHandoff(): Promise<{
  ok: boolean;
  handoff: PaymentHandoffState | null;
}> {
  if (!isExtensionContext()) return { ok: true, handoff: null };
  return sendExtensionMessage({ type: 'GET_PAYMENT_HANDOFF' });
}

export async function clearPaymentHandoff(): Promise<{ ok: boolean }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'CLEAR_PAYMENT_HANDOFF' });
}

export async function focusTab(tabId?: number, url?: string): Promise<void> {
  if (!isExtensionContext()) {
    if (url) window.open(url, '_blank', 'noopener,noreferrer');
    return;
  }
  await sendExtensionMessage({ type: 'FOCUS_TAB', payload: { tabId, url } });
}

export async function triggerSwitchQrToCard(payload: {
  txnId: string;
  lockTicketId?: string;
  phone?: string;
}): Promise<{ ok: boolean; error?: string }> {
  return sendExtensionMessage<{ ok: boolean; error?: string }>({
    type: 'SWITCH_QR_TO_CARD',
    payload,
  });
}

export async function getOrdersState(): Promise<{
  ok: boolean;
  orders: StandingOrder[];
  globalPaused: boolean;
  activeHold: ActiveHold | null;
  audit: AuditEntry[];
  stats?: OrderDashboardStats;
}> {
  if (!isExtensionContext()) {
    return { ok: true, orders: [], globalPaused: false, activeHold: null, audit: [] };
  }
  return sendExtensionMessage({ type: 'GET_ORDERS_STATE' });
}

export async function saveStandingOrder(
  order: StandingOrder
): Promise<{ ok: boolean; orders?: StandingOrder[] }> {
  if (!isExtensionContext()) return { ok: true, orders: [order] };
  return sendExtensionMessage({ type: 'SAVE_STANDING_ORDER', payload: order });
}

export async function setStandingOrderStatus(
  orderId: string,
  status: OrderStatus,
  reason?: string
): Promise<{ ok: boolean; orders?: StandingOrder[] }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'SET_ORDER_STATUS', payload: { orderId, status, reason } });
}

export async function deleteStandingOrder(
  orderId: string
): Promise<{ ok: boolean; orders?: StandingOrder[] }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'DELETE_STANDING_ORDER', payload: { orderId } });
}

export async function setGlobalPause(paused: boolean): Promise<{ ok: boolean; paused?: boolean }> {
  if (!isExtensionContext()) return { ok: true, paused };
  return sendExtensionMessage({ type: 'SET_GLOBAL_PAUSE', payload: { paused } });
}

export async function confirmOwnerReceipt(
  orderId?: string,
  txnId?: string
): Promise<{ ok: boolean }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'CONFIRM_OWNER_RECEIPT', payload: { orderId, txnId } });
}

export async function clearAuditHistory(): Promise<{ ok: boolean }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'CLEAR_AUDIT_HISTORY' });
}

export async function runOrdersNow(): Promise<{ ok: boolean }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'RUN_ORDERS_NOW' });
}

export async function openOrFocusSite(): Promise<{ ok: boolean }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'OPEN_OR_FOCUS_SITE' });
}

export async function proceedToCheckout(payload: {
  phone: string;
  paymentMethod: BookingPreferences['paymentMethod'];
  autoClickPay: boolean;
}): Promise<{ ok: boolean }> {
  if (!isExtensionContext()) return { ok: true };
  return sendExtensionMessage({ type: 'PROCEED_TO_CHECKOUT', payload });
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
    if (isExtensionContext() && chrome.storage?.local) {
      await chrome.storage.local.set({ [PREFS_STORAGE_KEY]: prefs });
    } else {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    }
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Loads Quick Login credentials: prefers chrome.storage.local if user opted in to Save,
 * otherwise falls back to session-only chrome.storage.session.
 */
export async function loadCredentials(): Promise<SavedCredentials> {
  try {
    if (isExtensionContext()) {
      if (chrome.storage?.local) {
        const localRes = await chrome.storage.local.get(LOCAL_CREDS_KEY);
        const saved = localRes[LOCAL_CREDS_KEY] as Partial<SavedCredentials> | undefined;
        if (saved?.email || saved?.password) {
          return {
            email: saved.email ?? '',
            password: saved.password ?? '',
            rememberLocally: true,
          };
        }
      }
      if (chrome.storage?.session) {
        const sessRes = await chrome.storage.session.get(SESSION_CREDS_KEY);
        const sess = sessRes[SESSION_CREDS_KEY] as Partial<SavedCredentials> | undefined;
        return {
          email: sess?.email ?? '',
          password: sess?.password ?? '',
          rememberLocally: false,
        };
      }
    }
    const rawLocal = localStorage.getItem(LOCAL_CREDS_KEY);
    if (rawLocal) {
      const parsed = JSON.parse(rawLocal) as Partial<SavedCredentials>;
      return {
        email: parsed.email ?? '',
        password: parsed.password ?? '',
        rememberLocally: true,
      };
    }
    const rawSess = sessionStorage.getItem(SESSION_CREDS_KEY);
    if (rawSess) {
      const parsed = JSON.parse(rawSess) as Partial<SavedCredentials>;
      return {
        email: parsed.email ?? '',
        password: parsed.password ?? '',
        rememberLocally: false,
      };
    }
  } catch {
    // Ignore storage errors
  }
  return { email: '', password: '', rememberLocally: false };
}

export async function saveCredentials(creds: SavedCredentials): Promise<void> {
  try {
    if (isExtensionContext()) {
      if (creds.rememberLocally) {
        await chrome.storage.local.set({ [LOCAL_CREDS_KEY]: creds });
        await chrome.storage.session.remove(SESSION_CREDS_KEY);
      } else {
        await chrome.storage.session.set({ [SESSION_CREDS_KEY]: creds });
        await chrome.storage.local.remove(LOCAL_CREDS_KEY);
      }
      return;
    }
    if (creds.rememberLocally) {
      localStorage.setItem(LOCAL_CREDS_KEY, JSON.stringify(creds));
      sessionStorage.removeItem(SESSION_CREDS_KEY);
    } else {
      sessionStorage.setItem(SESSION_CREDS_KEY, JSON.stringify(creds));
      localStorage.removeItem(LOCAL_CREDS_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export async function clearSavedCredentials(): Promise<void> {
  try {
    if (isExtensionContext()) {
      await chrome.storage.local.remove(LOCAL_CREDS_KEY);
      await chrome.storage.session.remove(SESSION_CREDS_KEY);
      return;
    }
    localStorage.removeItem(LOCAL_CREDS_KEY);
    sessionStorage.removeItem(SESSION_CREDS_KEY);
  } catch {
    // Ignore storage errors
  }
}
