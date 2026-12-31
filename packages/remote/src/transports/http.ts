import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import express, { type NextFunction, type Request, type Response } from 'express';
import { ipKeyGenerator, rateLimit, type RateLimitInfo } from 'express-rate-limit';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { Icon } from '@modelcontextprotocol/sdk/types.js';
import { isJsonContentType } from '@modelcontextprotocol/sdk/shared/mediaType.js';
import { discoveryAccess, usableEndpointCount } from '@xyteai/mcp/catalog/catalog.js';
import {
  DEFAULT_HUB_URL,
  resolveConfig,
  resolveHttpConfig,
  type ServerConfig
} from '@xyteai/mcp/config.js';
import { createToolContext, type ToolContext } from '@xyteai/mcp/context.js';
import { createHttpClient } from '@xyteai/mcp/http/client.js';
import { withRateBucketSecret } from '../hub-fetch.js';
import { logProcessCrash } from '../crash-handler.js';
import { withToolCallDeadline } from '../tool-deadline.js';
import { createHubOAuth } from '../oauth/hub-oauth.js';
import { hashPresentedClientSecret, hubIdentityOf, XyteOAuthProvider } from '../oauth/provider.js';
import { PgOAuthStore } from '../oauth/pg-store.js';
import { MemoryOAuthStore, type OAuthStore } from '../oauth/store.js';
import { TokenCipher } from '../oauth/token-cipher.js';
import { redactText } from '@xyteai/mcp/redact.js';
import { createServer } from '@xyteai/mcp/server.js';
import { log, logError } from '@xyteai/mcp/log.js';
import { errorCodeOf, logEvent } from '../log-event.js';
import { beginTrace, clientClassifier, observeTransport, type Trace } from './mcp-trace.js';

/**
 * Remote Streamable HTTP transport.
 *
 * The counterpart to `stdio.ts`. The catalog, argument validation, write policy
 * and redaction are `createServer`'s job and are reused untouched; this file is
 * the network boundary and the authentication in front of it.
 *
 * **Stateless MCP.** `sessionIdGenerator: undefined` means no session ids, no
 * session table to expire, and no SSE resumability — every POST is a complete
 * request/response, so `/mcp` answers only POST (see the 405 below for what
 * goes wrong otherwise) and `enableJsonResponse` returns plain JSON.
 *
 * **One of two authentication modes per deployment** (config refuses both):
 *
 * - A static bearer (`XYTE_MCP_HTTP_TOKEN`) fronting the process-level API
 *   key — the phase-1 mode, kept for dev/CI. Every caller shares one identity,
 *   so it belongs behind a dev hub, read-only.
 * - OAuth 2.1 (enabled by `XYTE_MCP_ISSUER_URL`). The SDK's
 *   `mcpAuthRouter` serves discovery metadata, dynamic client registration and
 *   the authorize/token/revoke endpoints; `XyteOAuthProvider` renders a
 *   consent page, delegates sign-in to hub's OAuth server, and every verified
 *   token resolves to its grant's hub token — built into a per-request
 *   `createToolContext`, exactly as `context.ts` promised. Client tokens are
 *   never forwarded to the hub (confused-deputy). Tokens and sign-ins in
 *   progress live in Postgres (`DATABASE_URL`), so they survive a dyno restart
 *   and any instance serves any step; without it (config allows that only for
 *   a localhost issuer), an in-memory store that loudly warns.
 *
 * Read-only unless `XYTE_MCP_ALLOW_WRITES=1`: unlike stdio, writes are opt-in.
 */

const MCP_PATH = '/mcp';
const HEALTH_PATH = '/healthz';
const ICONS_PATH = '/icons';
/** Outside dist/, so the same path works from src/ and from dist/. */
const ICONS_DIR = new URL('../../assets/icons/', import.meta.url);
const ICON_FILES = [
  { file: 'xyte-512.png', mimeType: 'image/png', sizes: ['512x512'] },
  { file: 'xyte-64.png', mimeType: 'image/png', sizes: ['64x64'] },
  { file: 'xyte.svg', mimeType: 'image/svg+xml', sizes: ['any'] }
];
const CONSENT_PATH = '/oauth/consent';
/** Registered at hub as `<issuer>/oauth/callback`. */
const CALLBACK_PATH = '/oauth/callback';

