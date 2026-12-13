import { SITE_BASE } from '../core/types.js';
import { NetworkApiError, parseUpstreamErrorCode, isRetryableHttpStatus } from './error-handler.js';
import { FetchClient, type FetchClientRequestInit } from './fetch-client.js';
import { extractSetCookie } from './response-interceptor.js';

export interface ApiJsonResponse<T> {
  data: T;
  affinityCookie?: string;
  status: number;
  headers: Headers;
}

export class ApiClient {
  constructor(
    private readonly fetchClient: FetchClient,
    private readonly defaultHeaders: Record<string, string> = {
      Accept: 'application/json',
      Origin: SITE_BASE,
      Referer: `${SITE_BASE}/`,
    }
  ) {}

  async requestRaw(url: string, init: FetchClientRequestInit = {}): Promise<Response> {
    return this.fetchClient.request(url, {
      ...init,
      headers: {
        ...this.defaultHeaders,
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  }

  async requestJson<T>(
    url: string,
    init: FetchClientRequestInit = {}
  ): Promise<ApiJsonResponse<T>> {
    const res = await this.requestRaw(url, {
      syncClock: true,
      ...init,
    });

    const affinityCookie = extractSetCookie(res, 'kichole_inv_aff');

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const errCode = parseUpstreamErrorCode(text);
      const pathname = (() => {
        try {
          return new URL(url).pathname;
        } catch {
          return url;
        }
      })();
      throw new NetworkApiError(
        `API ${res.status} (${pathname}): ${text.slice(0, 160)}`,
        res.status,
        errCode,
        pathname,
        isRetryableHttpStatus(res.status)
      );
    }

    const data = (await res.json()) as T;
    return {
      data,
      affinityCookie,
      status: res.status,
      headers: res.headers,
    };
  }
}

export const cineplexFetchClient = new FetchClient({
  defaultHeaders: {
    Accept: 'application/json',
    Origin: SITE_BASE,
    Referer: `${SITE_BASE}/`,
  },
});

export const cineplexApiClient = new ApiClient(cineplexFetchClient);
