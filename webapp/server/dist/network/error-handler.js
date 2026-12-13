export class NetworkApiError extends Error {
    status;
    code;
    endpoint;
    retryable;
    constructor(message, status, code, endpoint, retryable = false) {
        super(message);
        this.status = status;
        this.code = code;
        this.endpoint = endpoint;
        this.retryable = retryable;
        this.name = 'NetworkApiError';
    }
}
export function parseUpstreamErrorCode(bodyText) {
    if (!bodyText)
        return undefined;
    try {
        const parsed = JSON.parse(bodyText);
        if (typeof parsed?.code === 'string' && parsed.code.trim()) {
            return parsed.code.trim();
        }
        if (typeof parsed?.errorCode === 'string' && parsed.errorCode.trim()) {
            return parsed.errorCode.trim();
        }
    }
    catch {
        // Ignore non-JSON error bodies
    }
    return undefined;
}
export function isRetryableHttpStatus(status) {
    return status === 429 || status >= 500;
}
export function isNonIdempotentBookingOperation(url, method) {
    const upperMethod = method.toUpperCase();
    if (upperMethod === 'GET' || upperMethod === 'HEAD' || upperMethod === 'OPTIONS') {
        return false;
    }
    const lowerUrl = url.toLowerCase();
    return (lowerUrl.includes('/lock-seats') ||
        lowerUrl.includes('/extend-hold') ||
        lowerUrl.includes('/release-seats') ||
        lowerUrl.includes('/checkout') ||
        lowerUrl.includes('/payments/') ||
        lowerUrl.includes('/cancel') ||
        lowerUrl.includes('/switch'));
}
export function isRetryableError(err) {
    if (err instanceof NetworkApiError) {
        return err.retryable || isRetryableHttpStatus(err.status);
    }
    if (err && typeof err === 'object' && 'status' in err) {
        const status = Number(err.status);
        if (Number.isFinite(status) && status > 0) {
            return isRetryableHttpStatus(status);
        }
    }
    // Network/timeout/abort errors are transient unless explicitly non-retryable
    return true;
}
export function computeRetryDelayMs(attempt, baseDelayMs = 300) {
    const jitter = Math.floor(Math.random() * 200);
    return baseDelayMs * Math.max(1, attempt) + jitter;
}
