import { describe, expect, it, vi } from 'vitest';
import { createHttpClient, type HttpClient, type HttpRequest } from '@xyteai/mcp/http/client.js';
import { XyteError } from '@xyteai/mcp/http/errors.js';
import { withDeadline } from '../src/tool-deadline.js';

const read = (): HttpRequest => ({
  method: 'GET',
  url: 'https://hub.example.test/core/v1/organization/devices',
  headers: {},
  endpointKey: 'organization.devices.getDevices'
});

/** An upstream that never answers on its own; it records the signal it was given. */
function hangingUpstream(): HttpClient & { signals: Array<AbortSignal | undefined> } {
  const signals: Array<AbortSignal | undefined> = [];
  return {
    signals,
    request: (request) => {
      signals.push(request.signal);
      return new Promise((_resolve, reject) => {
        request.signal?.addEventListener('abort', () => reject(new XyteError('timeout', 'cancelled')));
      });
    }
  };
}

describe('withDeadline', () => {
  it('answers a timeout at the deadline, then aborts the upstream request', async () => {
    const upstream = hangingUpstream();
    const startedAt = performance.now();
    const error = (await withDeadline(upstream, startedAt + 50)
      .request(read())
      .catch((e: unknown) => e)) as XyteError;

    expect(error).toBeInstanceOf(XyteError);
    expect(error.kind).toBe('timeout');
    expect(error.message).toBe('organization.devices.getDevices did not finish within the time limit.');
    expect(error.hints).toEqual(['Try again, or narrow the request (for example a filter or a smaller page).']);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(45);
    expect(upstream.signals[0]?.aborted).toBe(true);
  });

  it('tells a write that the change may have gone through', async () => {
    const error = (await withDeadline(hangingUpstream(), performance.now() + 10)
      .request({ ...read(), method: 'POST', endpointKey: 'organization.tickets.createTicket' })
      .catch((e: unknown) => e)) as XyteError;
    expect(error.hints).toEqual(['The change may have gone through. Read it back before you repeat it.']);
  });

  it('refuses at once, calling nothing, when no time is left', async () => {
    const upstream = { request: vi.fn() };
    const error = (await withDeadline(upstream, performance.now() - 1)
      .request(read())
      .catch((e: unknown) => e)) as XyteError;
    expect(error.kind).toBe('timeout');
    expect(upstream.request).not.toHaveBeenCalled();
  });

  it('passes an answer before the deadline through, leaving the request unaborted', async () => {
    let signal: AbortSignal | undefined;
    const upstream: HttpClient = {
      request: async (request) => {
        signal = request.signal;
        return { status: 200, statusText: 'OK', durationMs: 1, attempts: 1, data: { ok: true } };
      }
    };
    const response = await withDeadline(upstream, performance.now() + 1_000).request(read());
    expect(response.data).toEqual({ ok: true });
    expect(signal?.aborted).toBe(false);
  });

  // The hosted hub client waits for a token refresh before it sends; a refresh that lands
  // after the timeout answer must not lead to a request the caller no longer waits for.
  it('sends nothing to the hub after the deadline, even when a refresh it waited on lands later', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    const upstream = createHttpClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    let landRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => (landRefresh = resolve));
    let sent: Promise<unknown> | undefined;
    const waitsForRefresh: HttpClient = {
      request: async (request) => {
        await refresh;
        sent = upstream.request(request);
        return sent as ReturnType<HttpClient['request']>;
      }
    };

    const error = (await withDeadline(waitsForRefresh, performance.now() + 20)
      .request(read())
      .catch((e: unknown) => e)) as XyteError;
    expect(error.kind).toBe('timeout');

    landRefresh();
    await vi.waitFor(() => expect(sent).toBeDefined());
    await expect(sent).rejects.toThrow('was cancelled');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
