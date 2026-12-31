import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttpClient } from '../src/http/client.js';
import { XyteError, XyteHttpError } from '../src/http/errors.js';

const request = (method = 'GET') => ({
  method,
  url: 'https://hub.xyte.io/core/v1/organization/devices',
  headers: { Authorization: 'k' },
  endpointKey: 'organization.devices.getDevices'
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' }
  });
}

describe('createHttpClient', () => {
  it('returns parsed JSON with timing metadata', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const response = await client.request(request());
    expect(response.status).toBe(200);
    expect(response.data).toEqual({ ok: true });
    expect(response.attempts).toBe(1);
    expect(response.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('treats 204 as an empty body', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const response = await client.request(request());
    expect(response.data).toBeUndefined();
  });

  it('wraps a non-JSON body rather than throwing', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(new Response('plain words', { status: 200, headers: {} }));
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const response = await client.request(request());
    expect(response.data).toEqual({ raw: 'plain words' });
  });

  it('throws XyteHttpError on 4xx and does not retry', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(404, { error: 'nope' }));
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(client.request(request())).rejects.toBeInstanceOf(XyteHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('carries the status and the body of an HTTP error', async () => {
    const client = createHttpClient({
      fetchImpl: (async () => jsonResponse(404, { error: 'nope' })) as unknown as typeof fetch
    });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 404, body: { error: 'nope' } });
  });

  it("keeps a 401's WWW-Authenticate challenge on the error", async () => {
    const rejected = jsonResponse(401, { error: 'Not authorized' });
    rejected.headers.set('WWW-Authenticate', 'Bearer error="invalid_token"');
    const fetchImpl = vi.fn().mockResolvedValue(rejected);
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(client.request(request())).rejects.toMatchObject({
      status: 401,
      wwwAuthenticate: 'Bearer error="invalid_token"'
    });
  });

  it('retries a GET on 5xx and succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: 'busy' }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => undefined
    });

    const response = await client.request(request());
    expect(response.data).toEqual({ ok: true });
    expect(response.attempts).toBe(2);
  });

  it('never retries a POST, so a side effect cannot be duplicated', async () => {
    const fetchImpl = vi.fn().mockImplementation(() => jsonResponse(503, { error: 'busy' }));
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => undefined
    });

    await expect(client.request(request('POST'))).rejects.toBeInstanceOf(XyteHttpError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives up after the retry budget and reports the last error', async () => {
    // A fresh Response per call: a body can only be read once.
    const fetchImpl = vi.fn().mockImplementation(() => jsonResponse(500, { error: 'boom' }));
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      retryAttempts: 2,
      sleepImpl: async () => undefined
    });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteHttpError);
    expect((error as XyteHttpError).message).not.toContain('attempts,');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('classifies a network failure', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      retryAttempts: 0
    });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('network');
  });

  it('classifies a timeout when the request is aborted', async () => {
    const fetchImpl = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 10,
      retryAttempts: 0
    });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('timeout');
  });
});

/** vitest.config.ts allows 20 s; a reply that never settles should fail its test quickly. */
const STALL_LIMIT_MS = 1_000;
const noSleep = async (): Promise<void> => undefined;
const encoder = new TextEncoder();

type FetchStub = (url: string, init?: RequestInit) => Promise<Response>;

function clientWith(fetchImpl: FetchStub, options: { timeoutMs?: number; retryAttempts?: number } = {}) {
  return createHttpClient({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleepImpl: noSleep,
    ...options
  });
}

function streamResponse(status: number, body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

/** Headers and the first bytes arrive, then nothing. With a signal, aborting it errors the body, as undici does. */
function stalledResponse(status: number, signal?: AbortSignal | null): Response {
  return streamResponse(
    status,
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"ok":'));
        signal?.addEventListener('abort', () => controller.error(signal.reason));
      }
    })
  );
}

/** Headers arrive, then the connection drops while the body is read. */
function cutResponse(status: number): Response {
  return streamResponse(
    status,
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new TypeError('terminated'));
      }
    })
  );
}

