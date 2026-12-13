import { useEffect, useState } from 'react';
import { Save, Sliders } from 'lucide-react';
import type {
  AppSettings,
  DefaultBookingPreferences,
  PaymentMethod,
  SeatZone,
  Venue,
} from '@/shared/types';
import { ObscuraCard } from '../../components/ObscuraCard';
import { SessionTokenCard } from '../../components/SessionTokenCard';
import { TelegramConfigCard } from '../../components/TelegramConfigCard';

interface SettingsPageProps {
  settings: AppSettings | null;
  venues: Venue[];
  savingAuth: boolean;
  startingBrowserLogin?: boolean;
  savingDefaults: boolean;
  testingTelegram: boolean;
  onSaveSession: (payload: {
    kcSessionCookie?: string;
    manualAccessToken?: string;
    clearAuth?: boolean;
  }) => Promise<unknown>;
  onSaveBackupSession?: (payload: {
    backupKcSessionCookie?: string;
    clearBackupAuth?: boolean;
  }) => Promise<unknown>;
  onBrowserLogin?: () => Promise<unknown>;
  onSaveDefaults: (payload: Partial<DefaultBookingPreferences>) => Promise<unknown>;
  onTestTelegram: () => Promise<unknown>;
}

export function SettingsPage({
  settings,
  venues,
  savingAuth,
  startingBrowserLogin = false,
  savingDefaults,
  testingTelegram,
  onSaveSession,
  onSaveBackupSession,
  onBrowserLogin,
  onSaveDefaults,
  onTestTelegram,
}: SettingsPageProps) {
  const [venueId, setVenueId] = useState(settings?.defaults.venueId ?? '');
  const [backupVenueIds, setBackupVenueIds] = useState<string[]>(
    settings?.defaults.backupVenueIds ?? []
  );
  const [phone, setPhone] = useState(settings?.defaults.phone ?? '');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>(
    settings?.defaults.paymentMethod ?? 'sslcommerz-banglaqr'
  );
  const [seatCount, setSeatCount] = useState(settings?.defaults.seatCount ?? 2);
  const [zone, setZone] = useState<SeatZone>(settings?.defaults.zone ?? 'middle');
  const [autoSyncSec, setAutoSyncSec] = useState(settings?.defaults.autoSyncSec ?? 10);
  const [cascadeFallback, setCascadeFallback] = useState(
    settings?.defaults.cascadeFallback ?? true
  );
  const [fallbackToAnyCategory, setFallbackToAnyCategory] = useState(
    settings?.defaults.fallbackToAnyCategory ?? true
  );

  useEffect(() => {
    if (!settings?.defaults) return;
    setVenueId(settings.defaults.venueId);
    setBackupVenueIds(settings.defaults.backupVenueIds);
    setPhone(settings.defaults.phone);
    setPaymentMethod(settings.defaults.paymentMethod);
    setSeatCount(settings.defaults.seatCount);
    setZone(settings.defaults.zone);
    setAutoSyncSec(settings.defaults.autoSyncSec);
    setCascadeFallback(settings.defaults.cascadeFallback);
    setFallbackToAnyCategory(settings.defaults.fallbackToAnyCategory);
  }, [settings?.defaults]);

  const toggleBackupVenue = (id: string) => {
    setBackupVenueIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  return (
    <div className="mx-auto grid max-w-5xl grid-cols-1 gap-4 p-4 lg:grid-cols-2">
      <div className="space-y-4">
        <SessionTokenCard
          settings={settings}
          saving={savingAuth}
          startingBrowserLogin={startingBrowserLogin}
          onSave={onSaveSession}
          onSaveBackup={onSaveBackupSession}
          onBrowserLogin={onBrowserLogin}
        />
        <TelegramConfigCard
          settings={settings}
          testing={testingTelegram}
          onTest={onTestTelegram}
        />
        <ObscuraCard />
      </div>

      <section className="space-y-3 rounded-2xl border border-zinc-800/80 bg-zinc-900/75 p-4">
        <div className="flex items-center gap-2">
          <Sliders className="h-4 w-4 text-amber-400" />
          <h2 className="text-xs font-bold tracking-wide text-zinc-200 uppercase">
            Default Booking &amp; Live Sync Settings
          </h2>
        </div>

        <p className="text-[11px] text-zinc-400">
          Pre-configure your default branch, backup branches, phone, and live auto-sync behavior.
        </p>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="default-branch" className="text-xs font-medium text-zinc-300">
              Default Branch
            </label>
            <select
              id="default-branch"
              value={venueId}
              onChange={(e) => setVenueId(e.target.value)}
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
            >
              <option value="">Auto (BSC / First Available)</option>
              {venues.map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name?.en} ({v.shortCode})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="default-phone" className="text-xs font-medium text-zinc-300">
              Default BD Phone
            </label>
            <input
              id="default-phone"
              type="tel"
              placeholder="017XXXXXXXX"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
            />
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div className="space-y-1">
            <label htmlFor="default-seats" className="text-xs font-medium text-zinc-300">
              Default Seats
            </label>
            <input
              id="default-seats"
              type="number"
              min={1}
              max={10}
              value={seatCount}
              onChange={(e) => setSeatCount(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="default-zone" className="text-xs font-medium text-zinc-300">
              Default Zone
            </label>
            <select
              id="default-zone"
              value={zone}
              onChange={(e) => setZone(e.target.value as SeatZone)}
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
            >
              <option value="middle">Middle</option>
              <option value="back">Back</option>
              <option value="front">Front</option>
              <option value="any">Any</option>
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="default-sync-sec" className="text-xs font-medium text-zinc-300">
              Live Sync (s)
            </label>
            <input
              id="default-sync-sec"
              type="number"
              min={5}
              max={120}
              value={autoSyncSec}
              onChange={(e) =>
                setAutoSyncSec(Math.max(5, Math.min(120, Number(e.target.value) || 10)))
              }
              className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
            />
          </div>
        </div>

        <div className="space-y-1">
          <label htmlFor="default-payment" className="text-xs font-medium text-zinc-300">
            Default Payment Output
          </label>
          <select
            id="default-payment"
            value={paymentMethod}
            onChange={(e) => setPaymentMethod(e.target.value as PaymentMethod)}
            className="w-full rounded-xl border border-zinc-700/80 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 outline-none focus:border-amber-400"
          >
            <option value="sslcommerz-banglaqr">Bangla QR (bKash / Nagad)</option>
            <option value="sslcommerz">SSLCommerz Payment Link</option>
          </select>
        </div>

        <div className="space-y-1.5">
          <p className="text-xs font-medium text-zinc-300">
            Default Backup Branches (used if primary branch has no shows)
          </p>
          <div className="flex max-h-28 flex-wrap gap-1.5 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950 p-2">
            {venues.map((v) => {
              const checked = backupVenueIds.includes(v.id);
              return (
                <button
                  key={v.id}
                  type="button"
                  onClick={() => toggleBackupVenue(v.id)}
                  className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
                    checked
                      ? 'border-amber-400 bg-amber-400/15 text-amber-300'
                      : 'border-zinc-800 bg-zinc-900 text-zinc-400 hover:text-zinc-200'
                  }`}
                >
                  {v.shortCode} · {v.name?.en}
                </button>
              );
            })}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 text-[11px] text-zinc-300">
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={cascadeFallback}
              onChange={(e) => setCascadeFallback(e.target.checked)}
              className="accent-amber-400"
            />
            Cascade Fallback
          </label>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={fallbackToAnyCategory}
              onChange={(e) => setFallbackToAnyCategory(e.target.checked)}
              className="accent-amber-400"
            />
            Fallback to Any Category
          </label>
        </div>

        <button
          type="button"
          disabled={savingDefaults}
          onClick={() =>
            void onSaveDefaults({
              venueId,
              backupVenueIds,
              phone,
              paymentMethod,
              seatCount,
              zone,
              autoSyncSec,
              cascadeFallback,
              fallbackToAnyCategory,
            })
          }
          className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-400 px-3 py-2.5 text-xs font-bold text-zinc-950 transition hover:bg-amber-300 disabled:opacity-50"
        >
          <Save className="h-3.5 w-3.5" />
          {savingDefaults ? 'Saving Defaults...' : 'Save Default Settings'}
        </button>
      </section>
    </div>
  );
}
