import { randomUUID } from 'node:crypto';

export interface NetworkLogEntry {
  timestamp: string;
  phase: 'request' | 'response' | 'error';
  requestId: string;
  method: string;
  url: string;
  status?: number;
  durationMs?: number;
  attempt?: number;
  error?: string;
  headers?: Record<string, string>;
}

export type NetworkLogger = (entry: NetworkLogEntry) => void;

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'proxy-authorization',
  'x-api-key',
  'x-auth-token',
  'x-turnstile-token',
  'cf-turnstile-response',
]);

const SENSITIVE_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'accesstoken',
  'password',
  'secret',
  'apikey',
  'api_key',
  'key',
  'turnstile',
  'cf-turnstile-response',
  'cookie',
]);

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    // Redact Telegram bot token in path: /bot<token>/method
    parsed.pathname = parsed.pathname.replace(/\/bot[^/]+/i, '/bot[REDACTED]');
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/\/bot[^/]+/gi, '/bot[REDACTED]');
  }
}

export function redactHeaders(
  headers?: HeadersInit | Record<string, string>
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;

  const entries: Array<[string, string]> =
    headers instanceof Headers
      ? Array.from(headers.entries())
      : Array.isArray(headers)
        ? headers.map(([k, v]) => [k, String(v)])
        : Object.entries(headers).map(([k, v]) => [k, String(v)]);

  for (const [k, v] of entries) {
    if (SENSITIVE_HEADER_NAMES.has(k.toLowerCase())) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function redactBodyText(body: unknown): string | undefined {
  if (typeof body !== 'string' || !body.trim()) return undefined;
  return body
    .replace(
      /("(?:password|token|accessToken|kcSessionCookie|cookie|secret|turnstileToken|cf-turnstile-response|apiKey)"\s*:\s*)"[^"]*"/gi,
      '$1"[REDACTED]"'
    )
    .replace(/(__Host-kc_session=)[^;\s"']+/gi, '$1[REDACTED]');
}

export interface RequestContext {
  requestId: string;
  method: string;
  url: string;
  redactedUrl: string;
  startedAtMs: number;
  attempt: number;
  syncClock: boolean;
  logger: NetworkLogger;
}

export const defaultNetworkLogger: NetworkLogger = (entry) => {
  if (process.env.NETWORK_LOG_LEVEL === 'silent') return;
  if (process.env.NETWORK_LOG_LEVEL === 'debug' || entry.phase === 'error') {
    const summary = {
      ...entry,
      headers: entry.headers ? redactHeaders(entry.headers) : undefined,
    };
    const line = `[network] ${JSON.stringify(summary)}`;
    if (entry.phase === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }
  }
};

export function createRequestContext(params: {
  url: string;
  method: string;
  attempt: number;
  headers?: HeadersInit | Record<string, string>;
  syncClock?: boolean;
  logger?: NetworkLogger;
}): RequestContext {
  const ctx: RequestContext = {
    requestId: randomUUID().slice(0, 8),
    method: params.method.toUpperCase(),
    url: params.url,
    redactedUrl: redactUrl(params.url),
    startedAtMs: Date.now(),
    attempt: params.attempt,
    syncClock: params.syncClock ?? false,
    logger: params.logger ?? defaultNetworkLogger,
  };

  ctx.logger({
    timestamp: new Date().toISOString(),
    phase: 'request',
    requestId: ctx.requestId,
    method: ctx.method,
    url: ctx.redactedUrl,
    attempt: ctx.attempt,
    headers: redactHeaders(params.headers),
  });

  return ctx;
}
