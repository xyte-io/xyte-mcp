import { describe, expect, it, vi } from 'vitest';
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

    await expect(client.request(request())).rejects.toBeInstanceOf(XyteHttpError);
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
