import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { computeRetryDelayMs, isNonIdempotentBookingOperation, isRetryableError, isRetryableHttpStatus, NetworkApiError, parseUpstreamErrorCode, } from './error-handler.js';
import { createRequestContext, defaultNetworkLogger, } from './request-interceptor.js';
import { applyResponseInterceptors } from './response-interceptor.js';
function resolveEnvProxyUrl(targetUrl) {
    const explicit = process.env.PROXY_URL?.trim();
    if (explicit)
        return explicit;
    const isHttps = targetUrl.toLowerCase().startsWith('https://');
    if (isHttps) {
        return (process.env.HTTPS_PROXY?.trim() ||
            process.env.https_proxy?.trim() ||
            process.env.HTTP_PROXY?.trim() ||
            process.env.http_proxy?.trim());
    }
    return process.env.HTTP_PROXY?.trim() || process.env.http_proxy?.trim();
}
function normalizeHeadersRecord(headers) {
    const out = {};
    if (!headers)
        return out;
    if (headers instanceof Headers) {
        headers.forEach((v, k) => {
            out[k] = v;
        });
    }
    else if (Array.isArray(headers)) {
        for (const [k, v] of headers) {
            out[k] = String(v);
        }
    }
    else {
        for (const [k, v] of Object.entries(headers)) {
            if (v !== undefined)
                out[k] = String(v);
        }
    }
    return out;
}
async function openTunnelSocket(proxy, targetHost, targetPort, signal) {
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    if (proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:') {
        const socksPort = Number(proxy.port) || 1080;
        const socket = net.connect({ host: proxy.hostname, port: socksPort });
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                socket.destroy();
                reject(new DOMException('The operation was aborted', 'AbortError'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            const cleanup = () => signal.removeEventListener('abort', onAbort);
            socket.once('error', (err) => {
                cleanup();
                reject(err);
            });
            socket.once('connect', () => {
                const hasAuth = Boolean(proxy.username || proxy.password);
                const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
                socket.write(greeting);
                let stage = 'greeting';
                socket.on('data', (chunk) => {
                    if (stage === 'greeting') {
                        if (chunk.length < 2 || chunk[0] !== 0x05) {
                            cleanup();
                            socket.destroy();
                            reject(new Error('Invalid SOCKS5 greeting response'));
                            return;
                        }
                        const method = chunk[1];
                        if (method === 0xff) {
                            cleanup();
                            socket.destroy();
                            reject(new Error('SOCKS5 proxy rejected authentication methods'));
                            return;
                        }
                        if (method === 0x02) {
                            stage = 'auth';
                            const user = Buffer.from(decodeURIComponent(proxy.username));
                            const pass = Buffer.from(decodeURIComponent(proxy.password));
                            const authBuf = Buffer.concat([
                                Buffer.from([0x01, user.length]),
                                user,
                                Buffer.from([pass.length]),
                                pass,
                            ]);
                            socket.write(authBuf);
                            return;
                        }
                        stage = 'connect';
                        const hostBuf = Buffer.from(targetHost);
                        const portBuf = Buffer.alloc(2);
                        portBuf.writeUInt16BE(targetPort, 0);
                        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
                        return;
                    }
                    if (stage === 'auth') {
                        if (chunk.length < 2 || chunk[1] !== 0x00) {
                            cleanup();
                            socket.destroy();
                            reject(new Error('SOCKS5 authentication failed'));
                            return;
                        }
                        stage = 'connect';
                        const hostBuf = Buffer.from(targetHost);
                        const portBuf = Buffer.alloc(2);
                        portBuf.writeUInt16BE(targetPort, 0);
                        socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]));
                        return;
                    }
                    if (stage === 'connect') {
                        if (chunk.length < 2 || chunk[1] !== 0x00) {
                            cleanup();
                            socket.destroy();
                            reject(new Error(`SOCKS5 CONNECT failed with code ${chunk[1] ?? 'unknown'}`));
                            return;
                        }
                        socket.removeAllListeners('data');
                        cleanup();
                        resolve(socket);
                    }
                });
            });
        });
    }
    // HTTP / HTTPS CONNECT tunnel
    return new Promise((resolve, reject) => {
        const headers = {
            Host: `${targetHost}:${targetPort}`,
        };
        if (proxy.username || proxy.password) {
            const creds = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
            headers['Proxy-Authorization'] = `Basic ${creds}`;
        }
        const reqFn = proxy.protocol === 'https:' ? https.request : http.request;
        const req = reqFn({
            host: proxy.hostname,
            port: proxyPort,
            method: 'CONNECT',
            path: `${targetHost}:${targetPort}`,
            headers,
            signal,
        });
        req.on('connect', (res, socket) => {
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
                resolve(socket);
            }
            else {
                socket.destroy();
                reject(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`));
            }
        });
        req.on('error', reject);
        req.end();
    });
}
async function fetchViaProxy(url, init, proxyUrl, signal) {
    const target = new URL(url);
    const proxy = new URL(proxyUrl);
    const isHttpsTarget = target.protocol === 'https:';
    const targetPort = Number(target.port) || (isHttpsTarget ? 443 : 80);
    const headers = normalizeHeadersRecord(init.headers);
    let bodyBuf;
    if (typeof init.body === 'string') {
        bodyBuf = Buffer.from(init.body, 'utf8');
    }
    else if (init.body instanceof Uint8Array) {
        bodyBuf = Buffer.from(init.body);
    }
    else if (init.body instanceof FormData) {
        const serialized = await new Response(init.body).arrayBuffer();
        bodyBuf = Buffer.from(serialized);
    }
    if (bodyBuf && !headers['Content-Length'] && !headers['content-length']) {
        headers['Content-Length'] = String(bodyBuf.byteLength);
    }
    const socket = await openTunnelSocket(proxy, target.hostname, targetPort, signal);
    const transportSocket = isHttpsTarget
        ? tls.connect({ socket, servername: target.hostname })
        : socket;
    return new Promise((resolve, reject) => {
        const req = (isHttpsTarget ? https : http).request({
            hostname: target.hostname,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: init.method ?? 'GET',
            headers,
            createConnection: () => transportSocket,
            signal,
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const outHeaders = new Headers();
                for (const [key, val] of Object.entries(res.headers)) {
                    if (Array.isArray(val)) {
                        for (const item of val)
                            outHeaders.append(key, item);
                    }
                    else if (val !== undefined) {
                        outHeaders.set(key, val);
                    }
                }
                const payload = Buffer.concat(chunks);
                resolve(new Response(payload, {
                    status: res.statusCode ?? 500,
                    statusText: res.statusMessage ?? '',
                    headers: outHeaders,
                }));
            });
        });
        req.on('error', reject);
        if (bodyBuf)
            req.write(bodyBuf);
        req.end();
    });
}
export class FetchClient {
    defaultTimeoutMs;
    defaultHeaders;
    proxyUrl;
    logger;
    fetchImpl;
    constructor(options = {}) {
        const envTimeout = Number(process.env.NETWORK_TIMEOUT_MS);
        this.defaultTimeoutMs =
            options.defaultTimeoutMs ?? (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 12_000);
        this.defaultHeaders = options.defaultHeaders ?? {};
        this.proxyUrl = options.proxyUrl;
        this.logger = options.logger ?? defaultNetworkLogger;
        this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    }
    async request(url, init = {}) {
        const method = (init.method ?? 'GET').toUpperCase();
        const isNonIdempotent = isNonIdempotentBookingOperation(url, method);
        const defaultMaxAttempts = isNonIdempotent || (!init.idempotent && method !== 'GET' && method !== 'HEAD') ? 1 : 3;
        const maxAttempts = isNonIdempotent ? 1 : (init.retries ?? defaultMaxAttempts);
        const timeoutMs = init.timeoutMs ?? this.defaultTimeoutMs;
        const effectiveProxy = init.proxyUrl ?? this.proxyUrl ?? resolveEnvProxyUrl(url);
        let lastErr;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), timeoutMs);
            const mergedHeaders = {
                ...this.defaultHeaders,
                ...normalizeHeadersRecord(init.headers),
            };
            const ctx = createRequestContext({
                url,
                method,
                attempt,
                headers: mergedHeaders,
                syncClock: init.syncClock,
                logger: this.logger,
            });
            try {
                const res = effectiveProxy
                    ? await fetchViaProxy(url, { ...init, headers: mergedHeaders }, effectiveProxy, controller.signal)
                    : await this.fetchImpl(url, {
                        ...init,
                        headers: mergedHeaders,
                        signal: controller.signal,
                    });
                applyResponseInterceptors(res, ctx);
                if (!res.ok && isRetryableHttpStatus(res.status) && attempt < maxAttempts) {
                    const text = await res.text().catch(() => '');
                    const code = parseUpstreamErrorCode(text);
                    lastErr = new NetworkApiError(`API ${res.status} (${new URL(url).pathname}): ${text.slice(0, 160)}`, res.status, code, new URL(url).pathname, true);
                    await new Promise((r) => setTimeout(r, computeRetryDelayMs(attempt)));
                    continue;
                }
                return res;
            }
            catch (err) {
                lastErr = err;
                ctx.logger({
                    timestamp: new Date().toISOString(),
                    phase: 'error',
                    requestId: ctx.requestId,
                    method: ctx.method,
                    url: ctx.redactedUrl,
                    durationMs: Math.max(0, Date.now() - ctx.startedAtMs),
                    attempt,
                    error: err instanceof Error ? err.message : String(err),
                });
                if (isRetryableError(err) && attempt < maxAttempts) {
                    await new Promise((r) => setTimeout(r, computeRetryDelayMs(attempt)));
                    continue;
                }
                throw err;
            }
            finally {
                clearTimeout(timer);
            }
        }
        throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? 'Network request failed'));
    }
}
export const defaultFetchClient = new FetchClient();
export function centralizedFetch(url, init) {
    return defaultFetchClient.request(url, init);
}
