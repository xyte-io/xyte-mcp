import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createHubOAuth, HubRefreshError, HubUnreachableError } from '../src/oauth/hub-oauth.js';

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

/** A system error as Node's net, dns and undici raise it: a message, a `code` and the failed `syscall`. */
const systemError = (code: string, syscall?: string) => Object.assign(new Error(code), { code, syscall });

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
  // The syscall values are the ones Node 22 sets: dns.lookup fails in getaddrinfo, dns.resolve in queryA/queryAaaa.
  it.each([
    ['ECONNREFUSED', 'connect'],
    ['EHOSTUNREACH', 'connect'],
    ['ENETUNREACH', 'connect'],
    ['EADDRNOTAVAIL', 'connect'],
    ['ENOTFOUND', 'getaddrinfo'],
    ['EAI_AGAIN', 'getaddrinfo'],
    ['ENOTFOUND', 'queryA'],
    ['ENOTFOUND', 'queryAaaa'],
    ['UND_ERR_CONNECT_TIMEOUT', undefined]
  ])('%s in %s, before the request was sent, is HubUnreachableError naming the code', async (code, syscall) => {
    const error = await refreshError(fetchFailing(systemError(code, syscall)));
    expect(error).toBeInstanceOf(HubUnreachableError);
    // The message reaches the MCP client; path and code stay on the instance for the logs.
    expect(error).toMatchObject({ kind: 'network', code, path: '/oauth/token', message: 'Xyte could not be reached.' });
    expect((error as HubUnreachableError).detail).toBe(`hub /oauth/token unreachable (${code})`);
  });

  it('on refresh the hint says the user is still signed in; on sign-in it does not', async () => {
    const unreachable = fetchFailing(systemError('ECONNREFUSED', 'connect'));
    const onRefresh = await refreshError(unreachable);
    expect((onRefresh as HubUnreachableError).hints).toEqual([
      'You are still signed in, so there is no need to reconnect. Try again in a minute.'
    ]);
    const onSignIn = await hubOAuth('https://hub.test', unreachable)
      .exchangeCode('code', 'verifier')
      .then(
        () => undefined,
        (rejection: unknown) => rejection
      );
    expect(onSignIn).toBeInstanceOf(HubUnreachableError);
    expect((onSignIn as HubUnreachableError).hints).toEqual(['Try again in a minute.']);
  });

  // Node 22 tries each address of a dual-stack host and reports every failed connect.
  it('an AggregateError of connect failures (refused, timed out) is HubUnreachableError', async () => {
    const cause = Object.assign(
      new AggregateError([systemError('ETIMEDOUT', 'connect'), systemError('ECONNREFUSED', 'connect')], ''),
      { code: 'ETIMEDOUT' }
    );
    const error = await refreshError(fetchFailing(cause));
    expect(error).toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network', code: 'ETIMEDOUT' });
  });

  it('an AggregateError of a connect timeout and a refused connect is HubUnreachableError', async () => {
    const cause = Object.assign(
      new AggregateError([systemError('UND_ERR_CONNECT_TIMEOUT'), systemError('ECONNREFUSED', 'connect')], ''),
      { code: 'UND_ERR_CONNECT_TIMEOUT' }
    );
    const error = await refreshError(fetchFailing(cause));
    expect(error).toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network', code: 'UND_ERR_CONNECT_TIMEOUT' });
  });

  it("reports the first attempt's code, not the AggregateError's own", async () => {
    const cause = Object.assign(
      new AggregateError([systemError('ETIMEDOUT', 'connect'), systemError('ECONNREFUSED', 'connect')], ''),
      { code: 'ECONNREFUSED' }
    );
    const error = await refreshError(fetchFailing(cause));
    expect(error).toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ code: 'ETIMEDOUT' });
  });

  it.each([
    ['any other error', [systemError('ECONNREFUSED', 'connect'), systemError('ECONNRESET', 'read')]],
    ['a pre-connect code from a read', [systemError('ECONNREFUSED', 'connect'), systemError('EHOSTUNREACH', 'read')]],
    ['a timeout on a read', [systemError('ECONNREFUSED', 'connect'), systemError('ETIMEDOUT', 'read')]],
    ['an error without a code', [systemError('ECONNREFUSED', 'connect'), new Error('x')]],
    ['only a reset', [systemError('ECONNRESET', 'read')]],
    ['a plain object, not an Error', [{ code: 'ECONNREFUSED', syscall: 'connect' }]],
    ['no error at all', []]
  ])('an AggregateError holding %s stays an unknown outcome', async (_name, errors) => {
    const cause = Object.assign(new AggregateError(errors, ''), { code: 'ECONNREFUSED' });
    const error = await refreshError(fetchFailing(cause));
    expect(error).not.toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network' });
  });

  // Each of these may come after hub received the refresh token.
  it.each([
    ['a top-level ETIMEDOUT', fetchFailing(systemError('ETIMEDOUT', 'connect')), 'network'],
    // e.g. an ICMP unreachable on an established keep-alive connection.
    ['EHOSTUNREACH on a read', fetchFailing(systemError('EHOSTUNREACH', 'read')), 'network'],
    ['ECONNREFUSED on a write', fetchFailing(systemError('ECONNREFUSED', 'write')), 'network'],
    ['ENETUNREACH without a syscall', fetchFailing(systemError('ENETUNREACH')), 'network'],
    ['a socket error after connect', fetchFailing(systemError('UND_ERR_SOCKET')), 'network'],
    ['a connection reset', fetchFailing(systemError('ECONNRESET')), 'network'],
    ['a fetch failure without a cause', fetchFailing(), 'network'],
    ['a plain-object cause, not an Error', fetchFailing({ code: 'ECONNREFUSED', syscall: 'connect' }), 'network'],
    [
      'a thrown string',
      (async () => {
        throw 'ECONNREFUSED';
      }) as unknown as typeof fetch,
      'network'
    ],
    [
      'a thrown plain object with a cause',
      (async () => {
        throw { message: 'fetch failed', cause: systemError('ECONNREFUSED', 'connect') };
      }) as unknown as typeof fetch,
      'network'
    ],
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

  it('a network error after the request may have been sent names the path, not "unreachable"', async () => {
    const error = await refreshError(fetchFailing(systemError('ECONNRESET', 'read')));
    expect(error).toMatchObject({ kind: 'network', message: 'hub /oauth/token network error' });
  });

  // The real fetch, no fake: pins the error shape undici gives for a refused connect.
  // 127.0.0.1 only: what `localhost` resolves to, and so its AggregateError, depends on the runner.
  it('a real refused connect is HubUnreachableError', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));

    const error = await hubOAuth(`http://127.0.0.1:${port}`)
      .refresh('xort_1')
      .then(
        () => undefined,
        (rejection: unknown) => rejection
      );
    expect(error).toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ kind: 'network', code: 'ECONNREFUSED' });
  });

  it('a redirect on the code exchange throws naming the status, not HubUnreachableError', async () => {
    const redirect = (async () =>
      new Response(null, { status: 302, headers: { Location: 'https://elsewhere.test/' } })) as unknown as typeof fetch;
    const error = await hubOAuth('https://hub.test', redirect)
      .exchangeCode('code', 'verifier')
      .then(
        () => undefined,
        (rejection: unknown) => rejection
      );
    expect(error).not.toBeInstanceOf(HubUnreachableError);
    expect(error).toMatchObject({ message: 'hub code exchange failed: 302 ' });
  });

  /** A hub answering every request 302 to a closed port: following it would fail the connect. */
  async function redirectingHub() {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    let requests = 0;
    const redirecting = createServer((request, response) => {
      requests += 1;
      response.writeHead(302, { Location: `http://127.0.0.1:${closedPort}${request.url}` }).end();
    });
    await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
    const { port } = redirecting.address() as AddressInfo;
    return {
      url: `http://127.0.0.1:${port}`,
      requests: () => requests,
      close: () => new Promise<void>((resolve) => redirecting.close(() => resolve()))
    };
  }

  // A 3xx is hub's answer, not a hop to follow: a failed follow-up hop must not read as "never sent".
  it('a redirect is a non-OK answer, never followed', async () => {
    const hub = await redirectingHub();
    try {
      const error = await hubOAuth(hub.url)
        .refresh('xort_1')
        .then(
          () => undefined,
          (rejection: unknown) => rejection
        );
      expect(error).toBeInstanceOf(HubRefreshError);
      expect(error).toMatchObject({ status: 302, message: 'hub token refresh failed: 302' });
    } finally {
      await hub.close();
    }
  });

  it('a redirect on revoke is logged with its status, never followed', async () => {
    const hub = await redirectingHub();
    try {
      const stderr = await captureStderr(() => hubOAuth(hub.url).revoke('xort_1'));
      expect(stderr).toContain('hub revoke failed: 302');
      expect(hub.requests()).toBe(1);
    } finally {
      await hub.close();
    }
  });

  it('a revoke that never reached hub logs the path and the code', async () => {
    const stderr = await captureStderr(() =>
      hubOAuth('https://hub.test', fetchFailing(systemError('ECONNREFUSED', 'connect'))).revoke('xort_1')
    );
    expect(stderr).toContain('hub revoke failed: hub /oauth/revoke unreachable (ECONNREFUSED)');
  });
});

/** Runs `fn` with stderr captured; returns what was written. */
async function captureStderr(fn: () => Promise<unknown>): Promise<string> {
  const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    await fn();
    return write.mock.calls.map(([line]) => String(line)).join('');
  } finally {
    write.mockRestore();
  }
}