/** A healthy body that arrives one chunk at a time. */
function slowResponse(chunks: string[], everyMs: number): Response {
  const pending = [...chunks];
  return streamResponse(
    200,
    new ReadableStream<Uint8Array>({
      async pull(controller) {
        await new Promise((resolve) => setTimeout(resolve, everyMs));
        const chunk = pending.shift();
        if (chunk === undefined) controller.close();
        else controller.enqueue(encoder.encode(chunk));
      }
    })
  );
}

/** No headers at all: settles only when the client aborts. */
const noAnswer: FetchStub = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => {
      reject(new DOMException('Aborted', 'AbortError'));
    });
  });

describe('createHttpClient when the reply body is lost', () => {
  it('times out when the headers arrive and the body stalls', { timeout: STALL_LIMIT_MS }, async () => {
    const client = clientWith(async (_url, init) => stalledResponse(200, init?.signal), {
      timeoutMs: 20,
      retryAttempts: 0
    });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('timeout');
  });

  it('times out even when the stalled body ignores the abort signal', { timeout: STALL_LIMIT_MS }, async () => {
    const client = clientWith(async () => stalledResponse(200), { timeoutMs: 20, retryAttempts: 0 });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('timeout');
    expect((error as XyteError).message).toBe(
      'Request to organization.devices.getDevices timed out after 20ms'
    );
  });

  it('times out when fetch ignores the signal and never answers', { timeout: STALL_LIMIT_MS }, async () => {
    const client = clientWith(() => new Promise<Response>(() => undefined), { timeoutMs: 20, retryAttempts: 0 });
    await expect(client.request(request())).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('says how many attempts were made and how long they took', { timeout: STALL_LIMIT_MS }, async () => {
    const error = await clientWith(noAnswer, { timeoutMs: 20 }).request(request()).catch((e: unknown) => e);
    const [, attempts, total] = /timed out after 20ms \((\d) attempts, (\d+)ms in total\)$/.exec(String(error)) ?? [];
    expect(attempts).toBe('3');
    // Timers may fire a hair early, so stay under 3 x 20.
    expect(Number(total)).toBeGreaterThanOrEqual(50);
  });

  it('measures the wait for a lost body, and every attempt of a retried read', { timeout: STALL_LIMIT_MS }, async () => {
    const write = await clientWith(async () => stalledResponse(200), { timeoutMs: 30 }).request(request('POST'));
    expect(write.bodyLost).toBe('timeout');
    expect(write.durationMs).toBeGreaterThanOrEqual(25);

    const fetchImpl = vi
      .fn<FetchStub>()
      .mockResolvedValueOnce(stalledResponse(200))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    const read = await clientWith(fetchImpl, { timeoutMs: 30 }).request(request());
    expect(read.attempts).toBe(2);
    expect(read.durationMs).toBeGreaterThanOrEqual(25);
  });

  it.each(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT'])(
    'says a write that failed with %s was not sent',
    async (code) => {
      const failure = new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
      const error = await clientWith(async () => Promise.reject(failure)).request(request('POST')).catch((e: unknown) => e);
      expect((error as XyteError).hints.join()).toContain('was not sent');
    }
  );

  it.each([
    ['ECONNRESET', { code: 'ECONNRESET' }],
    ['no cause', undefined]
  ])('does not claim a write was not sent after %s', async (_case, cause) => {
    const failure = new TypeError('fetch failed', { cause });
    const error = await clientWith(async () => Promise.reject(failure)).request(request('POST')).catch((e: unknown) => e);
    expect((error as XyteError).kind).toBe('network');
    expect((error as XyteError).hints).toEqual([]);
  });

  it('retries a GET whose body stalls, then reports the timeout', { timeout: STALL_LIMIT_MS }, async () => {
    const fetchImpl = vi.fn<FetchStub>(async (_url, init) => stalledResponse(200, init?.signal));
    const client = clientWith(fetchImpl, { timeoutMs: 20 });

    const error = await client.request(request()).catch((e: unknown) => e);
    expect((error as XyteError).kind).toBe('timeout');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('retries a GET cut mid-body and returns the healthy second reply', async () => {
    const fetchImpl = vi
      .fn<FetchStub>()
      .mockResolvedValueOnce(cutResponse(200))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const response = await clientWith(fetchImpl).request(request());
    expect(response.status).toBe(200);
    expect(response.data).toEqual({ ok: true });
    expect(response.attempts).toBe(2);
  });

  it('reports a network error naming the endpoint when every GET is cut mid-body', async () => {
    const fetchImpl = vi.fn<FetchStub>(async () => cutResponse(200));

    const error = await clientWith(fetchImpl).request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('network');
    expect((error as XyteError).message).toContain('organization.devices.getDevices');
    expect((error as XyteError).message).toMatch(/\(3 attempts, \d+ms in total\)$/);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each(['HEAD', 'OPTIONS'])('treats a %s cut mid-body as a failed read, not a landed write', async (method) => {
    const fetchImpl = vi.fn<FetchStub>(async () => cutResponse(200));

    const error = await clientWith(fetchImpl).request(request(method)).catch((e: unknown) => e);
    expect((error as XyteError).kind).toBe('network');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['GET', [[250], [500]]],
    ['PUT', []],
    ['DELETE', []]
  ])('waits longer before each repeat of a %s: %j', async (method, waits) => {
    const sleepImpl = vi.fn(noSleep);
    const client = createHttpClient({
      fetchImpl: (async () => jsonResponse(503, { error: 'busy' })) as unknown as typeof fetch,
      sleepImpl
    });

    await expect(client.request(request(method))).rejects.toBeInstanceOf(XyteHttpError);
    expect(sleepImpl.mock.calls).toEqual(waits);
  });

  // A 2xx means the write landed: repeating it could do it twice, and an error would hide it.
  it.each([
    ['POST', 201],
    ['PUT', 200],
    ['PATCH', 200],
    ['DELETE', 200]
  ])('resolves a %s answered %i whose body is cut, without repeating it', async (method, status) => {
    const fetchImpl = vi.fn<FetchStub>(async () => cutResponse(status));

    const response = await clientWith(fetchImpl).request(request(method));
    expect(response).toMatchObject({ status, attempts: 1, bodyLost: 'network' });
    expect(response.data).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['POST', 201],
    ['PUT', 200],
    ['PATCH', 200],
    ['DELETE', 200]
  ])(
    'resolves a %s answered %i whose body stalls, without repeating it',
    { timeout: STALL_LIMIT_MS },
    async (method, status) => {
      const fetchImpl = vi.fn<FetchStub>(async (_url, init) => stalledResponse(status, init?.signal));

      const response = await clientWith(fetchImpl, { timeoutMs: 20 }).request(request(method));
      expect(response).toMatchObject({ status, attempts: 1, bodyLost: 'timeout' });
      expect(response.data).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  );

  it('keeps the 404 when the error body is cut', async () => {
    const fetchImpl = vi.fn<FetchStub>(async () => cutResponse(404));

    const error = await clientWith(fetchImpl).request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteHttpError);
    expect((error as XyteHttpError).status).toBe(404);
    expect((error as XyteHttpError).body).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps the 503, and its retries, when the error body stalls on a GET', { timeout: STALL_LIMIT_MS }, async () => {
    const fetchImpl = vi.fn<FetchStub>(async (_url, init) => stalledResponse(503, init?.signal));

    const error = await clientWith(fetchImpl, { timeoutMs: 20 }).request(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteHttpError);
    expect((error as XyteHttpError).status).toBe(503);
    expect((error as XyteHttpError).body).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('keeps the 422 when the error body stalls on a POST', { timeout: STALL_LIMIT_MS }, async () => {
    const fetchImpl = vi.fn<FetchStub>(async (_url, init) => stalledResponse(422, init?.signal));

    const error = await clientWith(fetchImpl, { timeoutMs: 20 }).request(request('POST')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteHttpError);
    expect((error as XyteHttpError).status).toBe(422);
    expect((error as XyteHttpError).body).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('createHttpClient deadline', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('covers the body too: one still arriving at the deadline times out', { timeout: STALL_LIMIT_MS }, async () => {
    const chunks = ['[1', ',2', ',3', ',4', ',5', ',6', ',7', ',8', ',9', ']'];
    const client = clientWith(async () => slowResponse(chunks, 20), { timeoutMs: 60, retryAttempts: 0 });

    const outcome = await client.request(request()).catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(XyteError);
    expect((outcome as XyteError).kind).toBe('timeout');
  });

  it('returns a body that arrives in several chunks before the deadline', async () => {
    const client = clientWith(async () => slowResponse(['{"dev', 'ices":', '[1,2]}'], 5), { timeoutMs: 5_000 });

    const response = await client.request(request());
    expect(response.data).toEqual({ devices: [1, 2] });
    expect(response.attempts).toBe(1);
  });

  it.each([
    ['a success', 'GET', () => jsonResponse(200, { ok: true })],
    ['a read whose body is cut', 'GET', () => cutResponse(200)],
    ['a write whose body is cut', 'POST', () => cutResponse(201)],
    ['an HTTP error', 'GET', () => jsonResponse(404, { error: 'nope' })]
  ])('leaves no timer behind after %s', async (_case, method, respond) => {
    // A leftover timer would hold a stdio process open for up to the whole timeout.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const client = clientWith(async () => respond());

    await client.request(request(method)).catch(() => undefined);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('createHttpClient retry rule', () => {
  const failures: [string, string, FetchStub][] = [
    ['a network error', 'network', () => Promise.reject(new TypeError('fetch failed'))],
    ['a timeout with no headers', 'timeout', noAnswer],
    ['a 408', 'http', async () => new Response(null, { status: 408 })],
    ['a 503', 'http', async () => new Response(null, { status: 503 })]
  ];

  describe.each(failures)('after %s', (_name, kind, fail) => {
    // Had the first DELETE landed, a repeat would answer 404 and hide it.
    it.each(['PUT', 'DELETE'])('sends a %s once', { timeout: STALL_LIMIT_MS }, async (method) => {
      const fetchImpl = vi.fn(fail);
      const error = await clientWith(fetchImpl, { timeoutMs: 20 }).request(request(method)).catch((e: unknown) => e);
      expect((error as XyteError).kind).toBe(kind);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it.each(['GET', 'HEAD', 'OPTIONS'])('retries a %s', { timeout: STALL_LIMIT_MS }, async (method) => {
      const fetchImpl = vi.fn(fail);
      const error = await clientWith(fetchImpl, { timeoutMs: 20 }).request(request(method)).catch((e: unknown) => e);
      expect((error as XyteError).kind).toBe(kind);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    });
  });
});

// "terminated", and an abort tearing down the body, are undici behaviours a stub Response does not reproduce.
describe('createHttpClient over a real socket', () => {
  let server: Server | undefined;

  afterEach(async () => {
    const running = server;
    server = undefined;
    if (!running) return;
    await new Promise<void>((resolve) => {
      running.close(() => resolve());
      running.closeAllConnections();
    });
  });

  async function listen(listener: RequestListener): Promise<string> {
    const running = createServer(listener);
    server = running;
    await new Promise<void>((resolve) => running.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(running.address() as AddressInfo).port}/devices`;
  }

  const sendPartialBody: RequestListener = (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
    res.write('{"ok":');
  };

  it('times out when the server stalls mid-body', { timeout: STALL_LIMIT_MS }, async () => {
    const url = await listen(sendPartialBody);
    const client = createHttpClient({ timeoutMs: 200, retryAttempts: 0 });

    const error = await client.request({ ...request(), url }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('timeout');
  });

  it('closes the connection of an attempt that timed out', { timeout: STALL_LIMIT_MS }, async () => {
    let closed: Promise<void> | undefined;
    const url = await listen((req, res) => {
      closed = new Promise((resolve) => res.on('close', resolve));
      sendPartialBody(req, res);
    });
    const client = createHttpClient({ timeoutMs: 200, retryAttempts: 0 });

    await expect(client.request({ ...request(), url })).rejects.toMatchObject({ kind: 'timeout' });
    expect(closed).toBeDefined();
    await closed;
  });

  it('says the request was not sent when nothing listens on the port', async () => {
    const url = await listen(sendPartialBody);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;

    const error = await createHttpClient().request({ ...request('POST'), url }).catch((e: unknown) => e);
    expect((error as XyteError).kind).toBe('network');
    expect((error as XyteError).hints.join()).toContain('was not sent');
  });

  it('retries, then reports a network error, when the server drops the socket mid-body', async () => {
    let requests = 0;
    const url = await listen((req, res) => {
      requests += 1;
      sendPartialBody(req, res);
    });
    const client = createHttpClient({
      // Drop the socket only once the headers are in, so it is the body read that fails.
      fetchImpl: async (input, init) => {
        const response = await fetch(input, init);
        server?.closeAllConnections();
        return response;
      },
      retryAttempts: 1,
      sleepImpl: noSleep
    });

    const error = await client.request({ ...request(), url }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).kind).toBe('network');
    expect(requests).toBe(2);
  });
});

// The hosted server's per-call deadline aborts through request.signal; stdio never sets one.
describe('createHttpClient with a caller signal', () => {
  /** A fetch that answers only when its signal aborts. */
  const hangingFetch = () =>
    vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        })
    );

  it('sends nothing when the signal is already aborted', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(jsonResponse(200, { ok: true }));
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const error = await client.request({ ...request(), signal: AbortSignal.abort() }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).message).toBe('Request to organization.devices.getDevices was cancelled');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not retry after the caller aborts during the backoff', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn().mockImplementation(() => jsonResponse(503, { error: 'busy' }));
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => controller.abort()
    });

    await expect(client.request({ ...request(), signal: controller.signal })).rejects.toThrow('was cancelled');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('aborts the request in flight, says it was cancelled (not timed out), and does not retry', async () => {
    const controller = new AbortController();
    const fetchImpl = hangingFetch();
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => undefined
    });

    const pending = client.request({ ...request(), signal: controller.signal }).catch((e: unknown) => e);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    controller.abort();
    const error = (await pending) as XyteError;
    expect(error.message).toBe('Request to organization.devices.getDevices was cancelled');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('says cancelled when the caller aborts while the body is read', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = new ReadableStream({
        start(stream) {
          init?.signal?.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError')));
        }
      });
      setTimeout(() => controller.abort(), 5);
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const error = await client.request({ ...request(), signal: controller.signal }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(XyteError);
    expect((error as XyteError).message).toBe('Request to organization.devices.getDevices was cancelled');
  });

  // The answer came after the cancel: nobody waits for it, so it is the cancel that is reported.
  it('says cancelled, with no backoff and no retry, when a 503 lands after the caller aborted', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      controller.abort();
      return jsonResponse(503, { error: 'busy' });
    });
    const sleepImpl = vi.fn(async () => undefined);
    const client = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch, sleepImpl });

    await expect(client.request({ ...request(), signal: controller.signal })).rejects.toThrow(
      'Request to organization.devices.getDevices was cancelled'
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it('detaches the attempt listener after a synchronous fetch failure before the caller cancels', async () => {
    const controller = new AbortController();
    const client = createHttpClient({
      fetchImpl: () => { throw new TypeError('invalid header'); },
      sleepImpl: async () => controller.abort()
    });
    await expect(client.request({ ...request(), signal: controller.signal })).rejects.toThrow('was cancelled');
  });

  it('keeps a write accepted before the caller deadline and reports the lost body as a timeout', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      setTimeout(() => controller.abort(), 5);
      return stalledResponse(201);
    });
    const client = clientWith(fetchImpl);
    await expect(client.request({ ...request('POST'), signal: controller.signal })).resolves.toMatchObject({
      status: 201, bodyLost: 'timeout', attempts: 1
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stops a stalled body even if it ignores the hosted cancellation signal', { timeout: STALL_LIMIT_MS }, async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => {
      setTimeout(() => controller.abort(), 5);
      return stalledResponse(200);
    });
    const client = clientWith(fetchImpl);

    await expect(client.request({ ...request(), signal: controller.signal })).rejects.toThrow('was cancelled');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('still times out each attempt on its own timer', async () => {
    const fetchImpl = hangingFetch();
    const client = createHttpClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      timeoutMs: 10,
      retryAttempts: 0
    });

    const error = await client
      .request({ ...request(), signal: new AbortController().signal })
      .catch((e: unknown) => e);
    expect((error as XyteError).kind).toBe('timeout');
    expect((error as XyteError).message).toBe('Request to organization.devices.getDevices timed out after 10ms');
  });
});
