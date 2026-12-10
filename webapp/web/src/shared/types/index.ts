export interface LocalizedText {
  en?: string;
  bn?: string;
}

export interface Venue {
  id: string;
  name: LocalizedText;
  shortCode: string;
  slug: string;
  isActive?: boolean;
}

export interface Hall {
  id: string;
  venueId: string;
  name: LocalizedText;
  hallType?: string;
  totalSeats?: number;
}

export interface Movie {
  id: string;
  title: LocalizedText;
  slug: string;
  duration?: number;
  language?: string;
  certificate?: string;
  posterUrl?: string;
  isNowShowing?: boolean;
  isUpcoming?: boolean;
  formats?: string[];
}

export interface ShowPricing {
  category: string;
  price: number;
}

export interface Showtime {
  id: string;
  movieId: string;
  venueId: string;
  hallId: string;
  date: string;
  time: string;
  format: string;
  status: string;
  totalSeats: number;
  availableSeats: number;
  pricing: ShowPricing[];
  effectiveOnlineSalesCutoffMinutes?: number;
}

export interface Seat {
  seatId: string;
  row: string;
  column: number;
  category: string;
  status: string;
  onlineLocked: boolean;
}

export interface AvailabilityResponse {
  showId: string;
  totalSeats: number;
  availableSeats: number;
  lockedSeats: number;
  bookedSeats: number;
  seats: Seat[];
}

export type SeatZone = 'middle' | 'back' | 'front' | 'any';
export type PaymentMethod = 'sslcommerz-banglaqr' | 'sslcommerz';
export type TimeWindow = 'any' | 'morning' | 'afternoon' | 'evening' | 'custom';
export type ShowFormat = 'any' | '2D' | '3D';
export type TaskStatus =
  | 'scheduled'
  | 'running'
  | 'held'
  | 'completed'
  | 'paused'
  | 'needs_auth'
  | 'failed'
  | 'cancelled';

export interface PaymentHandoff {
  channel: 'banglaqr' | 'sslcommerz';
  taskId?: string;
  ticketId?: string;
  txnId?: string;
  url: string;
  qrPayload?: string;
  qrDataUrl?: string;
  amountPaisa?: number;
  expiresAt?: string;
  status?: string;
  showId?: string;
  seatIds?: string[];
  movieTitle?: string;
  venueName?: string;
  showDate?: string;
  showTime?: string;
}

export interface BookingTask {
  id: string;
  label: string;
  venueId: string;
  backupVenueIds: string[];
  movieId: string;
  titleKeyword: string;
  date: string;
  dateMode: 'exact' | 'any-open' | 'weekend';
  timeWindow: TimeWindow;
  timeRangeStart: string;
  timeRangeEnd: string;
  preferredFormat: ShowFormat;
  formatPriority?: string[];
  hallFilter: string;
  category: string;
  seatCount: number;
  zone: SeatZone;
  manualSeatIds?: string[];
  allowNonContiguous: boolean;
  fallbackToAnyCategory: boolean;
  cascadeFallback: boolean;
  maxTotalPaisa: number;
  phone: string;
  paymentMethod: PaymentMethod;
  scheduledAt: string;
  preNotifySent: boolean;
  status: TaskStatus;
  statusReason: string;
  lastError?: string;
  handoff?: PaymentHandoff;
  createdAt: string;
  updatedAt: string;
}

export interface AuthSessionState {
  authenticated: boolean;
  mode: 'cookie' | 'bearer' | 'none';
  user?: {
    id?: string;
    email?: string;
    name?: string;
  };
  tokenExpiresAt?: string;
  lastCheckedAt?: string;
  error?: string;
}

export interface DefaultBookingPreferences {
  venueId: string;
  backupVenueIds: string[];
  phone: string;
  paymentMethod: PaymentMethod;
  seatCount: number;
  zone: SeatZone;
  cascadeFallback: boolean;
  fallbackToAnyCategory: boolean;
  autoSyncSec: number;
}

export interface AppErrorEvent {
  id: string;
  source: string;
  code: string;
  error: string;
  detail: string;
  timestamp: string;
}

export interface AppSettings {
  hasKcSessionCookie: boolean;
  hasManualAccessToken: boolean;
  telegramBotTokenMasked: string;
  telegramChatId: string;
  telegramConfigured: boolean;
  telegramFromEnv: boolean;
  auth: AuthSessionState;
  defaults: DefaultBookingPreferences;
}

export interface AuditLogEntry {
  id: string;
  taskId?: string;
  level: 'info' | 'success' | 'warn' | 'error';
  action: string;
  message: string;
  createdAt: string;
}
