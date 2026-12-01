import { APPLICATION_PAUSED_HINT, RATE_LIMITED_HINT, XyteError } from '@xyteai/mcp/http/errors.js';
import { logError } from '@xyteai/mcp/log.js';

/**
 * xyte-mcp as a confidential client of hub's own OAuth 2 server
 * (`/oauth/authorize`, `/oauth/token`, `/oauth/revoke`): authorization code
 * with S256 PKCE, `client_secret_basic`, exact-match redirect URI.
 *
 * Hub refresh tokens are single-use and rotate, and replaying one more than
 * 60 s after its use revokes the user's whole sign-in on that organization —
 * so every token POST here is sent exactly once, never retried.
 */

/** Requesting `openid` is what makes hub return an id_token naming user + org. */
const SCOPE = 'openid email profile';

export interface HubTokens {
  accessToken: string;
  refreshToken: string;
  /** Seconds since epoch. */
  expiresAt: number;
}

/** A completed hub sign-in: the tokens plus who signed in, for which organization. */
export interface HubSignIn extends HubTokens {
  sub: string;
  tenantId: string;
  email?: string;
}

export type HubOAuth = ReturnType<typeof createHubOAuth>;

export function createHubOAuth(options: {
  hubUrl: string;
  clientId: string;
  clientSecret: string;
  /** e.g. https://<this server>/oauth/callback — registered verbatim at hub. */
  redirectUri: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}) {
  const { hubUrl, clientId, clientSecret, redirectUri, timeoutMs } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  // RFC 6749 2.3.1: each half is form-encoded before the join.
  const basic = `Basic ${Buffer.from(
    `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  ).toString('base64')}`;

  /**
   * One POST, no retry, no redirect followed (a 3xx is a non-OK answer).
   * Network failure and timeout surface as XyteErrors; a failure before the
   * request was sent is a HubUnreachableError carrying `unreachableHint`.
   */
  async function post(
    path: string,
    form: Record<string, string>,
    unreachableHint = 'Try again in a minute.'
  ): Promise<Response> {
    try {
      return await fetchImpl(`${hubUrl}${path}`, {
        method: 'POST',
        headers: {
          Authorization: basic,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json'
        },
        body: new URLSearchParams(form),
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      const unsentCode = notSentCodeOf(error);
      if (unsentCode) throw new HubUnreachableError(path, unsentCode, unreachableHint);
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new XyteError(
        timedOut ? 'timeout' : 'network',
        timedOut ? `hub ${path} timed out after ${timeoutMs}ms` : `hub ${path} network error`
      );
    }
  }

  async function tokens(response: Response): Promise<HubTokens & { idToken?: string }> {
    const body = (await response.json()) as Record<string, unknown>;
    const { access_token, refresh_token, expires_in, id_token } = body;
    if (typeof access_token !== 'string' || typeof refresh_token !== 'string') {
      throw new Error('hub token response has no access/refresh token');
    }
    return {
      accessToken: access_token,
      refreshToken: refresh_token,
      expiresAt: nowSeconds() + (typeof expires_in === 'number' ? expires_in : 3600),
      ...(typeof id_token === 'string' ? { idToken: id_token } : {})
    };
  }

  return {
    authorizeUrl(params: { state: string; codeChallenge: string }): string {
      const url = new URL(`${hubUrl}/oauth/authorize`);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: SCOPE,
        state: params.state,
        code_challenge: params.codeChallenge,
        code_challenge_method: 'S256'
      }).toString();
      return url.toString();
    },

    async exchangeCode(code: string, codeVerifier: string): Promise<HubSignIn> {
      const response = await post('/oauth/token', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier
      });
      if (!response.ok) {
        const error = await errorOf(response);
        const message = `hub code exchange failed: ${response.status}${error ? ` ${error}` : ''}`;
        // Hub paused the app between /oauth/authorize and this exchange: a try-later, not a failure.
        if (response.status === 403 && error === 'application_paused') throw new HubPausedError(message);
        throw new Error(message);
      }
      const { idToken, ...rest } = await tokens(response);
      if (!idToken) throw new Error('hub token response has no id_token');
      // Straight from hub's token endpoint over TLS, so the payload is read
      // without a JWKS check (OIDC Core 3.1.3.7 allows this for the code flow).
      const claims = JSON.parse(
        Buffer.from(idToken.split('.')[1] ?? '', 'base64url').toString('utf8')
      ) as Record<string, unknown>;
      const { sub, xyte_tenant_id, email } = claims;
      if (typeof sub !== 'string' || typeof xyte_tenant_id !== 'string') {
        throw new Error('hub id_token has no sub / xyte_tenant_id');
      }
      return { ...rest, sub, tenantId: xyte_tenant_id, ...(typeof email === 'string' ? { email } : {}) };
    },

    /**
     * `invalid_grant` is the one answer that means the chain is dead (or was
     * already rotated by someone else); everything else throws. A 4xx throws as
     * 'auth' (nothing rotated), and a HubUnreachableError means the token never
     * left this server; any other timeout or network error, or a 5xx, leaves it
     * unknown whether hub rotated — the caller must not send the token again.
     */
    async refresh(refreshToken: string): Promise<HubTokens | 'invalid_grant'> {
      const response = await post(
        '/oauth/token',
        { grant_type: 'refresh_token', refresh_token: refreshToken },
        // The caller keeps the grant on a HubUnreachableError.
        'You are still signed in, so there is no need to reconnect. Try again in a minute.'
      );
      if (response.ok) {
        // The id_token names the same user + org as at sign-in; nothing to update.
        const { accessToken, refreshToken: next, expiresAt } = await tokens(response);
        return { accessToken, refreshToken: next, expiresAt };
      }
      const error = await errorOf(response);
      if (response.status === 400 && error === 'invalid_grant') return 'invalid_grant';
      throw new HubRefreshError(response.status, error);
    },

    /** Best effort: a failure is logged, never surfaced to the disconnecting client. */
    async revoke(refreshToken: string): Promise<void> {
      try {
        const response = await post('/oauth/revoke', {
          token: refreshToken,
          token_type_hint: 'refresh_token'
        });
        if (!response.ok) {
          const error = await errorOf(response);
          logError(`hub revoke failed: ${response.status}${error ? ` ${error}` : ''}`);
        }
      } catch (error) {
        const detail =
          error instanceof HubUnreachableError ? error.detail : error instanceof Error ? error.message : String(error);
        logError(`hub revoke failed: ${detail}`);
      }
    }
  };
}

/** Hub answered the code exchange 403 `application_paused`: the user can sign in again later. */
export class HubPausedError extends Error {
  override name = 'HubPausedError';
}

/**
 * The request failed before it was sent (DNS or connect error): hub never saw
 * it, so a refresh token in it is still unused and may be sent again. The
 * message reaches the MCP client; logs use `detail`, which names path and code.
 */
export class HubUnreachableError extends XyteError {
  constructor(
    readonly path: string,
    /** The system error code, e.g. ECONNREFUSED. */
    readonly code: string,
    hint: string
  ) {
    super('network', 'Xyte could not be reached.', [hint]);
    this.name = 'HubUnreachableError';
  }

  get detail(): string {
    return `hub ${this.path} unreachable (${this.code})`;
  }
}

/** Codes a DNS lookup or a connect fails with. */
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL']);

/**
 * Syscalls that run before a request is sent: connect, and the DNS lookup
 * (dns.lookup fails in getaddrinfo, dns.resolve in queryA / queryAaaa). A
 * socket error once connected carries `read` or `write` instead, even with a
 * code from the set above (e.g. an ICMP unreachable on a keep-alive socket).
 */
const NOT_SENT_SYSCALLS = new Set(['connect', 'getaddrinfo', 'queryA', 'queryAaaa']);

/**
 * The cause's code when `error` is a fetch that failed before its request was
 * sent, else undefined. Node tries each address of a dual-stack host and fails
 * with an AggregateError of every connect attempt, its code that of the first;
 * every attempt must have failed before sending. ETIMEDOUT counts only there,
 * where it is a connect timeout — elsewhere it may come after the request was sent.
 */
function notSentCodeOf(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof AggregateError) {
    const errors: unknown[] = cause.errors;
    const connectOnly = errors.length > 0 && errors.every((inner) => failedBeforeSending(inner, true));
    return connectOnly ? codeOf(errors[0]) : undefined;
  }
  return failedBeforeSending(cause, false) ? codeOf(cause) : undefined;
}

/** Only a real Error counts: a plain object with a matching code must not read as "not sent". */
function failedBeforeSending(error: unknown, connectTimeoutIsNotSent: boolean): boolean {
  if (!(error instanceof Error)) return false;
  const code = codeOf(error);
  if (code === 'UND_ERR_CONNECT_TIMEOUT') return true;
  const syscall = (error as { syscall?: unknown }).syscall;
  return (
    typeof syscall === 'string' &&
    NOT_SENT_SYSCALLS.has(syscall) &&
    code !== undefined &&
    (NOT_SENT_CODES.has(code) || (connectTimeoutIsNotSent && code === 'ETIMEDOUT'))
  );
}

function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Hub answered a refresh with an error status; 5xx leaves it unknown whether hub rotated. */
export class HubRefreshError extends XyteError {
  constructor(
    readonly status: number,
    /** The RFC 6749 5.2 `error` code, '' when hub sent none. */
    readonly error: string
  ) {
    super(
      status >= 500 ? 'network' : 'auth',
      `hub token refresh failed: ${status}${error ? ` ${error}` : ''}`,
      status === 403 && error === 'application_paused'
        ? [APPLICATION_PAUSED_HINT]
        : status === 429
          ? [RATE_LIMITED_HINT]
          : []
    );
    this.name = 'HubRefreshError';
  }
}

/** The RFC 6749 5.2 `error` code only — never the body, which could echo a credential. */
async function errorOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === 'string' ? body.error : '';
  } catch {
    return '';
  }
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}
