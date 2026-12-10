import { Sparkles } from 'lucide-react';
import type { PaymentHandoff } from '@/shared/types';
import { PaymentHandoffCard } from './PaymentHandoffCard';

interface DualPaymentDeckProps {
  primaryHandoff?: PaymentHandoff;
  backupHandoff?: PaymentHandoff;
  backupStatusReason?: string;
  releasingAccount?: 'primary' | 'backup' | 'all' | null;
  switchingAccount?: 'primary' | 'backup' | null;
  relocking?: boolean;
  onSwitchToCard?: (taskId: string, account?: 'primary' | 'backup') => Promise<unknown>;
  onRelockNext?: (taskId: string) => Promise<unknown>;
  onReleaseHold?: (taskId: string, account?: 'primary' | 'backup') => Promise<unknown>;
  onDismiss?: () => void;
}

export function DualPaymentDeck({
  primaryHandoff,
  backupHandoff,
  backupStatusReason,
  releasingAccount = null,
  switchingAccount = null,
  relocking = false,
  onSwitchToCard,
  onRelockNext,
  onReleaseHold,
  onDismiss,
}: DualPaymentDeckProps) {
  if (!primaryHandoff && !backupHandoff) return null;

  const isDual = Boolean(primaryHandoff && backupHandoff);

  if (!isDual) {
    const single = primaryHandoff ?? backupHandoff!;
    return (
      <div className="space-y-2">
        {backupStatusReason && (
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/80 px-3 py-2 text-[11px] text-zinc-400">
            <span className="font-semibold text-amber-300">2nd Choice Backup Note:</span>{' '}
            {backupStatusReason}
          </div>
        )}
        <PaymentHandoffCard
          handoff={single}
          isDualMode={false}
          releasing={releasingAccount !== null}
          switchingToCard={switchingAccount !== null}
          relocking={relocking}
          onSwitchToCard={onSwitchToCard}
          onRelockNext={onRelockNext}
          onReleaseHold={onReleaseHold}
          onDismiss={onDismiss}
        />
      </div>
    );
  }

  return (
    <section
      data-testid="dual-payment-deck"
      className="animate-card-in space-y-3 rounded-2xl border border-amber-400/35 bg-zinc-950/90 p-3.5 shadow-xl"
    >
      {/* Shared Decision Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/90 px-3.5 py-2.5">
        <div className="flex items-start gap-2">
          <Sparkles className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <h2 className="text-xs font-bold text-white">
              2 Active Holds Locked — Compare &amp; Pay Either One
            </h2>
            <p className="text-[11px] text-zinc-400">
              As soon as one payment settles, the backend automatically releases the other hold (or
              release the unwanted one now).
            </p>
          </div>
        </div>

        {/* Mobile quick-jump anchor pills */}
        <div className="flex items-center gap-1.5 md:hidden">
          <a
            href="#dual-hold-primary"
            className="rounded-full border border-amber-400/40 bg-amber-400/15 px-2.5 py-1 font-mono text-[10px] font-bold text-amber-200"
          >
            1st: {primaryHandoff!.seatIds?.join(', ')}
          </a>
          <a
            href="#dual-hold-secondary"
            className="rounded-full border border-violet-400/40 bg-violet-500/15 px-2.5 py-1 font-mono text-[10px] font-bold text-violet-200"
          >
            2nd: {backupHandoff!.seatIds?.join(', ')}
          </a>
        </div>
      </div>

      {/* Side-by-Side Comparison Grid (2-col Desktop, 1-col Mobile) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <PaymentHandoffCard
          handoff={primaryHandoff!}
          variant="primary"
          isDualMode={true}
          releasing={releasingAccount === 'primary' || releasingAccount === 'all'}
          switchingToCard={switchingAccount === 'primary'}
          onSwitchToCard={onSwitchToCard}
          onReleaseHold={onReleaseHold}
        />
        <PaymentHandoffCard
          handoff={backupHandoff!}
          variant="secondary"
          isDualMode={true}
          releasing={releasingAccount === 'backup' || releasingAccount === 'all'}
          switchingToCard={switchingAccount === 'backup'}
          onSwitchToCard={onSwitchToCard}
          onReleaseHold={onReleaseHold}
        />
      </div>
    </section>
  );
}
