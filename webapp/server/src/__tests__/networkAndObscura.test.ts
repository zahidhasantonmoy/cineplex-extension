import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import type { BrowserContext, Page } from 'playwright';
import { ObscuraBrowserSession } from '../browser/obscura.js';
import { AppDatabase } from '../db.js';
import {
  ApiClient,
  cineplexApiClient,
  getObscuraTransportMode,
  setBrowserTransportProvider,
  setExtraCookieProvider,
  setPrimaryFetchProvider,
} from '../network/api-client.js';
import { classifyChallenge, handleChallengeLadder } from '../services/challengeHandler.js';
import { ObscuraManager, type ManagedObscuraSession } from '../services/obscuraManager.js';
import {
  isNonIdempotentBookingOperation,
  NetworkApiError,
} from '../network/error-handler.js';
import { FetchClient } from '../network/fetch-client.js';
import {
  redactBodyText,
  redactHeaders,
  redactUrl,
  type NetworkLogEntry,
} from '../network/request-interceptor.js';
import { getKiCholeClock } from '../network/response-interceptor.js';

describe('Centralized Network Layer & Obscura Integration', () => {
  it('redacts sensitive tokens, cookies, passwords, and Telegram bot tokens in logs', () => {
    const safeUrl = redactUrl(
      'https://api.telegram.org/bot123456:ABC-DEF_secret/sendMessage?token=xyz&chat_id=99'
    );
    assert.ok(!safeUrl.includes('123456:ABC-DEF_secret'));
    assert.ok(!safeUrl.includes('xyz'));
    assert.ok(safeUrl.includes('/bot%5BREDACTED%5D/') || safeUrl.includes('/bot[REDACTED]/'));

    const safeHeaders = redactHeaders({
      Authorization: 'Bearer super-secret-jwt',
      Cookie: '__Host-kc_session=secret_cookie_val',
      Accept: 'application/json',
    });
    assert.equal(safeHeaders.Authorization, '[REDACTED]');
    assert.equal(safeHeaders.Cookie, '[REDACTED]');
    assert.equal(safeHeaders.Accept, 'application/json');

    const safeBody = redactBodyText(
      JSON.stringify({ password: 'my-password', cf_turnstile_response: 'tok', ok: true })
    );
    assert.ok(safeBody?.includes('[REDACTED]'));
    assert.ok(!safeBody?.includes('my-password'));
  });

  it('retries eligible GET 5xx requests and emits structured logs', async () => {
    let calls = 0;
    const logs: NetworkLogEntry[] = [];
    const client = new FetchClient({
      logger: (entry) => logs.push(entry),
      fetchImpl: async () => {
        calls += 1;
        if (calls < 2) {
          return new Response('upstream error', { status: 503 });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const res = await client.request('https://example.com/api/shows', { method: 'GET' });
    assert.equal(res.status, 200);
    assert.equal(calls, 2);
    assert.ok(logs.some((l) => l.phase === 'request'));
    assert.ok(logs.some((l) => l.phase === 'response' && l.status === 200));
  });

  it('never auto-retries non-idempotent booking operations', async () => {
    assert.equal(
      isNonIdempotentBookingOperation('https://api.kichole.com/inventory/api/shows/1/lock-seats', 'POST'),
      true
    );
    assert.equal(
      isNonIdempotentBookingOperation('https://starcineplex.com/checkout?lang=en', 'POST'),
      true
    );

    let calls = 0;
    const client = new FetchClient({
      logger: () => undefined,
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ code: 'HOLD_TURNSTILE_REQUIRED' }), { status: 500 });
      },
    });

    const res = await client.request('https://api.kichole.com/inventory/api/shows/1/lock-seats', {
      method: 'POST',
      retries: 3, // Even if caller passes retries, non-idempotent booking POST must not auto-retry
    });
    assert.equal(res.status, 500);
    assert.equal(calls, 1);
  });

  it('ApiClient parses structured errors, extracts affinity cookie, and syncs clock', async () => {
    const fetchClient = new FetchClient({
      logger: () => undefined,
      fetchImpl: async (url) => {
        if (String(url).includes('fail')) {
          return new Response(JSON.stringify({ code: 'HOLD_TURNSTILE_REQUIRED' }), { status: 400 });
        }
        return new Response(JSON.stringify({ items: [1, 2] }), {
          status: 200,
          headers: {
            Date: new Date().toUTCString(),
            'Set-Cookie': 'kichole_inv_aff=node-a; Path=/',
          },
        });
      },
    });

    const api = new ApiClient(fetchClient);
    const ok = await api.requestJson<{ items: number[] }>('https://api.kichole.com/catalog/api/venues');
    assert.deepEqual(ok.data.items, [1, 2]);
    assert.equal(ok.affinityCookie, 'kichole_inv_aff=node-a');
    assert.equal(getKiCholeClock().synced, true);

    await assert.rejects(
      () => api.requestJson('https://api.kichole.com/fail'),
      (err: unknown) => err instanceof NetworkApiError && err.code === 'HOLD_TURNSTILE_REQUIRED'
    );
  });

  it('routes HTTP requests through configured HTTP CONNECT proxy', async () => {
    const targetServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true }));
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    const targetAddr = targetServer.address() as net.AddressInfo;

    let connectCount = 0;
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectCount += 1;
      const [host, portStr] = (req.url ?? '').split(':');
      const serverSocket = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) serverSocket.write(head);
        serverSocket.pipe(clientSocket);
        clientSocket.pipe(serverSocket);
      });
      serverSocket.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyAddr = proxyServer.address() as net.AddressInfo;

    try {
      const client = new FetchClient({
        logger: () => undefined,
        proxyUrl: `http://127.0.0.1:${proxyAddr.port}`,
      });
      const res = await client.request(`http://127.0.0.1:${targetAddr.port}/ping`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as { proxied: boolean };
      assert.equal(body.proxied, true);
      assert.equal(connectCount, 1);
    } finally {
      proxyServer.close();
      targetServer.close();
    }
  });

  it('handles Turnstile detection, verification success, expiration, and closed page states', async () => {
    const session = new ObscuraBrowserSession();

    const makeMockPage = (states: Array<{ detected: boolean; hasResponseToken: boolean; expired: boolean }>, closed = false) => {
      let idx = 0;
      return {
        isClosed: () => closed,
        evaluate: async () => states[Math.min(idx++, states.length - 1)],
      } as unknown as Page;
    };

    const notPresent = await session.waitForTurnstileVerification(
      makeMockPage([{ detected: false, hasResponseToken: false, expired: false }]),
      1000
    );
    assert.equal(notPresent.status, 'not_present');

    const verified = await session.waitForTurnstileVerification(
      makeMockPage([
        { detected: true, hasResponseToken: false, expired: false },
        { detected: true, hasResponseToken: true, expired: false },
      ]),
      3000
    );
    assert.equal(verified.status, 'verified');
    assert.equal(verified.detected, true);

    const expired = await session.waitForTurnstileVerification(
      makeMockPage([
        { detected: true, hasResponseToken: false, expired: false },
        { detected: true, hasResponseToken: false, expired: true },
      ]),
      3000
    );
    assert.equal(expired.status, 'expired');

    const closedResult = await session.waitForTurnstileVerification(
      makeMockPage([{ detected: true, hasResponseToken: false, expired: false }], true),
      1000
    );
    assert.equal(closedResult.status, 'not_present');
  });

  it('ObscuraManager syncs envelope cookies and feeds extra cookie provider', async () => {
    const prevFlow = process.env.USE_OBSCURA_FLOW;
    process.env.USE_OBSCURA_FLOW = 'true';
    const tmpDir = `C:/Users/zahid/AppData/Local/Temp/obscura-mgr-test-${Date.now()}`;
    const db = new AppDatabase(tmpDir);
    db.updateSettings({ kcSessionCookie: 'stored-kc-cookie-1234567890' });

    const addedCookies: Array<{ name: string; value: string }> = [];
    const fakeContext = {
      addCookies: async (cookies: Array<{ name: string; value: string }>) => {
        addedCookies.push(...cookies);
      },
      newPage: async () => ({
        goto: async () => null,
        waitForLoadState: async () => null,
        close: async () => null,
      }),
    } as unknown as BrowserContext;

    const fakeSession: ManagedObscuraSession = {
      connect: async () => fakeContext,
      extractCookies: async () => [
        { name: '__Host-kc_session', value: 'fresh-kc-cookie-9999999999' },
        { name: 'cf_clearance', value: 'cf-val-123' },
        { name: 'kichole_inv_aff', value: 'node-b' },
      ],
      seedCookies: async (cookies: Array<{ name: string; value: string }>) => {
        addedCookies.push(...cookies.map((c) => ({ name: c.name, value: c.value })));
        return cookies.length;
      },
      waitForTurnstileVerification: async () => ({ status: 'verified', detected: true }),
      close: async () => undefined,
    };

    const manager = new ObscuraManager({
      db,
      sessionFactory: () => fakeSession,
      verifySession: async ({ kcSessionCookie }) => ({
        authState: {
          authenticated: Boolean(kcSessionCookie),
          mode: 'cookie',
          lastCheckedAt: new Date().toISOString(),
        },
        accessToken: 'jwt-ok',
      }),
    });

    try {
      await manager.getContext();
      assert.equal(addedCookies[0]?.name, '__Host-kc_session');
      assert.equal(addedCookies[0]?.value, 'stored-kc-cookie-1234567890');

      const sync = await manager.syncCookiesIntoSettings();
      assert.equal(sync.updatedKc, true);
      assert.equal(sync.cookieCount, 3);
      assert.equal(db.getSettings().kcSessionCookie, 'fresh-kc-cookie-9999999999');

      const extra = manager.getExtraCookieHeader();
      assert.ok(extra.includes('cf_clearance=cf-val-123'));
      assert.ok(extra.includes('kichole_inv_aff=node-b'));
      assert.ok(!extra.includes('__Host-kc_session'));
    } finally {
      await manager.close();
      db.close();
      if (prevFlow === undefined) delete process.env.USE_OBSCURA_FLOW;
      else process.env.USE_OBSCURA_FLOW = prevFlow;
    }
  });

  it('ApiClient browser-transport fallback triggers on 403 CF challenge for /api/auth/token, never for /lock-seats', async () => {
    let browserCalls = 0;
    setBrowserTransportProvider(() => async () => {
      browserCalls += 1;
      return {
        status: 200,
        ok: true,
        headers: { 'content-type': 'application/json' },
        text: JSON.stringify({ accessToken: 'from-browser' }),
      };
    });
    setExtraCookieProvider(() => 'cf_clearance=abc');

    try {
      const fetchClient = new FetchClient({
        logger: () => undefined,
        fetchImpl: async () => {
          return new Response('<html>Just a moment... cf-chl</html>', {
            status: 403,
            headers: { 'cf-mitigated': 'challenge' },
          });
        },
      });
      const api = new ApiClient(fetchClient);

      const authRes = await api.requestRaw('https://starcineplex.com/api/auth/token', {
        headers: { Cookie: '__Host-kc_session=xyz' },
      });
      assert.equal(authRes.status, 200);
      assert.equal(browserCalls, 1);

      const lockRes = await api.requestRaw(
        'https://api.kichole.com/inventory/api/shows/123/lock-seats',
        { method: 'POST', body: '{}' }
      );
      assert.equal(lockRes.status, 403);
      assert.equal(browserCalls, 1); // Never triggered on lock-seats
    } finally {
      setBrowserTransportProvider(null);
      setExtraCookieProvider(null);
    }
  });

  it('OBSCURA_TRANSPORT=primary routes cineplexApiClient via primaryFetchProvider and strips manual Cookie header', async () => {
    const prevTransport = process.env.OBSCURA_TRANSPORT;
    process.env.OBSCURA_TRANSPORT = 'primary';
    assert.equal(getObscuraTransportMode(), 'primary');

    let seenCookieHeader: string | undefined;
    let calls = 0;
    setPrimaryFetchProvider(async () => async (_input, init) => {
      calls += 1;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      seenCookieHeader = hdrs.Cookie ?? hdrs.cookie;
      return new Response(JSON.stringify({ ok: true }), { status: 400 });
    });

    try {
      const res = await cineplexApiClient.requestRaw('https://starcineplex.com/api/auth/me', {
        headers: { Cookie: '__Host-kc_session=should-be-stripped' },
      });
      assert.equal(calls, 1);
      // HTTP 400 is returned as-is (no fallback on HTTP errors)
      assert.equal(res.status, 400);
      assert.equal(seenCookieHeader, undefined);
    } finally {
      setPrimaryFetchProvider(null);
      if (prevTransport === undefined) delete process.env.OBSCURA_TRANSPORT;
      else process.env.OBSCURA_TRANSPORT = prevTransport;
    }
  });

  it('ChallengeHandler classifies managed vs interactive challenges and invokes human fallback', async () => {
    const managedPage = {
      isClosed: () => false,
      evaluate: async () => ({ kind: 'managed' as const, hasResponseToken: false, expired: false }),
    } as unknown as Page;
    assert.equal((await classifyChallenge(managedPage)).kind, 'managed');

    let humanNotified = false;
    let evalCount = 0;
    const interactivePage = {
      isClosed: () => false,
      evaluate: async () => {
        evalCount += 1;
        if (evalCount === 1) {
          return { kind: 'interactive' as const, hasResponseToken: false, expired: false };
        }
        return {
          detected: true,
          hasResponseToken: true,
          token: 'human-solved-tok',
          expired: false,
        };
      },
    } as unknown as Page;

    const result = await handleChallengeLadder(interactivePage, {
      humanTimeoutMs: 2_000,
      onHumanRequired: () => {
        humanNotified = true;
      },
    });
    assert.equal(humanNotified, true);
    assert.equal(result.status, 'verified');
    assert.equal(result.token, 'human-solved-tok');
  });
});
