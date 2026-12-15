export const STAR_CINEPLEX_ORG_ID = '0ab00001-0000-0000-0000-000000000001';
export const API_BASE = 'https://api.kichole.com';
export const SITE_BASE = 'https://starcineplex.com';
export const MAX_SEATS_PER_BOOKING = 10;

export interface LocalizedText {
  en: string;
  bn?: string;
}

export interface Venue {
  id: string;
  ownerOrgId?: string;
  shortCode: string;
  slug: string;
  name: LocalizedText;
  cityName: string;
  type?: string;
  isActive?: boolean;
  cineplexbdLocationId?: number;
}

export interface Hall {
  id: string;
  venueId: string;
  name: LocalizedText;
  totalSeats?: number;
  capacity?: number;
  tier?: string;
  hallType?: string;
}

export interface Movie {
  id: string;
  title: LocalizedText;
  slug: string;
  posterUrl?: string;
  bannerUrl?: string;
  duration?: number;
  language?: string;
  genres?: string[];
  formats?: string[];
  certificate?: string;
  isNowShowing?: boolean;
  isUpcoming?: boolean;
}

export interface ShowPricing {
  category: string;
  price: number; // paisa (BDT * 100)
}

export interface Showtime {
  id: string;
  movieId: string;
  venueId: string;
  hallId: string;
  seatMapId?: string;
  date: string; // YYYY-MM-DD
  time: string; // HH:mm
  language?: string;
  format: string; // 2D, 3D, etc.
  status: string; // Selling, SoldOut, Closed, etc.
  totalSeats: number;
  availableSeats: number;
  holdDurationMinutes?: number;
  pricing: ShowPricing[];
  priceRange?: {
    minPaisa: number;
    maxPaisa: number;
  };
  effectiveOnlineSalesCutoffMinutes?: number;
}

export interface Seat {
  seatId: string;
  row: string;
  column: number;
  label: string;
  category: string;
  status: string; // Available, Locked, Booked
  lockedUntil?: string | null;
  onlineLocked?: boolean;
  width?: number;
  wheelchair?: boolean;
  onlineHold?: boolean;
}

export interface SeatMapOrientation {
  reverseRowOrder?: boolean;
  reverseColumnOrder?: boolean;
}

export interface SeatMapAisleLayout {
  aislesAreAuthoritative?: boolean;
  aisleAfterRows?: string[];
  aisleAfterColumns?: number[];
}

export interface SeatSectionBand {
  name: string;
  rows: string[];
}

export interface AvailabilityResponse {
  showId: string;
  totalSeats: number;
  availableSeats: number;
  lockedSeats: number;
  bookedSeats: number;
  seats: Seat[];
  orientation?: SeatMapOrientation;
  aisleLayout?: SeatMapAisleLayout;
  sectionBands?: SeatSectionBand[];
}

export type SeatZone = 'middle' | 'back' | 'front' | 'any';
export type PaymentMethod = 'sslcommerz-banglaqr' | 'sslcommerz';
export type TimeWindow = 'any' | 'morning' | 'afternoon' | 'evening' | 'custom';
export type ShowFormat = 'any' | '2D' | '3D';

export type OrderStatus =
  | 'active'
  | 'paused'
  | 'held'
  | 'confirmed_paid'
  | 'cancelled'
  | 'expired'
  | 'needs_review';

export interface StandingOrder {
  id: string;
  label: string;
  titleQuery: string;
  movieId: string;
  venueId: string;
  backupVenueIds: string[];
  date: string;
  timeWindow: TimeWindow;
  timeRangeStart?: string; // "HH:MM" 24h when timeWindow === 'custom'
  timeRangeEnd?: string; // "HH:MM" 24h when timeWindow === 'custom'
  preferredFormat: ShowFormat;
  hallFilter: string; // '' = any hall
  category: string;
  seatCount: number;
  zone: SeatZone;
  allowNonContiguous: boolean;
  fallbackToAnyCategory: boolean;
  cascadeFallback: boolean;
  maxTotalPaisa: number; // 0 = no cap
  paymentMethod: PaymentMethod;
  phone: string;
  autoClickPay: boolean;
  dryRun: boolean;
  forceDomMode?: boolean;
  status: OrderStatus;
  expiresAt?: string; // ISO timestamp
  statusReason?: string;
  ambiguityCandidates?: Array<{ id: string; title: string }>;
  hold?: ActiveHold;
  txnId?: string;
  lastAttemptKey?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warn' | 'error';
  orderId?: string;
  action: string;
  message: string;
}

