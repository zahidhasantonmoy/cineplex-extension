export class NetworkApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly endpoint?: string,
    public readonly retryable = false
  ) {
    super(message);
    this.name = 'NetworkApiError';
  }
}

export function parseUpstreamErrorCode(bodyText: string): string | undefined {
  if (!bodyText) return undefined;
  try {
    const parsed = JSON.parse(bodyText) as { code?: unknown; errorCode?: unknown };
    if (typeof parsed?.code === 'string' && parsed.code.trim()) {
      return parsed.code.trim();
    }
    if (typeof parsed?.errorCode === 'string' && parsed.errorCode.trim()) {
      return parsed.errorCode.trim();
    }
  } catch {
    // Ignore non-JSON error bodies
  }
  return undefined;
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export function isNonIdempotentBookingOperation(url: string, method: string): boolean {
  const upperMethod = method.toUpperCase();
  if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
    return false;
  }
  const lowerUrl = url.toLowerCase();
  return (
    lowerUrl.includes('/lock-seats') ||
    lowerUrl.includes('/extend-hold') ||
    lowerUrl.includes('/release-seats') ||
    lowerUrl.includes('/checkout') ||
    lowerUrl.includes('/payments/') ||
    lowerUrl.includes('/cancel') ||
    lowerUrl.includes('/switch')
  );
}

export function isRetryableError(err: unknown): boolean {
  if (err instanceof NetworkApiError) {
    return err.retryable || isRetryableHttpStatus(err.status);
  }
  if (err && typeof err === 'object' && 'status' in err) {
    const status = Number((err as { status?: unknown }).status);
    if (Number.isFinite(status) && status > 0) {
      return isRetryableHttpStatus(status);
    }
  }
  // Network/timeout/abort errors are transient unless explicitly non-retryable
  return true;
}

export function computeRetryDelayMs(attempt: number, baseDelayMs = 300): number {
  const jitter = Math.floor(Math.random() * 200);
  return baseDelayMs * Math.max(1, attempt) + jitter;
}
