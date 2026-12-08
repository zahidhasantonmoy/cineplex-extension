/**
 * Zero-dependency Web Audio API alert chime & repeating Loud Alarm Loop
 * for seat locks, payment handoff (Bangla QR / SSLCommerz), and manual Turnstile attention.
 */
let activeAlarmTimer: ReturnType<typeof setInterval> | null = null;

export function playAlertChime(kind: 'attention' | 'success' = 'attention', loud = false): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    const ctx = new AudioCtx();
    const notes =
      kind === 'attention' ? [740, 987.77, 740, 987.77] : [587.33, 783.99, 1046.5, 1174.66];
    const peakGain = loud ? 0.38 : 0.18;
    const now = ctx.currentTime;

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = kind === 'attention' ? 'sawtooth' : 'triangle';
      osc.frequency.setValueAtTime(freq, now + idx * 0.15);

      gain.gain.setValueAtTime(0.001, now + idx * 0.15);
      gain.gain.exponentialRampToValueAtTime(peakGain, now + idx * 0.15 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.15 + 0.14);

      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.15);
      osc.stop(now + idx * 0.15 + 0.145);
    });

    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 1000);
  } catch {
    // Ignore autoplay or Web Audio restrictions
  }
}

export function stopAlarmLoop(): void {
  if (activeAlarmTimer !== null) {
    clearInterval(activeAlarmTimer);
    activeAlarmTimer = null;
  }
}

export function startAlarmLoop(
  kind: 'attention' | 'success' = 'success',
  intervalMs = 3000
): void {
  stopAlarmLoop();
  playAlertChime(kind, true);
  activeAlarmTimer = setInterval(() => {
    playAlertChime(kind, true);
  }, intervalMs);
}
