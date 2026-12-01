import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createHubOAuth, HubUnreachableError } from '../src/oauth/hub-oauth.js';

function hubOAuth(hubUrl: string, fetchImpl?: typeof fetch) {
  return createHubOAuth({
    hubUrl,
    clientId: 'mcp-client',
    clientSecret: 'mcp-secret',
    redirectUri: 'https://mcp.example/oauth/callback',
    timeoutMs: 5_000,
    ...(fetchImpl ? { fetchImpl } : {})
  });
}

/** A system error as Node's net and undici raise it: a message plus a `code`. */
const systemError = (code: string) => Object.assign(new Error(code), { code });

/** undici's shape for a failed request: TypeError('fetch failed') with the cause. */
const fetchFailing = (cause?: unknown) =>
  (async () => {
    throw new TypeError('fetch failed', cause === undefined ? undefined : { cause });
  }) as unknown as typeof fetch;

const refreshError = (fetchImpl: typeof fetch) =>
  hubOAuth('https://hub.test', fetchImpl)
    .refresh('xort_1')
    .then(
      () => undefined,
      (rejection: unknown) => rejection
    );

describe('createHubOAuth: a request that never reached hub', () => {
  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'EHOSTUNREACH', 'ENETUNREACH'])(
    '%s before the request was sent is HubUnreachableError, naming the code',
    async (code) => {
      const error = await refreshError(fetchFailing(systemError(code)));
      expect(error).toBeInstanceOf(HubUnreachableError);
      expect(error).toMatchObject({ kind: 'network', code, message: `hub /oauth/token unreachable (${code})` });
      expect((error as HubUnreachableError).hints).toHaveLength(1);
    }
  );

  // Node 22 tries each address of a dual-stack host and reports every failed connect.
  it('an AggregateError of connect failures (refused, timed out) is HubUnreachableError', async () => {
    const cause = Object.assign(
      new AggregateError([systemError('ECONNREFUSED'), systemError('ETIMEDOUT')], ''),
      { code: 'ECONNREFUSED' }
    );
    const error = await refreshError(fetchFailing(cause));
    expect(error).toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network', code: 'ECONNREFUSED' });
  });

  it('an AggregateError holding any other error stays an unknown outcome', async () => {
    const cause = Object.assign(
      new AggregateError([systemError('ECONNREFUSED'), systemError('ECONNRESET')], ''),
      { code: 'ECONNREFUSED' }
    );
    const error = await refreshError(fetchFailing(cause));
    expect(error).not.toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network' });
  });

  // Each of these may come after hub received the refresh token.
  it.each([
    ['a top-level ETIMEDOUT', fetchFailing(systemError('ETIMEDOUT')), 'network'],
    ['a socket error after connect', fetchFailing(systemError('UND_ERR_SOCKET')), 'network'],
    ['a connection reset', fetchFailing(systemError('ECONNRESET')), 'network'],
    ['a fetch failure without a cause', fetchFailing(), 'network'],
    [
      'the request timeout',
      (async () => {
        throw new DOMException('slow', 'TimeoutError');
      }) as unknown as typeof fetch,
      'timeout'
    ]
  ])('%s is not HubUnreachableError', async (_name, fetchImpl, kind) => {
    const error = await refreshError(fetchImpl);
    expect(error).not.toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind });
  });

  // The real fetch, no fake: pins the error shape undici gives for a refused connect.
  it.each(['127.0.0.1', 'localhost'])('a real refused connect to %s is HubUnreachableError', async (host) => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const error = await hubOAuth(`http://${host}:${port}`)
      .refresh('xort_1')
      .then(
        () => undefined,
        (rejection: unknown) => rejection
      );
    expect(error).toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network', code: 'ECONNREFUSED' });
  });
});
