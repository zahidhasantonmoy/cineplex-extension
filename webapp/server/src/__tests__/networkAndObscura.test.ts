import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';
import type { Page } from 'playwright';
import { ObscuraBrowserSession } from '../browser/obscura.js';
import { ApiClient } from '../network/api-client.js';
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
});