/** Caller-controlled strings are capped before they reach the log stream. */
const MAX_LOGGED_PATH = 64;

// The per-grant /mcp limit is shared by every instance through Postgres (when
// there is a database); the per-IP limits are in memory, per instance.
const RATE_LIMIT_WINDOW_MS = 60_000;
/** Per OAuth grant (one connection), not per IP: claude.ai and ChatGPT call from shared backend IPs. */
const MCP_CALLS_PER_GRANT_PER_MINUTE = 60;
/** Requests without a valid token, per IP: room for one 401 per connection per hour on a shared IP. */
const MCP_UNAUTHENTICATED_CALLS_PER_IP_PER_MINUTE = 300;
/** Per IP; a real sign-in hits the callback once. */
const CALLBACK_CALLS_PER_IP_PER_MINUTE = 30;
/** No catalog endpoint takes a file or base64 body; the SDK default is 4 MiB. */
const MAX_MCP_BODY_BYTES = 1024 * 1024;
/** Registration is open to anyone; a real client's metadata is well under 1 KB. The SDK allows 100 KB. */
const MAX_REGISTER_BODY_BYTES = 8 * 1024;

/** Heroku's router gives up after 30 s, so a slower request is a dead socket. */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * One tool call, counted from the request's arrival, with all its hub retries and any token
 * refresh it waits on: answered with a timeout error before the router gives up.
 */
const TOOL_CALL_DEADLINE_MS = 25_000;
/** For the headers alone; Node requires it not to exceed REQUEST_TIMEOUT_MS. */
const HEADERS_TIMEOUT_MS = 20_000;

/** Under Heroku's 30 s SIGTERM-to-SIGKILL window. */
const SHUTDOWN_DEADLINE_MS = 28_000;
/**
 * In-flight requests get this long after SIGTERM before the provider drain starts regardless.
 * A call still running then is cut (its connection dropped, no timeout answer), whatever its
 * age, as before the 25 s tool-call limit.
 */
const REQUEST_GRACE_MS = 10_000;
/** A health probe answer is reused this long after its database check ends. */
const HEALTH_CHECK_REUSE_MS = 2_000;
/** Expired OAuth rows are deleted at boot and then this often (see sweepExpiredOAuthRows). */
const OAUTH_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

