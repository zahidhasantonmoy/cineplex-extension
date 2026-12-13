import type { Page } from 'playwright';
import { ObscuraBrowserSession, type TurnstileWaitResult } from '../browser/obscura.js';

export type ChallengeKind = 'none' | 'managed' | 'interactive';

export interface ChallengeClassification {
  kind: ChallengeKind;
  hasResponseToken: boolean;
  expired: boolean;
}

export interface ChallengeHandleOptions {
  managedTimeoutMs?: number;
  humanTimeoutMs?: number;
  onHumanRequired?: (kind: ChallengeKind) => Promise<void> | void;
}

/**
 * Classifies whether a page currently shows no challenge, a non-interactive
 * Cloudflare JS interstitial ('managed'), or an interactive Turnstile/CAPTCHA widget.
 */
export async function classifyChallenge(page: Page): Promise<ChallengeClassification> {
  if (page.isClosed()) {
    return { kind: 'none', hasResponseToken: false, expired: false };
  }

  return page.evaluate(() => {
    const iframe = document.querySelector(
      'iframe[src*="challenges.cloudflare.com"], iframe[title*="Cloudflare" i], iframe[title*="Turnstile" i]'
    );
    const container = document.querySelector('.cf-turnstile, [data-sitekey]');
    const tokenInput = document.querySelector(
      'input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'
    ) as HTMLInputElement | HTMLTextAreaElement | null;

    const bodyText = (document.body?.innerText ?? '').toLowerCase();
    const titleText = (document.title ?? '').toLowerCase();
    const expired =
      bodyText.includes('verification expired') || bodyText.includes('challenge expired');

    const tokenValue = tokenInput?.value?.trim() ?? '';
    if (iframe || container || tokenInput) {
      return {
        kind: 'interactive' as const,
        hasResponseToken: tokenValue.length > 0,
        expired,
      };
    }

    const managedSignal =
      titleText.includes('just a moment') ||
      bodyText.includes('checking your browser') ||
      Boolean(document.querySelector('#challenge-running, #cf-wrapper, [src*="challenge-platform"]'));

    return {
      kind: managedSignal ? ('managed' as const) : ('none' as const),
      hasResponseToken: false,
      expired,
    };
  });
}

/**
 * Challenge Ladder:
 * 1. Managed JS interstitials are given a short window to clear via normal browser JS execution.
 * 2. Interactive challenges (Turnstile/CAPTCHA) NEVER auto-solve or bypass — they notify the user
 *    and wait up to a soft timeout (default 60s) for legitimate human verification.
 */
export async function handleChallengeLadder(
  page: Page,
  options: ChallengeHandleOptions = {}
): Promise<TurnstileWaitResult> {
  const managedTimeoutMs = options.managedTimeoutMs ?? 12_000;
  const humanTimeoutMs =
    options.humanTimeoutMs ?? Number(process.env.OBSCURA_CHALLENGE_TIMEOUT_MS ?? '60000');

  let state = await classifyChallenge(page).catch(() => ({
    kind: 'none' as const,
    hasResponseToken: false,
    expired: false,
  }));

  if (state.kind === 'managed') {
    const managedDeadline = Date.now() + managedTimeoutMs;
    while (Date.now() < managedDeadline && !page.isClosed()) {
      await page.waitForLoadState('networkidle', { timeout: 3_000 }).catch(() => null);
      state = await classifyChallenge(page).catch(() => ({
        kind: 'none' as const,
        hasResponseToken: false,
        expired: false,
      }));
      if (state.kind !== 'managed') break;
      await new Promise((r) => setTimeout(r, 500));
    }

    if (state.kind === 'none') {
      return {
        status: 'verified',
        detected: true,
        verifiedAt: new Date().toISOString(),
      };
    }
  }

  if (state.kind === 'interactive') {
    await options.onHumanRequired?.('interactive');
    const verifier = new ObscuraBrowserSession();
    return verifier.waitForTurnstileVerification(page, humanTimeoutMs, 1_500);
  }

  // Fallback check via Turnstile verifier in case widget mounts asynchronously
  const verifier = new ObscuraBrowserSession();
  return verifier.waitForTurnstileVerification(page, humanTimeoutMs, 3_000);
}