export interface ExecutionLease {
  owner: string;
  orderId: string;
  idempotencyKey: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface OrderDashboardStats {
  active: number;
  paused: number;
  held: number;
  confirmedPaid: number;
  needsReview: number;
  expiredOrCancelled: number;
  globalPaused: boolean;
}

export interface BookingPreferences {
  venueId: string;
  backupVenueIds: string[];
  movieId: string;
  date: string;
  showId: string;
  preferredFormat: ShowFormat;
  timeWindow: TimeWindow;
  timeRangeStart?: string; // "HH:MM" 24h when timeWindow === 'custom'
  timeRangeEnd?: string; // "HH:MM" 24h when timeWindow === 'custom'
  hallFilter: string;
  category: string; // 'any' or exact category slug e.g. 'premium', 'semi-recliner'
  seatCount: number;
  zone: SeatZone;
  allowNonContiguous: boolean;
  maxTotalBdt: number;
  manualSeatIds: string[];
  secondarySeatIds?: string[];
  phone: string;
  paymentMethod: PaymentMethod;
  autoClickPay: boolean;
  sniperIntervalSec: number;
  fallbackToAnyCategory: boolean;
  cascadeFallback: boolean;
  autoSyncEnabled: boolean;
  scheduledLaunchAt: string; // datetime-local string or empty
  prewarmSeconds: number; // default 30s
  preFireLeadMs?: number; // default 350ms before SC server time
  burstMode: boolean;
  forceDomMode?: boolean;
  titleKeyword?: string; // upcoming-title fallback keyword
  formatPriority?: string[]; // ranked formats, e.g. ['IMAX','ATMOS','2D']
  dateMode?: 'exact' | 'any-open' | 'weekend';
  burstUntilMs?: number; // after this epoch, burst relaxes to 10s polling
}

export interface PaymentHandoffState {
  channel: 'banglaqr' | 'sslcommerz';
  url: string;
  txnId?: string;
  lockTicketId?: string;
  qrPayload?: string;
  amountPaisa?: number;
  expiresAt?: string;
  status?: string; // Pending, Settled, Failed, Expired
  tabId?: number;
  updatedAt: number;
  // Booking summary context shown alongside QR / payment link
  showId?: string;
  seatIds?: string[];
  seatCategory?: string;
  movieTitle?: string;
  venueName?: string;
  hallName?: string;
  format?: string;
  showDate?: string;
  showTime?: string;
  /** Human-readable notes when locked branch/hall/seats differed from user's preferred selection. */
  fallbackChanges?: string[];
}

export interface SniperTelemetry {
  active: boolean;
  pollCount: number;
  lastCheckedAt?: string;
  lastStatus?: string;
}

export interface ActiveHold {
  showId: string;
  ticketId: string;
  seatIds: string[];
  expiresAt: string;
  totalPaisa: number;
}

export interface ActivityLogEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

export interface SeatSelectionResult {
  seats: Seat[];
  seatIds: string[];
  totalPaisa: number;
  strategy:
    | 'manual'
    | 'contiguous-auto'
    | 'best-available-fallback'
    | 'category-fallback'
    | 'split-requires-confirmation';
  requiresConfirmation?: boolean;
  reason: string;
}

// Extension runtime messaging protocol (strictly validated)
export type ExtensionMessage =
  | { type: 'CHECK_AUTH' }
  | { type: 'LOGOUT' }
  | {
      type: 'QUICK_LOGIN';
      payload: {
        email: string;
        password: string;
      };
    }
  | {
      type: 'FILL_LOGIN_FORM';
      payload: {
        email: string;
        password: string;
      };
    }
  | { type: 'LOGIN_ALERT_TURNSTILE'; message: string }
  | { type: 'LOGIN_TURNSTILE_READY' }
  | { type: 'LOGIN_COMPLETED' }
  | {
      type: 'EXECUTE_BOOKING';
      payload: {
        showId: string;
        seatIds: string[];
        secondarySeatIds?: string[];
        phone: string;
        paymentMethod: PaymentMethod;
        autoClickPay: boolean;
        forceDomMode?: boolean;
        requireConfirmBeforeCheckout?: boolean;
        maxTotalPaisa?: number;
        retryOptions?: {
          count: number;
          category: string;
          zone: SeatZone;
          fallbackToAnyCategory: boolean;
          allowNonContiguous?: boolean;
          pricing: ShowPricing[];
        };
      };
    }
  | {
      type: 'RELEASE_HOLD';
      payload: {
        showId: string;
        ticketId: string;
        seatIds: string[];
      };
    }
  | {
      type: 'START_SNIPER';
      payload: BookingPreferences;
    }
  | { type: 'STOP_SNIPER' }
  | { type: 'GET_SNIPER_STATUS' }
  | {
      type: 'CONTENT_AUTO_FILL_CHECKOUT';
      payload: {
        phone: string;
        paymentMethod: PaymentMethod;
        autoClickPay: boolean;
      };
    }
  | {
      type: 'SCHEDULE_DROP';
      payload: {
        targetEpochMs: number;
        serverOffsetMs: number;
        prewarmSeconds: number;
        prefs: BookingPreferences;
      };
    }
  | { type: 'CANCEL_SCHEDULE' }
  | { type: 'GET_SCHEDULE_STATUS' }
  | { type: 'PAYMENT_HANDOFF_READY'; payload: PaymentHandoffState }
  | { type: 'PAYMENT_STATUS_UPDATE'; payload: { txnId?: string; status: string } }
  | { type: 'GET_PAYMENT_HANDOFF' }
  | { type: 'CLEAR_PAYMENT_HANDOFF' }
  | { type: 'FOCUS_TAB'; payload: { tabId?: number; url?: string } }
  | {
      type: 'SWITCH_QR_TO_CARD';
      payload: {
        txnId: string;
        lockTicketId?: string;
        phone?: string;
      };
    }
  | { type: 'SNIPER_TELEMETRY'; payload: SniperTelemetry }
  | { type: 'GET_ORDERS_STATE' }
  | { type: 'SAVE_STANDING_ORDER'; payload: StandingOrder }
  | { type: 'SET_ORDER_STATUS'; payload: { orderId: string; status: OrderStatus; reason?: string } }
  | { type: 'DELETE_STANDING_ORDER'; payload: { orderId: string } }
  | { type: 'SET_GLOBAL_PAUSE'; payload: { paused: boolean } }
  | { type: 'CONFIRM_OWNER_RECEIPT'; payload: { orderId?: string; txnId?: string } }
  | { type: 'CLEAR_AUDIT_HISTORY' }
  | { type: 'RUN_ORDERS_NOW' }
  | { type: 'OPEN_OR_FOCUS_SITE' }
  | {
      type: 'PROCEED_TO_CHECKOUT';
      payload: {
        phone: string;
        paymentMethod: PaymentMethod;
        autoClickPay: boolean;
      };
    }
  | {
      type: 'SPLIT_CONFIRM_REQUIRED';
      payload: {
        hold: ActiveHold;
        reason: string;
      };
    }
  | {
      type: 'DOM_HUD_EVENT';
      payload: {
        mode: 'api' | 'dom';
        step: string;
        detail: string;
      };
    }
  | { type: 'RUN_READINESS_CHECK' }
  | {
      type: 'RUNTIME_ERROR';
      payload: {
        title: string;
        message: string;
        source?: 'background' | 'content' | 'checkout' | 'sniper' | 'auth' | 'payment';
        notify?: boolean;
      };
    }
  | {
      type: 'NOTIFY_USER';
      payload: {
        title: string;
        message: string;
      };
    };

export interface ReadinessCheckItem {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface ReadinessReport {
  ok: boolean;
  items: ReadinessCheckItem[];
}

export interface AuthCheckResponse {
  ok: boolean;
  authenticated: boolean;
  email?: string;
  source?: string;
  error?: string;
}

export interface BookingExecutionResponse {
  ok: boolean;
  hold?: ActiveHold;
  checkoutNavigated?: boolean;
  domFallbackReason?: string;
  requiresConfirmation?: boolean;
  error?: string;
}