export async function startHttpServer(env: NodeJS.ProcessEnv = process.env): Promise<Server> {
  const { staticToken, oauth, rateBucketSecret, port } = resolveHttpConfig(env);
  // OAuth requests carry their own hub token, so only the static-bearer
  // mode needs a process-level API key (resolveHttpConfig enforces that pair).
  const config = resolveConfig(env, { requireCredentials: !oauth, writesByDefault: false });

  const hubFetch = withRateBucketSecret(config.baseUrls.hub, rateBucketSecret);
  // Node shares the connection pool. Keep each request's trace ID out of shared state
  // and off the OAuth token and revoke requests that also use hubFetch.
  const upstream = (requestId?: string) => createHttpClient({
    timeoutMs: config.timeoutMs,
    fetchImpl: requestId
      ? withRateBucketSecret(config.baseUrls.hub, rateBucketSecret, fetch, requestId)
      : hubFetch
  });
  const classifyClient = clientClassifier(env);
  const traceRequests = env.XYTE_MCP_TRACE === '1' || (!!oauth && env.XYTE_MCP_TRACE !== '0');
  const staticContext = staticToken
    ? withSecret(createToolContext(config, upstream()), staticToken)
    : undefined;

  const app = express();
  app.disable('x-powered-by');
  // Heroku's router terminates TLS; without this, express-rate-limit inside the
  // SDK's auth router refuses the X-Forwarded-For it sees on every request.
  app.set('trust proxy', 1);
  // First, so every Express answer carries them. Answers Node writes itself (a 408 request
  // timeout, a 400 for a malformed request, a 431) never pass Express and go without.
  app.use((_req, res, next) => {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  let store: OAuthStore | undefined;
  let pgStore: PgOAuthStore | undefined;
  let provider: XyteOAuthProvider | undefined;

  // Before the auth check: a platform health probe carries no credentials, and
  // it reveals nothing a port scan would not. In OAuth mode every request needs
  // the token store, so a dead database fails the probe (and the uptime alert).
  // ponytail: probes share one check while it runs and reuse its answer for 2 s,
  // so an unauthenticated flood costs at most one query per interval.
  const checkStore = async (): Promise<boolean> => {
    try {
      // ponytail: a primary-key lookup through the existing interface stands in
      // for a ping(); add one to OAuthStore if this lookup ever stops being cheap.
      await store?.getClient('healthz');
      return true;
    } catch (error) {
      logError(`healthz: token store check failed: ${errorCodeOf(error)}`);
      return false;
    }
  };
  let storeCheck: { answers: Promise<boolean>; reuseUntil: number } | undefined;
  const storeAnswers = (): Promise<boolean> => {
    if (!storeCheck || Date.now() >= storeCheck.reuseUntil) {
      const check = { answers: checkStore(), reuseUntil: Infinity };
      void check.answers.then(() => {
        check.reuseUntil = Date.now() + HEALTH_CHECK_REUSE_MS;
      });
      storeCheck = check;
    }
    return storeCheck.answers;
  };
  app.get(HEALTH_PATH, (_req, res) => {
    void storeAnswers()
      .then((up) => {
        if (up) res.type('text/plain').send('ok');
        else res.status(503).type('text/plain').send('unavailable');
      })
      .catch((error: unknown) => logError(`healthz: ${errorCodeOf(error)}`));
  });
  // No auth: an AI client loads the icon as a plain image, without the user's token.
  // Held in memory (17 KB), so a request does no file work and cannot fail on it.
  for (const { file, mimeType } of ICON_FILES) {
    const image = readFileSync(new URL(file, ICONS_DIR));
    app.get(`${ICONS_PATH}/${file}`, (_req, res) => {
      res.set('Cache-Control', 'public, max-age=86400').type(mimeType).send(image);
    });
  }
  if (oauth) {
    if (oauth.databaseUrl) {
      store = pgStore = await PgOAuthStore.connect(
        oauth.databaseUrl,
        // resolveHttpConfig refuses a database without a key.
        new TokenCipher(oauth.tokenKey!, oauth.previousTokenKey),
        config.timeoutMs
      );
    } else {
      store = new MemoryOAuthStore();
      logError(
        'WARNING: no DATABASE_URL — OAuth tokens are held in memory and every restart logs all users out.'
      );
    }
    provider = new XyteOAuthProvider(
      store,
      createHubOAuth({
        hubUrl: config.baseUrls.hub,
        clientId: oauth.hubClient.id,
        clientSecret: oauth.hubClient.secret,
        redirectUri: `${oauth.issuerUrl}${CALLBACK_PATH}`,
        timeoutMs: config.timeoutMs,
        fetchImpl: hubFetch
      }),
      oauth.issuerUrl,
      config.allowWrites
    );

    // Ahead of the SDK's client authentication there, which then compares
    // hashes. The SDK mounts these paths the same way (prefix, any method); its
    // own body parser finds the body already parsed. Accepted: any body this parser
    // refuses (size, charset, encoding, parameter count, an aborted body) gets
    // Express's error, without the SDK's CORS headers and before its 405 check.
    app.use(['/token', '/revoke'], express.urlencoded({ extended: false }), hashPresentedClientSecret);
    // Capped ahead of the SDK's own JSON parser, which then passes the request over because its
    // stream is already read (body-parser 2.x checks onFinished.isFinished). A refused body never
    // reaches registerClient, so no client is stored. Accepted, as for /token: the refusal has
    // no CORS headers and comes before the SDK's 405 check and its per-IP limit.
    app.use(
      '/register',
      express.json({ limit: MAX_REGISTER_BODY_BYTES, inflate: false }),
      refuseUnreadableRegistration
    );
    app.use(
      mcpAuthRouter({
        provider,
        issuerUrl: new URL(oauth.issuerUrl),
        resourceServerUrl: new URL(`${oauth.issuerUrl}${MCP_PATH}`),
        resourceName: 'Xyte MCP',
        // The SDK limits per IP (register 20/h, token and revoke 50/15 min), but
        // claude.ai and ChatGPT register, exchange and refresh from their own
        // backend egress IPs, so one IP is all their users. Sized for a few
        // thousand users behind one IP (a refresh per user per hour, the access
        // TTL); tokens are 256-bit random, so the limit is load control, not
        // brute-force defence. `/authorize` is a browser, so it keeps the default.
        // Registration is open, so a client secret proves little; the SDK's 30-day
        // expiry would only cut confidential clients off (RFC 7591: 0 = never).
        clientRegistrationOptions: {
          rateLimit: { windowMs: 60 * 60 * 1000, max: 1000 },
          clientSecretExpirySeconds: 0
        },
        tokenOptions: { rateLimit: { windowMs: 15 * 60 * 1000, max: 2000 } },
        revocationOptions: { rateLimit: { windowMs: 15 * 60 * 1000, max: 500 } }
      })
    );

    const flow = provider;
    app.post(CONSENT_PATH, express.urlencoded({ extended: false }), (req, res) => {
      void flow.consent(req, res).catch((error: unknown) => failFlow(res, error));
    });
    const callbackRateLimit = rateLimit({
      windowMs: RATE_LIMIT_WINDOW_MS,
      limit: CALLBACK_CALLS_PER_IP_PER_MINUTE,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      // A browser lands here, so the same page as any other sign-in failure.
      handler: (req, res) => {
        logError(`429 ${req.method} ${CALLBACK_PATH} — rate limited (per IP)`);
        sendSignInFailedPage(res, 429, 'Too many attempts. Wait a minute, then restart the connection.');
      }
    });
    app.get(CALLBACK_PATH, callbackRateLimit, (req, res) => {
      void flow.callback(req, res).catch((error: unknown) => failFlow(res, error));
    });
  }

  // Static-bearer mode has no configured public URL, so it keeps the embedded icon.
  const hostedIcons = oauth && ICON_FILES.map(({ file, ...icon }) => ({
    src: `${oauth.issuerUrl}${ICONS_PATH}/${file}`,
    ...icon
  }));
  const mcpAuth: McpAuth = { staticToken, staticContext, provider, config, upstream, oauth };
  // Identify the caller before limiting, so the budget follows the grant, not the IP.
  // Trade-off, on purpose: a throttled request still costs its token lookup, because a
  // per-IP limit in front would also throttle valid users on a shared claude.ai or
  // ChatGPT egress IP. Add a pre-auth IP guard if production shows store floods.
  const resolveCaller = (req: Request, res: Response, next: NextFunction) => {
    const trace = traceRequests ? beginTrace(req, res) : undefined;
    res.locals.mcpTrace = trace;
    resolveIdentity(req, mcpAuth, trace?.request_id).then(
      (identity) => {
        if (trace && identity) {
          trace.stage = 'http';
          Object.assign(trace, identity.who);
          if (identity.clientId) trace.client = classifyClient(identity.clientId);
        }
        res.locals.identity = identity;
        next();
      },
      (error: unknown) => {
        // Only a bad token is a 401: a store outage is a retryable 503, or every
        // connected client would drop its tokens and restart the OAuth flow.
        logError(`token check failed: ${errorCodeOf(error)}`);
        respondJsonRpcError(res, 503, -32603, 'temporarily unavailable, retry');
      }
    );
  };
  const identityOf = (res: Response) => res.locals.identity as Caller | undefined;
  // A flooded IP sees this instead of the 401 until its window ends.
  const refuseRateLimited = (req: Request, res: Response) => {
    const { used, limit, resetTime } = (req as Request & { rateLimit: RateLimitInfo }).rateLimit;
    // Bound both structured traces and text logs to the first refusal per key per window.
    res.locals.suppressMcpTrace = used > limit + 1;
    if (used === limit + 1) {
      const grantId = identityOf(res)?.who.connection;
      logError(`429 ${req.method} ${MCP_PATH} — rate limited (${grantId ? `grant ${grantId}` : 'per IP'})`);
    }
    // Clients surface the message, not Retry-After, so the wait goes in the text too.
    const resetMs = resetTime ? resetTime.getTime() - Date.now() : RATE_LIMIT_WINDOW_MS;
    const waitSeconds = Math.max(1, Math.ceil(resetMs / 1000));
    respondJsonRpcError(res, 429, -32000, `rate limit exceeded, retry in ${waitSeconds} s`);
  };
  const mcpIpRateLimit = rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: MCP_UNAUTHENTICATED_CALLS_PER_IP_PER_MINUTE,
    keyGenerator: (req) => ipKeyGenerator(req.ip ?? ''),
    skip: (_req, res) => identityOf(res) !== undefined,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: refuseRateLimited
  });
  const sharedCounters = pgStore;
  const grantRateLimit = rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: MCP_CALLS_PER_GRANT_PER_MINUTE,
    keyGenerator: (_req, res) => `grant:${identityOf(res)!.who.connection}`,
    // The static bearer is one shared dev/CI identity, so it is not limited.
    skip: (_req, res) => identityOf(res)?.who.connection === undefined,
    // Without a database (localhost only), the library's in-memory store.
    store: sharedCounters && {
      localKeys: false,
      increment: (key) => sharedCounters.countRateLimitHit(key, RATE_LIMIT_WINDOW_MS),
      // ponytail: no-ops, nothing calls them. Add real queries if
      // skipFailedRequests or skipSuccessfulRequests is ever turned on.
      decrement: async () => {},
      resetKey: async () => {}
    },
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: refuseRateLimited
  });
  // express-rate-limit passes a store error to next(error); a database outage is
  // a retryable 503, the same answer as a failed token check.
  const mcpGrantRateLimit = (req: Request, res: Response, next: NextFunction) => {
    void grantRateLimit(req, res, (error?: unknown) => {
      if (error) {
        logError(`rate limit check failed: ${errorCodeOf(error)}`);
        return respondJsonRpcError(res, 503, -32603, 'temporarily unavailable, retry');
      }
      next();
    });
  };

  // Parsed here, after auth, only to refuse JSON-RPC batches: the SDK runs up to 100
  // messages of one POST in parallel, which would multiply the per-grant limit (and
  // protocol 2025-06-18 has no batching). Parsed exactly when the SDK accepts the
  // Content-Type; anything else gets the SDK's 415 before a body is read.
  const parseMcpBody = express.json({
    limit: MAX_MCP_BODY_BYTES,
    inflate: false,
    type: (req) => isJsonContentType(req.headers['content-type'])
  });
  // First, so the tool-call deadline counts the token check and the rate limits too. Counted,
  // not bounded: a slow token check or rate-limit store can still take a request past 30 s.
  const stampArrival = (_req: Request, res: Response, next: NextFunction) => {
    res.locals.arrivedAt = performance.now();
    next();
  };
  app.post(MCP_PATH, stampArrival, resolveCaller, mcpIpRateLimit, mcpGrantRateLimit, (req, res) => {
    const identity = identityOf(res);
    if (!identity) return respondUnauthorized(req, res, mcpAuth);
    if (res.locals.mcpTrace) res.locals.mcpTrace.stage = 'body';
    parseMcpBody(req, res, (error?: unknown) => {
      // body-parser's errors, in the JSON-RPC shape the SDK used for them.
      const { status, type } = (error ?? {}) as { status?: number; type?: string };
      if (error && status === 413) {
        // ponytail: body-parser drains the whole body before this 413; only authenticated, under-limit callers get here and REQUEST_TIMEOUT_MS (30 s) bounds it.
        const message = `Payload Too Large: Request body must not exceed ${MAX_MCP_BODY_BYTES} bytes`;
        return respondJsonRpcError(res, 413, -32000, message);
      }
      // A non-UTF charset, or any Content-Encoding (inflate: false).
      if (error && status === 415) {
        // Fixed text: body-parser's message quotes the caller's charset / encoding back.
        return respondJsonRpcError(res, 415, -32000, 'Unsupported Media Type: send uncompressed UTF-8 JSON');
      }
      if (error && type === 'entity.parse.failed') {
        return respondJsonRpcError(res, 400, -32700, 'Parse error: Invalid JSON');
      }
      // Aborted or short reads, stream errors: not the caller's JSON, so not -32700.
      if (error) {
        // Type and status only, never body content; a client hanging up is not worth a line.
        if (type !== 'request.aborted') {
          logError(`${status ?? 400} ${req.method} ${MCP_PATH} — could not read the request body (${type ?? 'unknown'})`);
        }
        return respondJsonRpcError(res, status ?? 400, -32603, 'Internal error: could not read the request body');
      }
      if (Array.isArray(req.body)) {
        const message = 'Invalid Request: JSON-RPC batching is not supported, send one message per request';
        return respondJsonRpcError(res, 400, -32600, message);
      }
      void handleMcp(req, res, identity, req.body, (res.locals.arrivedAt as number) + TOOL_CALL_DEADLINE_MS, hostedIcons);
    });
  });

  // POST is the whole protocol here, and the spec lets a server say so.
  //
  // Without this the SDK answers GET with an SSE stream that can never emit —
  // a stateless server has no session to push to — so every connected client
  // parks an idle stream on the dyno until Heroku's 55s router timeout kills
  // it, and reconnects. DELETE is the same kind of lie: it reports 200 for
  // terminating a session that was never created.
  app.all(MCP_PATH, resolveCaller, mcpIpRateLimit, mcpGrantRateLimit, (req, res) => {
    // Auth first, as on POST: an unauthenticated caller learns nothing about
    // the endpoint, not even which methods it supports.
    if (!identityOf(res)) return respondUnauthorized(req, res, mcpAuth);
    res.setHeader('Allow', 'POST');
    respondJsonRpcError(res, 405, -32000, `only POST is supported at ${MCP_PATH}`);
  });

  app.use((_req, res) => {
    respondJsonRpcError(res, 404, -32601, `no such path — MCP is served at ${MCP_PATH}`);
  });

  // Express 5 hands a listen error (EADDRINUSE, …) to this callback, not to an 'error'
  // listener: ignored, the process would log "ready" and serve nothing.
  const listener = await new Promise<Server>((resolve, reject) => {
    const server = app.listen(port, (error?: Error) => (error ? reject(error) : resolve(server)));
  });
  listener.requestTimeout = REQUEST_TIMEOUT_MS;
  listener.headersTimeout = HEADERS_TIMEOUT_MS;
  // Once listening, a server error (EMFILE on accept, …) is fatal; say so
  // rather than crash on an unhandled 'error' event, and let the platform restart us.
  listener.on('error', (error) => {
    logProcessCrash('listener_error', error);
    process.exit(1);
  });
  // OAuth mode: expired pending sign-ins and tokens, and grants and clients
  // nothing uses any more, are deleted now and then hourly. One run at a time;
  // the next tick retries a failed run.
  let oauthCleanup: NodeJS.Timeout | undefined;
  if (store) {
    const cleanupStore = store;
    let cleaning = false;
    const cleanUp = async () => {
      if (cleaning) return;
      cleaning = true;
      try {
        const deleted = await cleanupStore.sweepExpiredOAuthRows(Math.floor(Date.now() / 1000));
        if (deleted.tokens || deleted.grants || deleted.clients || deleted.pendingSignIns) {
          log(
            `OAuth store cleanup: deleted ${deleted.tokens} expired token(s), ` +
              `${deleted.grants} ended grant(s), ${deleted.clients} unused client(s), ` +
              `${deleted.pendingSignIns} expired pending sign-in(s)`
          );
        }
      } catch (error) {
        // The Postgres store logs a failed step itself and returns; this is for anything else.
        const reason = error instanceof Error ? error.message : errorCodeOf(error);
        logError(`OAuth store cleanup failed, retried within an hour: ${reason}`);
      } finally {
        cleaning = false;
      }
    };
    void cleanUp();
    oauthCleanup = setInterval(() => void cleanUp(), OAUTH_CLEANUP_INTERVAL_MS).unref();
  }

  // Drain before the pool goes: a rotated hub pair that never reaches the store
  // is replayed on the next refresh, and hub then ends the user's sign-in.
  // store.close() waits for a cleanup statement in flight, not the whole run.
  // drain() never rejects: it waits with allSettled and catches each save itself.
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      clearInterval(oauthCleanup);
      await provider?.drain();
      await store?.close().catch(() => undefined);
    })());
  listener.once('close', () => void stop());

  // Heroku sends SIGTERM on every deploy and daily restart, and SIGKILL 30 s later;
  // a local Ctrl+C (SIGINT) drains the same way. A second, different signal during
  // the drain is ignored; repeating the same one falls back to the default exit.
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal}: finishing in-flight requests and hub refreshes`);
    setTimeout(() => {
      logError('shutdown deadline reached; exiting with work unfinished');
      process.exit(1);
    }, SHUTDOWN_DEADLINE_MS).unref();
    void (async () => {
      await new Promise<void>((resolve) => {
        listener.close(() => resolve());
        // A kept-alive connection would hold close() open past the deadline.
        setTimeout(resolve, REQUEST_GRACE_MS).unref();
      });
      await stop();
      process.exit(0);
    })();
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  // OAuth replaces process credentials with the signed-in organization's token on every request.
  const access = oauth
    ? { authScopes: ['organization'] as const, includeMutating: config.allowWrites }
    : discoveryAccess(config);
  const auth = oauth ? `oauth (${oauth.issuerUrl}, sign-in: hub oauth)` : 'static bearer';
  log(
    `xyte-mcp ready over http on :${port}${MCP_PATH} — ${usableEndpointCount(access)} endpoints, ` +
      `auth: ${auth}, writes: ${config.allowWrites ? 'ENABLED' : 'disabled'}`
  );
  if (config.baseUrls.hub !== DEFAULT_HUB_URL) {
    log(`hub base URL overridden: ${config.baseUrls.hub}`);
  }
  // Set or not, never the value: the runbook's hub 429 checks start here.
  log(`hub rate bucket secret: ${rateBucketSecret ? 'set' : 'not set'}`);
  if (config.allowWrites) {
    // Worth shouting about even when asked for: on stdio the blast radius is
    // one laptop, here it is whoever holds a token.
    log('WARNING: writes are enabled on a network-reachable server (XYTE_MCP_ALLOW_WRITES).');
  }

  return listener;
}

interface McpAuth {
  staticToken?: string;
  staticContext?: ToolContext;
  provider?: XyteOAuthProvider;
  config: ServerConfig;
  upstream: (requestId?: string) => ReturnType<typeof createHttpClient>;
  oauth?: { issuerUrl: string };
}

async function handleMcp(
  req: Request,
  res: Response,
  caller: Caller,
  parsedBody: unknown,
  deadlineAt: number,
  hostedIcons: Icon[] | undefined
): Promise<void> {
  const { who } = caller;
  const trace = res.locals.mcpTrace as Trace | undefined;
  const context = withToolCallDeadline(caller.context, deadlineAt);
  const server = createServer(context, {
    onToolCall: (call) => {
      if (trace) {
        trace.stage = 'tool';
        trace.handled = true;
        trace.reason = call.reason;
        trace.is_error = call.isError;
      }
      logEvent('tool_call', {
        ...who,
        request_id: trace?.request_id,
        client: trace?.client,
        validation_reason: call.validationReason,
        validation_field: call.validationField,
        expected_type: call.expectedType,
        tool: call.tool,
        endpoint: call.endpoint,
        status: call.status,
        body_lost: call.bodyLost,
        outcome: call.isError ? 'error' : 'ok',
        reason: call.reason,
        error_code: call.errorCode,
        duration_ms: call.durationMs
      });
    }
  }, { icons: hostedIcons });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  // Stateless means this pair is per-request, so it has to be torn down with the
  // response — otherwise every call leaks a transport and its listeners.
  res.on('close', () => {
    void transport.close();
    void server.close();
  });

  try {
    if (trace) observeTransport(trace, transport);
    await server.connect(transport);
    // The transport still rejects a bad Accept/Content-Type per spec, and reads
    // the body itself when none was parsed.
    await transport.handleRequest(req, res, parsedBody);
  } catch (error) {
    // The message could carry a credential (an upstream URL, a header dump), so
    // it goes through redactText before the log stream, and never to the client.
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
    logError(redactText(detail, context.secrets));
    if (!res.headersSent) respondJsonRpcError(res, 500, -32603, 'internal error');
    else res.end();
  }
}

function respondUnauthorized(req: Request, res: Response, auth: McpAuth): void {
  // In OAuth mode the challenge tells the client where to start the flow
  // (RFC 9728). In static-only mode it is deliberately absent — a challenge
  // makes `mcp-remote` open a browser for an OAuth flow that does not exist.
  if (auth.oauth) {
    res.setHeader(
      'WWW-Authenticate',
      `Bearer resource_metadata="${auth.oauth.issuerUrl}/.well-known/oauth-protected-resource${MCP_PATH}"`
    );
  }
  logError(
    `401 ${req.method} ${req.path.slice(0, MAX_LOGGED_PATH)} — missing or invalid bearer token`
  );
  respondJsonRpcError(res, 401, -32001, 'unauthorized');
}

/** An authenticated caller: its tool context, and who it is for the logs (nobody in static mode). */
interface Caller {
  clientId?: string;
  context: ToolContext;
  who: { connection?: string; organization?: string; user?: string };
}

/**
 * Map the presented bearer to an identity: in static mode the token to the
 * shared process context (constant-time compare), in OAuth mode a token to a
 * per-request context carrying its grant's hub token (refreshed on demand by
 * the provider's hub client).
 */
async function resolveIdentity(req: Request, auth: McpAuth, requestId?: string): Promise<Caller | undefined> {
  // The auth scheme is case-insensitive (RFC 7235 2.1).
  const header = req.headers.authorization ?? '';
  if (!/^bearer\s+/i.test(header)) return undefined;
  const presented = header.replace(/^bearer\s+/i, '').trim();

  if (auth.staticToken && auth.staticContext) {
    return matches(presented, auth.staticToken) ? { context: auth.staticContext, who: {} } : undefined;
  }

  if (!auth.provider) return undefined;
  try {
    const verified = await auth.provider.verifyAccessToken(presented);
    const hub = hubIdentityOf(verified);
    // hubHttp replaces this token with the grant's current one, and adds every
    // token it sends here, so a refreshed one is redacted like the original.
    const secrets = [hub.accessToken];
    const context = createToolContext(
      { ...auth.config, credentials: { organization: { accessToken: hub.accessToken } } },
      auth.provider.hubHttp(hub.grantId, auth.upstream(requestId), secrets)
    );
    return {
      clientId: verified.clientId,
      context: { ...context, secrets },
      who: { connection: hub.grantId, organization: hub.tenantId, user: hub.sub }
    };
  } catch (error) {
    if (error instanceof InvalidTokenError) return undefined;
    throw error;
  }
}

/** The bearer joins the redaction set, so no logged error can carry it either. */
function withSecret(context: ToolContext, secret: string): ToolContext {
  return { ...context, secrets: [...context.secrets, secret] };
}

/**
 * body-parser's errors on /register, in RFC 7591's error shape instead of Express's HTML page.
 * Only the parser can fail before it, and not all of its errors carry a `type`, so every error
 * here is a body error.
 */
function refuseUnreadableRegistration(error: unknown, _req: Request, res: Response, next: NextFunction): void {
  // Express's documented rule: once an answer has started, only its own handler can end it.
  if (res.headersSent) return next(error);
  const { status, type } = (error ?? {}) as { status?: number; type?: string };
  // Fixed texts: body-parser's messages can quote the caller's charset or encoding back.
  if ((status ?? 400) >= 500) {
    // Not the caller's metadata: the type only, never body content.
    logError(`${status} POST /register — could not read the request body (${type ?? 'unknown'})`);
    res.status(status!).json({ error: 'server_error', error_description: 'Could not read the request body' });
    return;
  }
  const [httpStatus, description] =
    status === 413
      ? [413, `Request body must not exceed ${MAX_REGISTER_BODY_BYTES} bytes`]
      : status === 415
        ? [415, 'Send the client metadata as uncompressed UTF-8 JSON']
        : type === 'entity.parse.failed'
          ? [400, 'Invalid JSON']
          : [status ?? 400, 'Could not read the request body'];
  res.status(httpStatus).json({ error: 'invalid_client_metadata', error_description: description });
}

/** An unexpected throw in the consent/callback flow; the message never reaches the browser. */
function failFlow(res: Response, error: unknown): void {
  logError(error instanceof Error ? (error.stack ?? error.message) : String(error));
  logEvent('sign_in', { outcome: 'failed', reason: 'error' });
  if (res.headersSent) return;
  sendSignInFailedPage(res, 500, 'Restart the connection.');
}

function sendSignInFailedPage(res: Response, status: number, nextStep: string): void {
  res.status(status).type('html').send(`<p>Sign-in failed. ${nextStep}</p>`);
}

/**
 * Constant-time comparison for the static bearer. `timingSafeEqual` throws on
 * a length mismatch, so the lengths are compared first — that leaks the
 * token's length, which is not a secret, and is the standard trade.
 */
function matches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function respondJsonRpcError(res: Response, status: number, code: number, message: string): void {
  const trace = res.locals.mcpTrace as Trace | undefined;
  if (trace) {
    trace.rpc_code = code;
    // Distinguish our failures from the SDK's -32603 for malformed tool arguments.
    if (code === -32603 && status !== 503) {
      trace.reason = trace.stage === 'body' ? 'body_read_failed' : 'internal_error';
    }
  }
  // Shaped as JSON-RPC even on a transport-level rejection, so an MCP client
  // surfaces the reason instead of "unexpected response".
  res
    .status(status)
    .type('application/json')
    .send(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }));
}
