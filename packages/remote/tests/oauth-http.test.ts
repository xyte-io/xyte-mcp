import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hubAcceptsPkce } from './support/pkce.js';
import { existsSync, readFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from 'node:http';
import { createRequire } from 'node:module';
import { connect } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { allEndpoints } from '@xyteai/mcp/catalog/catalog.js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * The whole OAuth dance against a real HTTP server child process, with a fake hub
 * behind it: discovery → dynamic registration → /authorize consent page →
 * approve → hub /oauth/authorize → callback → code → /token with PKCE → an
 * authenticated MCP tool call that reaches the hub under the grant's hub
 * token → revocation, at hub too. One sequential suite,
 * because each step consumes the previous one's output — exactly like a real
 * client.
 *
 * In-memory token store by default; with TEST_DATABASE_URL, the Postgres one
 * (in a schema of its own, dropped after) with an encryption key, plus a
 * restart that must keep the connection.
 *
 * It spawns the built dist, so test:unit alone runs stale code: run
 * `npm run build -w @xyteai/mcp-remote` first (or use npm test, which builds).
 */

const DIST_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'index.js');
const iconFile = (name: string) =>
  readFileSync(path.resolve(import.meta.dirname, '..', 'assets', 'icons', name));
const MANAGE_CLIENT_ENTRY = path.join(path.dirname(DIST_ENTRY), 'manage-oauth-client.js');
/** Read from the public package's manifest, not its VERSION export, so a broken version lookup cannot pass. */
const EXPECTED_VERSION = (
  JSON.parse(
    readFileSync(createRequire(import.meta.url).resolve('@xyteai/mcp/package.json'), 'utf8')
  ) as { version: string }
).version;
/** Well-formed, long enough, and no token of ours. */
const JUNK_TOKEN = 'xmcp_junk_token_0123456789abcdef';
const ORG_KEY = 'org-key-abcdef123456';
const ID_TOKEN = `h.${Buffer.from(
  JSON.stringify({ sub: 'user-1', xyte_tenant_id: 'org-1', email: 'user@example.com' })
).toString('base64url')}.s`;
const MCP_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream'
};

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

const PG_URL = process.env.TEST_DATABASE_URL;
const PG_SCHEMA = `oauth_http_test_${randomUUID().replaceAll('-', '')}`;

/** Hub token lifetime the fake hub hands out; a test sets it inside the refresh window. */
let hubExpiresIn = 3600;
/** The number in the hub token pair the fake hub hands out next. */
let hubPairNumber = 1;
/** While set, the fake hub rejects the next API call's bearer as hub does an expired one. */
let rejectNextHubCall = false;
/** While set, the fake hub parks refresh requests here instead of answering. */
let heldRefreshes: Array<() => void> | undefined;
/** While set, the fake hub parks authorization code exchanges here instead of answering. */
let heldCodeExchanges: Array<() => void> | undefined;
/** While set, the fake hub answers the next refresh 429, as its rate limit does. */
let rateLimitNextRefresh = false;
/** While set, the fake hub answers the next refresh invalid_grant, as for a dead hub chain. */
let invalidGrantNextRefresh = false;
/** Per hub access token: the fake hub answers that token's API calls only after this many ms. */
const hubCallDelays = new Map<string, number>();
/** Hub access tokens whose API calls the fake hub rejects, as hub does an expired one. */
const expiredHubTokens = new Set<string>();
/** While set, the fake hub answers refreshes only after this many ms. */
let refreshDelayMs = 0;
/** The server sends it on every hub call; it must never reach the log. */
const RATE_BUCKET_SECRET = 'rate-bucket-test-secret-0123456789';

/** Just enough hub: OAuth token + revoke, plus one org API read that echoes headers. */
function fakeHub(): { server: Server; requests: Array<Record<string, unknown>> } {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: string) => (body += chunk));
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      if (req.method === 'POST' && req.url === '/oauth/token') {
        const tokenForm = new URLSearchParams(body);
        const grantType = tokenForm.get('grant_type');
        if (
          grantType === 'authorization_code' &&
          !hubAcceptsPkce(tokenForm.get('code_verifier'), hubChallenge)
        ) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const answer = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              access_token: `xoat_${hubPairNumber}`,
              refresh_token: `xort_${hubPairNumber}`,
              expires_in: hubExpiresIn,
              token_type: 'Bearer',
              id_token: ID_TOKEN
            })
          );
        };
        if (grantType === 'refresh_token' && rateLimitNextRefresh) {
          rateLimitNextRefresh = false;
          res.writeHead(429, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'rate_limited' }));
          return;
        }
        if (grantType === 'refresh_token' && invalidGrantNextRefresh) {
          invalidGrantNextRefresh = false;
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        if (grantType === 'authorization_code' && heldCodeExchanges) {
          heldCodeExchanges.push(answer);
        } else if (grantType === 'refresh_token' && heldRefreshes) {
          heldRefreshes.push(answer);
        } else if (grantType === 'refresh_token' && refreshDelayMs) {
          setTimeout(answer, refreshDelayMs);
        } else {
          answer();
        }
        return;
      }
      if (req.method === 'POST' && req.url === '/oauth/revoke') {
        res.writeHead(200);
        res.end();
        return;
      }
      const bearer = req.headers.authorization?.replace(/^Bearer /, '') ?? '';
      const delayMs = hubCallDelays.get(bearer);
      if (delayMs) {
        const timer = setTimeout(() => answerApiCall(req, res, bearer), delayMs);
        res.on('close', () => clearTimeout(timer));
        return;
      }
      answerApiCall(req, res, bearer);
    });
  });
  return { server, requests };
}

/** The fake hub's answer to an org API call. */
function answerApiCall(req: IncomingMessage, res: ServerResponse, bearer: string): void {
  if (expiredHubTokens.has(bearer) && req.url?.startsWith('/core/')) {
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    res.end();
    return;
  }
  if (rejectNextHubCall && req.url?.startsWith('/core/')) {
    rejectNextHubCall = false;
    res.writeHead(401, { 'WWW-Authenticate': 'Bearer error="invalid_token"' });
    res.end();
    return;
  }
  if (req.url?.endsWith('/devices/missing')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  if (req.url?.endsWith('/devices/forbidden')) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error_code: 'no_access_to_resource', message: 'hub-body-text-forbidden' }));
    return;
  }
  if (req.url?.endsWith('/devices/odd-code')) {
    res.writeHead(422, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error_code: 'Hub Body Code!', message: 'hub-body-text-odd' }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ devices: [] }));
}

let child: ChildProcess | undefined;
/** The challenge on the last hub authorize redirect; the fake hub checks verifiers against it. */
let hubChallenge: string | undefined;
let base = '';
let hub: ReturnType<typeof fakeHub>;
const stderr: string[] = [];
const stdout: string[] = [];
let serverEnv: NodeJS.ProcessEnv;
let admin: pg.Pool | undefined;

beforeAll(async () => {
  if (!existsSync(DIST_ENTRY)) {
    throw new Error(`Build first: ${DIST_ENTRY} is missing (npm run build).`);
  }
  hub = fakeHub();
  const hubPort = await freePort();
  await new Promise<void>((resolve) => hub.server.listen(hubPort, '127.0.0.1', resolve));

  let databaseUrl = '';
  if (PG_URL) {
    admin = new pg.Pool({ connectionString: PG_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${PG_SCHEMA}`);
    const url = new URL(PG_URL);
    url.searchParams.set('options', `-c search_path=${PG_SCHEMA}`);
    databaseUrl = url.toString();
  }
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  serverEnv = {
    ...process.env,
    PORT: String(port),
    XYTE_MCP_ISSUER_URL: base,
    XYTE_MCP_HUB_OAUTH_CLIENT_ID: 'mcp-client',
    XYTE_MCP_HUB_OAUTH_CLIENT_SECRET: 'mcp-secret',
    XYTE_ORG_API_KEY: ORG_KEY,
    XYTE_PARTNER_API_KEY: 'unused-process-partner-key',
    XYTE_HUB_URL: `http://127.0.0.1:${hubPort}`,
    XYTE_MCP_READ_ONLY: '1',
    DATABASE_URL: databaseUrl,
    XYTE_MCP_TOKEN_KEY: randomBytes(32).toString('base64'),
    XYTE_MCP_RATE_BUCKET_SECRET: RATE_BUCKET_SECRET
  };
  await startServer();
}, 20_000);

afterAll(async () => {
  child?.kill('SIGKILL');
  await new Promise<void>((resolve) => hub.server.close(() => resolve()));
  await admin?.query(`DROP SCHEMA ${PG_SCHEMA} CASCADE`);
  await admin?.end();
});

async function startServer(): Promise<void> {
  child = spawn(process.execPath, [DIST_ENTRY], {
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => stderr.push(chunk));
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => stdout.push(chunk));

  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited\n${stderr.join('')}`);
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error(`server never became ready\n${stderr.join('')}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function manageClient(...args: string[]) {
  return promisify(execFile)(process.execPath, [MANAGE_CLIENT_ENTRY, ...args], { env: serverEnv });
}

/** The server's JSON event lines of one kind, in order. */
function events(name: string): Array<Record<string, unknown>> {
  return stderr
    .join('')
    .split('\n')
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === name);
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function postForm(path: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form(fields)
  });
}

/** Status and OAuth `error` of an answer. */
async function oauthAnswer(answer: Promise<Response>): Promise<{ status: number; error?: string }> {
  const response = await answer;
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return { status: response.status, error: body.error };
}

async function mcp(token: string | null, body: unknown): Promise<Response> {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body)
  });
}

/** `name=value` of the first Set-Cookie, as a browser would send it back. */
function cookieOf(response: Response): string {
  return response.headers.getSetCookie()[0]!.split(';')[0]!;
}

function authorizeUrl(id = clientId, redirectUri = REDIRECT): URL {
  const url = new URL(`${base}/authorize`);
  url.search = form({
    response_type: 'code',
    client_id: id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st4te'
  });
  return url;
}

/** GET /authorize, then Approve; returns hub's state and the browser cookie. */
async function approve(url = authorizeUrl()): Promise<{ hubUrl: URL; cookie: string }> {
  const page = await fetch(url);
  const html = await page.text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]+)"`).exec(html)![1]!;
  const response = await fetch(`${base}/oauth/consent`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieOf(page) },
    body: form({ pending: field('pending'), csrf: field('csrf'), decision: 'approve' })
  });
  expect(response.status).toBe(302);
  const hubUrl = new URL(response.headers.get('location')!);
  hubChallenge = hubUrl.searchParams.get('code_challenge') ?? undefined;
  return { hubUrl, cookie: cookieOf(response) };
}

/** A fresh sign-in for a registered client, through to our token pair. */
async function signIn(
  client: { client_id: string; client_secret?: string },
  redirectUri = REDIRECT
): Promise<{ access_token: string; refresh_token: string }> {
  const { hubUrl, cookie } = await approve(authorizeUrl(client.client_id, redirectUri));
  const callback = await fetch(
    `${base}/oauth/callback?state=${hubUrl.searchParams.get('state')}&code=hub-code`,
    { redirect: 'manual', headers: { Cookie: cookie } }
  );
  const freshCode = new URL(callback.headers.get('location')!).searchParams.get('code')!;
  const exchange = await fetch(`${base}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form({
      grant_type: 'authorization_code',
      code: freshCode,
      code_verifier: verifier,
      ...client,
      redirect_uri: redirectUri
    })
  });
  expect(exchange.status).toBe(200);
  return (await exchange.json()) as { access_token: string; refresh_token: string };
}

async function connectAgain(): Promise<string> {
  return (await signIn({ client_id: clientId })).access_token;
}

// State threaded through the sequential dance.
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
let clientId = '';
let code = '';
let accessToken = '';
let refreshToken = '';
/** The confidential client registered mid-suite, with the secret its registration answered. */
let confidential = { id: '', secret: '' };
const LEGACY_SECRET = 'legacy-plain-secret-0123456789abcdef';
const REDIRECT = 'http://127.0.0.1:9/callback';

describe('oauth over http, in order', () => {
  it('serves authorization-server and protected-resource metadata', async () => {
    const as = (await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json()) as {
      issuer: string;
      registration_endpoint?: string;
      code_challenge_methods_supported: string[];
    };
    expect(as.issuer).toBe(`${base}/`);
    expect(as.registration_endpoint).toBe(`${base}/register`);
    expect(as.code_challenge_methods_supported).toContain('S256');

    const rs = (await (
      await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)
    ).json()) as { resource: string; authorization_servers: string[] };
    expect(rs.resource).toBe(`${base}/mcp`);
  });

  it('401s an unauthenticated /mcp call WITH a WWW-Authenticate challenge', async () => {
    const response = await mcp(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`
    );
  });

  it('registers a client dynamically', async () => {
    const response = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'test-connector',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code']
      })
    });
    expect(response.status).toBe(201);
    const client = (await response.json()) as { client_id: string };
    clientId = client.client_id;
    expect(clientId).toBeTruthy();
  });

  it('serves a consent page from /authorize — never a redirect, never framable', async () => {
    const response = await fetch(authorizeUrl(), { redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.getSetCookie()[0]).toMatch(
      /^__Host-xmcp_[^=]+=[^;]+;.*Path=\/;.*HttpOnly;.*Secure;.*SameSite=Lax/
    );
    const html = await response.text();
    expect(html).toContain('test-connector');
    expect(html).toContain('<strong>http://127.0.0.1:9</strong>');
    expect(html).toContain(new URL(REDIRECT).href);
    // This server runs with writes off, and REDIRECT is on this computer.
    expect(html).toContain('Read-only access: this connection can look things up but cannot make changes.');
    expect(html).toContain('This goes back to an app on this computer. Approve only if you just started it.');
  });

  // Errors here must be direct answers: redirecting would hand the outcome to an unvetted URI.
  it('refuses /authorize for an unknown client or an unregistered redirect_uri, never redirecting', async () => {
    for (const [field, value, error] of [
      ['client_id', 'no-such-client', 'invalid_client'],
      ['redirect_uri', 'https://attacker.example.test/callback', 'invalid_request']
    ] as const) {
      const url = authorizeUrl();
      url.searchParams.set(field, value);
      const response = await fetch(url, { redirect: 'manual' });
      expect(response.status).toBe(400);
      expect(response.headers.get('location')).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(((await response.json()) as { error: string }).error).toBe(error);
    }
  });

  it('refuses a callback without the browser cookie, issuing nothing', async () => {
    const { hubUrl } = await approve();
    const before = hub.requests.length;
    const response = await fetch(
      `${base}/oauth/callback?state=${hubUrl.searchParams.get('state')}&code=hub-code`,
      { redirect: 'manual' }
    );
    expect(response.status).toBe(400);
    expect(hub.requests.length).toBe(before);
  });

  it('approve redirects to hub with our PKCE, then the callback mints a code', async () => {
    const { hubUrl, cookie } = await approve();
    expect(hubUrl.pathname).toBe('/oauth/authorize');
    expect(hubUrl.searchParams.get('client_id')).toBe('mcp-client');
    expect(hubUrl.searchParams.get('scope')).toBe('openid email profile');
    expect(hubUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(hubUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(hubUrl.searchParams.get('redirect_uri')).toBe(`${base}/oauth/callback`);

    const response = await fetch(
      `${base}/oauth/callback?state=${hubUrl.searchParams.get('state')}&code=hub-code`,
      { redirect: 'manual', headers: { Cookie: cookie } }
    );
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('state')).toBe('st4te');
    code = location.searchParams.get('code')!;
    expect(code).toMatch(/^xmcp_ac_/);

    const exchange = hub.requests.find((request) => request.url === '/oauth/token')!;
    expect((exchange.headers as Record<string, string>).authorization).toBe(
      `Basic ${Buffer.from('mcp-client:mcp-secret').toString('base64')}`
    );
    expect(new URLSearchParams(exchange.body as string).get('code')).toBe('hub-code');
  });

  it('refuses the token exchange with a wrong PKCE verifier', async () => {
    const response = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({
        grant_type: 'authorization_code',
        code,
        code_verifier: 'not-the-verifier',
        client_id: clientId,
        redirect_uri: REDIRECT
      })
    });
    expect(response.status).toBe(400);
  });

  it('refuses the token exchange for an unknown client, leaving the code usable', async () => {
    const response = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: 'no-such-client',
        redirect_uri: REDIRECT
      })
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    expect(((await response.json()) as { error: string }).error).toBe('invalid_client');
  });

  // RFC 6749 5.2: a code issued to another client is invalid_grant; the owner can still redeem it.
  it('refuses the token exchange for a code issued to another registered client with invalid_grant', async () => {
    const registered = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'other-connector',
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code']
      })
    });
    const otherClientId = ((await registered.json()) as { client_id: string }).client_id;
    const response = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: otherClientId,
        redirect_uri: REDIRECT
      })
    });
    expect(response.status).toBe(400);
    const refused = (await response.json()) as { error: string; error_description: string };
    expect(refused.error).toBe('invalid_grant');

    // The same answer as for a code that does not exist, so the refusal tells nothing more.
    const unknown = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({
        grant_type: 'authorization_code',
        code: randomBytes(32).toString('base64url'),
        code_verifier: verifier,
        client_id: otherClientId,
        redirect_uri: REDIRECT
      })
    });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error_description: string }).error_description).toBe(
      refused.error_description
    );
  });

  // Runs after the refusals above: the code is still usable by its owner.
  it('exchanges the code with the right verifier', async () => {
    const response = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        client_id: clientId,
        redirect_uri: REDIRECT
      })
    });
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as { access_token: string; refresh_token: string };
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token;
    expect(accessToken).toMatch(/^xmcp_at_/);
  });

  it('calls a hub endpoint with the hub OAuth token, not the org key', async () => {
    const listed = await mcp(accessToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(listed.status).toBe(200);

    const response = await mcp(accessToken, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } }
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { result?: { isError?: boolean } };
    expect(result.result?.isError).toBeFalsy();

    const hubRequest = hub.requests.at(-1)!;
    expect(hubRequest.url).toMatch(/^\/core\/v1\/organization\/devices/);
    const headers = hubRequest.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer xoat_1');
    expect(EXPECTED_VERSION).not.toBe('0.0.0');
    expect(headers['x-xyte-client']).toBe(`xyte-mcp/${EXPECTED_VERSION}`);
    expect(headers.tenant).toBeUndefined();

    // One parseable line per tool call, attributed to the grant, with no token in it.
    await vi.waitFor(() => expect(events('tool_call')).toHaveLength(1));
    expect(events('tool_call')[0]).toEqual({
      event: 'tool_call',
      request_id: headers['x-mcp-request-id'],
      client: 'unknown',
      connection: expect.any(String),
      organization: 'org-1',
      user: 'user-1',
      tool: 'xyte_api_read',
      endpoint: 'organization.devices.getDevices',
      status: 200,
      outcome: 'ok',
      duration_ms: expect.any(Number)
    });
    expect(headers['x-mcp-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    await vi.waitFor(() => expect(events('mcp_request')).toContainEqual(expect.objectContaining({
      method: 'tools/call', request_id: headers['x-mcp-request-id'], organization: 'org-1', user: 'user-1',
      client: 'unknown', outcome: 'ok', handled: true
    })));
    expect(events('tool_call')[0]!.connection).toBe(events('sign_in').at(-1)!.connection);
  });

  it('names the icons on its own origin in initialize, and serves every icon without a token', async () => {
    const response = await mcp(accessToken, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } }
    });
    const { result } = (await response.json()) as {
      result: { serverInfo: { websiteUrl: string; icons: Array<{ src: string; mimeType: string; sizes: string[] }> } };
    };

    expect(result.serverInfo.websiteUrl).toBe('https://xyte.io');
    expect(result.serverInfo.icons).toEqual([
      { src: `${base}/icons/xyte-512.png`, mimeType: 'image/png', sizes: ['512x512'] },
      { src: `${base}/icons/xyte-64.png`, mimeType: 'image/png', sizes: ['64x64'] },
      { src: `${base}/icons/xyte.svg`, mimeType: 'image/svg+xml', sizes: ['any'] }
    ]);
    for (const { src, mimeType, sizes } of result.serverInfo.icons) {
      const icon = await fetch(src);
      expect(icon.status, src).toBe(200);
      expect(icon.headers.get('content-type')?.split(';')[0], src).toBe(mimeType);
      expect(icon.headers.get('cache-control'), src).toBe('public, max-age=86400');
      const body = Buffer.from(await icon.arrayBuffer());
      expect(body.equals(iconFile(path.basename(src))), src).toBe(true);
      if (mimeType === 'image/png') {
        expect(`${body.readUInt32BE(16)}x${body.readUInt32BE(20)}`, src).toBe(sizes[0]);
      }
    }
  });

  it('serves nothing but the icons under /icons', async () => {
    expect((await fetch(`${base}/icons/`)).status).toBe(404);
    expect((await fetch(`${base}/icons/nope.png`)).status).toBe(404);
    // Two levels up is a real file: packages/remote/package.json.
    expect((await fetch(`${base}/icons/..%2f..%2fpackage.json`)).status).toBe(404);
  });

  it('answers an odd Range or If-Match with the whole icon, logging nothing', async () => {
    const logged = stderr.length;
    for (const [name, value] of [['Range', 'bytes=99999-'], ['If-Match', '"x"']] as const) {
      const icon = await fetch(`${base}/icons/xyte-64.png`, { headers: { [name]: value } });
      expect(icon.status).toBe(200);
      expect(Buffer.from(await icon.arrayBuffer()).equals(iconFile('xyte-64.png'))).toBe(true);
    }
    // Its stderr may trail the response: give a stray line the time to show up.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(stderr.slice(logged).join('')).toBe('');
  });

  it('sends the security headers on every kind of answer', async () => {
    const register = (body: unknown) =>
      fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    const answers: Record<string, Response> = {
      'POST /mcp 200': await mcp(accessToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      'POST /mcp 401': await mcp(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      'GET /mcp 405': await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${accessToken}` } }),
      'authorization-server metadata': await fetch(`${base}/.well-known/oauth-authorization-server`),
      'protected-resource metadata': await fetch(`${base}/.well-known/oauth-protected-resource/mcp`),
      'register 201': await register({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
      'register 413': await register({ client_name: 'x'.repeat(9 * 1024), redirect_uris: [REDIRECT] }),
      'authorize consent page': await fetch(authorizeUrl(), { redirect: 'manual' }),
      'token 400': await postForm('/token', { grant_type: 'refresh_token', refresh_token: 'nope', client_id: clientId }),
      'consent 400': await postForm('/oauth/consent', { pending: 'nope', csrf: 'nope', decision: 'approve' }),
      'callback 400': await fetch(`${base}/oauth/callback?state=nope&code=nope`, { redirect: 'manual' }),
      healthz: await fetch(`${base}/healthz`),
      icon: await fetch(`${base}/icons/xyte-64.png`),
      'unknown path 404': await fetch(`${base}/nope`)
    };
    expect(answers['POST /mcp 200']!.status).toBe(200);
    expect(answers['GET /mcp 405']!.status).toBe(405);
    expect(answers['register 413']!.status).toBe(413);
    expect(answers['unknown path 404']!.status).toBe(404);
    for (const [label, response] of Object.entries(answers)) {
      expect(response.headers.get('strict-transport-security'), label).toBe('max-age=31536000; includeSubDomains');
      expect(response.headers.get('x-content-type-options'), label).toBe('nosniff');
      expect(response.headers.get('referrer-policy'), label).toBe('no-referrer');
    }
  });

  it('logs a call the hub answers with a 4xx as an error, with the hub status', async () => {
    const response = await mcp(accessToken, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'xyte_api_read',
        arguments: { key: 'organization.devices.getDevice', path: { device_id: 'missing' } }
      }
    });
    expect(response.status).toBe(200);
    const result = (await response.json()) as { result?: { isError?: boolean } };
    expect(result.result?.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(RATE_BUCKET_SECRET);

    await vi.waitFor(() => expect(events('tool_call')).toHaveLength(2));
    expect(events('tool_call')[1]).toMatchObject({
      tool: 'xyte_api_read',
      endpoint: 'organization.devices.getDevice',
      status: 404,
      outcome: 'error',
      reason: 'http'
    });
    expect(events('tool_call')[1]!.error_code).toBeUndefined();
  });

  it('advertises only organization lookups for a signed-in read-only connection', async () => {
    const expected = allEndpoints().filter((endpoint) => endpoint.authScope === 'organization' && !endpoint.mutating);
    expect(stderr.join('')).toContain(`/mcp — ${expected.length} endpoints, auth: oauth`);
    const init = await mcp(accessToken, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0.0.0' } }
    });
    const { result } = (await init.json()) as { result: { instructions: string } };
    expect(result.instructions).toContain(`over ${expected.length} public endpoints`);
    expect(result.instructions).not.toContain('xyte_api_write');
    const listed = await mcp(accessToken, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (await listed.json()) as { result: { tools: Array<{ name: string }> } };
    expect(tools.result.tools.map((tool) => tool.name).sort()).toEqual([
      'xyte_api_read', 'xyte_endpoint_describe', 'xyte_endpoints_list'
    ]);

    const before = hub.requests.length;
    const response = await mcp(accessToken, {
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'xyte_endpoints_list', arguments: {} }
    });
    const list = (await response.json()) as { result: { structuredContent: { endpoints: Array<{ key: string }> } } };
    const rows = list.result.structuredContent;
    expect(rows).toMatchObject({ count: expected.length, totalAvailable: expected.length });
    expect(rows.endpoints.map((row) => row.key)).toEqual(expected.map((endpoint) => endpoint.key));

    for (const name of ['xyte_endpoint_describe', 'xyte_api_read']) {
      const denied = await mcp(accessToken, {
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name, arguments: { key: 'partner.coupons.getCoupons' } }
      });
      const refusal = await denied.json();
      expect(refusal).toMatchObject({ result: { isError: true } });
      if (name === 'xyte_api_read') {
        expect(JSON.stringify(refusal)).toContain('not available through a Xyte sign-in');
      } else {
        expect(JSON.stringify(refusal)).not.toContain('/core/v1/partner');
      }
    }
    expect(hub.requests).toHaveLength(before);
  });

  /** One xyte_api_read; returns the tool_call line it wrote. */
  async function loggedToolCall(
    args: Record<string, unknown>,
    token = accessToken
  ): Promise<Record<string, unknown>> {
    const before = events('tool_call').length;
    const response = await mcp(token, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'xyte_api_read', arguments: args }
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(events('tool_call')).toHaveLength(before + 1));
    return events('tool_call').at(-1)!;
  }

  it("logs a hub 403's error_code and the reason on the tool_call line", async () => {
    const line = await loggedToolCall({ key: 'organization.devices.getDevice', path: { device_id: 'forbidden' } });
    expect(line).toMatchObject({
      endpoint: 'organization.devices.getDevice',
      status: 403,
      outcome: 'error',
      reason: 'http',
      error_code: 'no_access_to_resource'
    });
    expect(JSON.stringify(line)).not.toContain('hub-body-text');
  });

  it('logs no error_code and no body text when the hub error_code is not an identifier', async () => {
    const line = await loggedToolCall({ key: 'organization.devices.getDevice', path: { device_id: 'odd-code' } });
    expect(line).toMatchObject({ status: 422, outcome: 'error', reason: 'http' });
    expect(line.error_code).toBeUndefined();
    expect(JSON.stringify(line)).not.toContain('Hub Body Code');
    expect(JSON.stringify(line)).not.toContain('hub-body-text');
  });

  it('logs an unknown key as unknown-endpoint, without the key the caller sent', async () => {
    const line = await loggedToolCall({ key: 'organization.devices.caller-typed-key' });
    expect(line).toMatchObject({ tool: 'xyte_api_read', outcome: 'error', reason: 'unknown-endpoint' });
    expect(line.endpoint).toBeUndefined();
    expect(JSON.stringify(line)).not.toContain('caller-typed-key');
  });

  it('joins concurrent identical requests by fresh IDs even if the caller supplies one', async () => {
    const before = hub.requests.length;
    const spoof = '404cb9a3-c89c-405c-888a-50c382aa29fa';
    const send = async () => {
      const answer = await fetch(base + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + accessToken, 'X-MCP-Request-Id': spoof,
          Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call',
          params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } } })
      });
      expect(answer.status).toBe(200);
      await answer.text();
    };
    await Promise.all([send(), send()]);
    const ids = hub.requests.slice(before).map((call) => (call.headers as Record<string, string>)['x-mcp-request-id']);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(ids).not.toContain(spoof);
    for (const id of ids) {
      expect(id).toBeTruthy();
      for (const name of ['tool_call', 'mcp_request']) {
        await vi.waitFor(() => expect(events(name).filter((event) => event.request_id === id)).toHaveLength(1));
      }
    }
  });

  it('records safe field names for validation failures before a Hub request', async () => {
    const before = hub.requests.length;
    const missing = await loggedToolCall({ key: 'organization.devices.getDevice' });
    expect(missing).toMatchObject({
      reason: 'validation', validation_reason: 'missing_parameter',
      validation_field: 'path.device_id', expected_type: 'string_or_number'
    });
    const unsupported = await loggedToolCall({
      key: 'organization.devices.getDevices', query: { 'private-field': 'private-value' }
    });
    expect(unsupported).toMatchObject({
      reason: 'validation', validation_reason: 'unsupported_filter', validation_field: 'query'
    });
    for (const line of [missing, unsupported]) {
      expect(line.request_id).toBeTruthy();
      await vi.waitFor(() => expect(events('mcp_request').filter((event) => event.request_id === line.request_id))
        .toMatchObject([{ handled: true, is_error: true, reason: 'validation', outcome: 'error' }]));
    }
    expect(hub.requests.length).toBe(before);
    expect(JSON.stringify([...events('tool_call'), ...events('mcp_request')])).not.toMatch(/private-field|private-value/);
  });

  it('401s a bearer that is no token of ours, with the challenge', async () => {
    const response = await mcp(JUNK_TOKEN, { jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('resource_metadata=');
  });

  it('refreshes, rotating the refresh token', async () => {
    const response = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })
    });
    expect(response.status).toBe(200);
    const tokens = (await response.json()) as { access_token: string; refresh_token: string };
    expect(tokens.access_token).not.toBe(accessToken);
    accessToken = tokens.access_token;
    refreshToken = tokens.refresh_token;
  });

  it('refreshes the hub token when hub rejects it, sending the rate bucket secret', async () => {
    rejectNextHubCall = true;
    const before = hub.requests.length;
    try {
      const response = await mcp(accessToken, {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } }
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as { result?: { isError?: boolean } };
      expect(result.result?.isError).toBeFalsy();
    } finally {
      rejectNextHubCall = false;
    }
    const sent = hub.requests.slice(before);
    const refresh = sent.find(
      (request) => new URLSearchParams(request.body as string).get('grant_type') === 'refresh_token'
    )!;
    expect(refresh).toBeDefined();
    expect((refresh.headers as Record<string, string>)['x-mcp-rate-bucket-secret']).toBe(RATE_BUCKET_SECRET);
    // The rejected call, then its retry with the refreshed token.
    const apiCalls = sent.filter((request) => String(request.url).startsWith('/core/'));
    expect(apiCalls).toHaveLength(2);
    const ids = apiCalls.map((call) => (call.headers as Record<string, string>)['x-mcp-request-id']);
    expect(ids[0]).toBeTruthy();
    expect(ids[1]).toBe(ids[0]);
    expect(refresh.headers).not.toHaveProperty('x-mcp-request-id');
    expect((apiCalls[1]!.headers as Record<string, string>)['x-mcp-rate-bucket-secret']).toBe(RATE_BUCKET_SECRET);
  });

  // A logged failure path for the final no-leak check; the grant survives a hub 429.
  it('passes a hub 429 on the refresh on as a rate limit, keeping the connection', async () => {
    rejectNextHubCall = true;
    rateLimitNextRefresh = true;
    try {
      const response = await mcp(accessToken, {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } }
      });
      expect(response.status).toBe(200);
      const result = (await response.json()) as { result?: { isError?: boolean } };
      expect(result.result?.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain(RATE_BUCKET_SECRET);
    } finally {
      rejectNextHubCall = false;
      rateLimitNextRefresh = false;
    }
    await vi.waitFor(() =>
      expect(events('hub_refresh').at(-1)).toMatchObject({ outcome: 'rate_limited', hub_status: 429 })
    );
    expect((await mcp(accessToken, { jsonrpc: '2.0', id: 9, method: 'tools/list' })).status).toBe(200);
  });

  it('revocation kills the grant: both tokens stop working', async () => {
    const revoke = await fetch(`${base}/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ token: refreshToken, client_id: clientId })
    });
    expect(revoke.status).toBe(200);
    const hubRevoke = hub.requests.find((request) => request.url === '/oauth/revoke')!;
    expect(new URLSearchParams(hubRevoke.body as string).get('token')).toBe('xort_1');

    expect((await mcp(accessToken, { jsonrpc: '2.0', id: 4, method: 'tools/list' })).status).toBe(
      401
    );
    const refresh = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId })
    });
    expect(refresh.status).toBe(400);
  });

  it('never logs a hub token, one of our tokens or the email', () => {
    const all = stderr.join('');
    expect(all).not.toContain('xoat_');
    expect(all).not.toContain('xort_');
    expect(all).not.toContain('xmcp_');
    expect(all).not.toContain('user@example.com');
    expect(all).not.toContain(RATE_BUCKET_SECRET);
    expect(stdout.join('')).not.toContain(RATE_BUCKET_SECRET);
  });

  it.skipIf(PG_URL)('warned at boot that the token store is in-memory', () => {
    expect(stderr.join('')).toContain('no DATABASE_URL');
  });

  // The per-IP cap applies only above 1,000 live sign-ins, so reloads or a shared NAT
  // never lock anyone out in normal operation. Which X-Forwarded-For hop is the key is
  // pinned by rate-limit.test.ts.
  it('serves the consent page to more than 20 sign-ins in progress from one IP below the threshold', async () => {
    const before = events('sign_in').length;
    for (let i = 0; i < 25; i += 1) {
      const page = await fetch(authorizeUrl(), { redirect: 'manual', headers: { 'X-Forwarded-For': '203.0.113.10' } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('name="pending"');
    }
    expect(events('sign_in').slice(before)).toEqual([]);
  });

  // claude.ai and ChatGPT register from shared egress IPs; the SDK default is 20/h per IP.
  it('lets one IP register more clients than the SDK default allows', async () => {
    for (let i = 0; i < 25; i += 1) {
      const response = await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' })
      });
      expect(response.status).toBe(201);
    }
  });

  /**
   * Fails unless the client store holds `before` clients. Readable only on the Postgres store
   * (the in-memory one lives in the server process), so without TEST_DATABASE_URL the check is
   * skipped here and made by CI's pg-store job.
   */
  async function clientCount(): Promise<number | undefined> {
    if (!admin) return undefined;
    const { rows } = await admin.query<{ count: string }>(`SELECT count(*) FROM ${PG_SCHEMA}.oauth_clients`);
    return Number(rows[0]!.count);
  }
  async function expectClientCount(before: number | undefined): Promise<void> {
    if (!admin) return;
    expect(before).toEqual(expect.any(Number));
    expect(await clientCount()).toBe(before);
  }
  /** Registration metadata of exactly `bytes` bytes, valid but for its size. */
  function registrationOfSize(bytes: number): string {
    const shell = { client_name: '', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' };
    const body = JSON.stringify({ ...shell, client_name: 'x'.repeat(bytes - JSON.stringify(shell).length) });
    expect(Buffer.byteLength(body)).toBe(bytes);
    return body;
  }
  const registerJson = (body: string | Buffer, headers: Record<string, string> = {}) =>
    fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body
    });

  // Registration is open, so its body is capped: a real client's metadata is well under 1 KB.
  it('accepts a registration body of exactly 8 KB and refuses one byte more', async () => {
    expect((await registerJson(registrationOfSize(8192))).status).toBe(201);
    const before = await clientCount();
    expect((await registerJson(registrationOfSize(8193))).status).toBe(413);
    await expectClientCount(before);
  });

  it('refuses a registration body over 8 KB with a JSON 413, storing no client', async () => {
    const before = await clientCount();
    const oversized = registrationOfSize(9 * 1024);
    const withLength = await registerJson(oversized);
    // Chunked, with no Content-Length: refused once 8 KB have arrived.
    const chunked = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(`${base}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' }
      });
      request.on('error', reject);
      request.on('response', (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => (body += chunk));
        response.on('end', () => resolve({ status: response.statusCode!, body }));
      });
      for (let at = 0; at < oversized.length; at += 1024) request.write(oversized.slice(at, at + 1024));
      request.end();
    });

    for (const { status, body } of [
      { status: withLength.status, body: await withLength.text() },
      chunked
    ]) {
      expect(status).toBe(413);
      expect(JSON.parse(body)).toEqual({
        error: 'invalid_client_metadata',
        error_description: 'Request body must not exceed 8192 bytes'
      });
    }
    expect(withLength.headers.get('content-type')).toMatch(/^application\/json/);
    await expectClientCount(before);
  });

  it('answers malformed registration JSON with a JSON 400', async () => {
    const response = await registerJson('{"redirect_uris": [');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid_client_metadata', error_description: 'Invalid JSON' });
  });

  // The client stops sending before its Content-Length is reached (a half-close). Node's HTTP
  // parser answers that 400 itself, before the app, so it is not the JSON 400 of a read error.
  it('stores no client for a registration body cut short, which Node answers 400', async () => {
    const before = await clientCount();
    const { port } = new URL(base);
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = connect(Number(port), '127.0.0.1');
      let answer = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => (answer += chunk));
      socket.on('end', () => resolve(answer));
      socket.on('error', reject);
      socket.end(
        'POST /register HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\n' +
          'Content-Length: 100\r\nConnection: close\r\n\r\n{"redirect_uris":'
      );
    });
    expect(raw).toBe('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    await expectClientCount(before);
  });

  // Neither our parser nor the SDK's reads a body that is not application/json, so it is
  // never buffered: the SDK refuses the missing metadata.
  it('refuses a registration body that is not JSON, storing no client', async () => {
    const before = await clientCount();
    for (const body of [JSON.stringify({ redirect_uris: [REDIRECT] }), 'x'.repeat(9 * 1024)]) {
      const response = await registerJson(body, { 'Content-Type': 'text/plain' });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'invalid_client_metadata', error_description: expect.any(String) });
    }
    await expectClientCount(before);
  });

  it('refuses registration JSON in a charset that is not UTF with a JSON 415, storing no client', async () => {
    const before = await clientCount();
    const response = await registerJson(
      JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }),
      { 'Content-Type': 'application/json; charset=iso-8859-1' }
    );
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({
      error: 'invalid_client_metadata',
      error_description: 'Send the client metadata as uncompressed UTF-8 JSON'
    });
    await expectClientCount(before);
  });

  // Not inflated, as on /mcp: a compressed body is refused before anything reads it, a corrupt one too.
  it('refuses a compressed registration body with a JSON 415, storing no client', async () => {
    const before = await clientCount();
    const metadata = JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' });
    for (const [label, body] of [
      ['gzip', gzipSync(metadata)],
      ['corrupt gzip', Buffer.from('not gzip at all')]
    ] as const) {
      const response = await registerJson(body, { 'Content-Encoding': 'gzip' });
      expect(response.status, label).toBe(415);
      expect(await response.json(), label).toEqual({
        error: 'invalid_client_metadata',
        error_description: 'Send the client metadata as uncompressed UTF-8 JSON'
      });
    }
    await expectClientCount(before);
  });

  it("registers a client that sends claude.ai's registration shape", async () => {
    const response = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude',
        redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none'
      })
    });
    expect(response.status).toBe(201);
    expect(((await response.json()) as { client_id?: string }).client_id).toBeTruthy();
  });

  // The SDK default is 30 days, after which /token answers invalid_client. The registration
  // answer is the only place the secret appears; the store keeps its SHA-256.
  it('gives a confidential client a secret that never expires, storing only its hash', async () => {
    const response = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_post' })
    });
    expect(response.status).toBe(201);
    const client = (await response.json()) as {
      client_id: string;
      client_secret?: string;
      client_secret_expires_at?: number;
    };
    expect(client.client_secret).toBeTruthy();
    expect(client.client_secret_expires_at).toBe(0);
    expect(client).not.toHaveProperty('client_secret_hash');
    confidential = { id: client.client_id, secret: client.client_secret! };

    if (admin) {
      const stored = await admin.query<{ data: Record<string, unknown> }>(
        `SELECT data FROM ${PG_SCHEMA}.oauth_clients WHERE client_id = $1`,
        [client.client_id]
      );
      expect(stored.rows[0]!.data.client_secret_hash).toBe(sha256(client.client_secret!));
      expect(stored.rows[0]!.data).not.toHaveProperty('client_secret');
    }
  });

  // Past client auth, the bogus refresh token or token fails on its own (invalid_grant at
  // /token; /revoke answers 200 for any token). The stored hash is what a database leak
  // exposes, so it must not pass as the secret.
  it('authenticates a confidential client at /token and /revoke by its secret, never by the stored hash', async () => {
    const { id, secret } = confidential;
    const token = (fields: Record<string, string>) =>
      postForm('/token', { grant_type: 'refresh_token', refresh_token: 'not-a-token', client_id: id, ...fields });
    const revoke = (fields: Record<string, string>) =>
      postForm('/revoke', { token: 'not-a-token', client_id: id, ...fields });

    expect(await oauthAnswer(token({ client_secret: secret }))).toEqual({ status: 400, error: 'invalid_grant' });
    expect((await revoke({ client_secret: secret })).status).toBe(200);
    const refusals: Array<Record<string, string>> = [
      { client_secret: 'wrong-secret' },
      {},
      { client_secret: '' },
      { client_secret: sha256(secret) }
    ];
    for (const refused of refusals) {
      expect(await oauthAnswer(token(refused))).toEqual({ status: 400, error: 'invalid_client' });
      expect(await oauthAnswer(revoke(refused))).toEqual({ status: 400, error: 'invalid_client' });
    }
  });

  // The SDK checks no secret for a public client, so one it sends anyway is ignored.
  it('accepts a public client that sends a client_secret at /token and /revoke', async () => {
    const fields = { client_id: clientId, client_secret: 'arbitrary-secret' };
    expect(
      await oauthAnswer(postForm('/token', { grant_type: 'refresh_token', refresh_token: 'not-a-token', ...fields }))
    ).toEqual({ status: 400, error: 'invalid_grant' });
    expect((await postForm('/revoke', { token: 'not-a-token', ...fields })).status).toBe(200);
  });

  // The secret hashing in front of the SDK passes these through untouched.
  it('answers a body without a usable client_secret as the SDK does, never with a 500', async () => {
    const { id, secret } = confidential;
    for (const path of ['/token', '/revoke']) {
      expect(await oauthAnswer(fetch(`${base}${path}`, { method: 'POST' })), path).toEqual({
        status: 400,
        error: 'invalid_request'
      });
      const asJson = fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client_id: id, client_secret: secret })
      });
      expect(await oauthAnswer(asJson), path).toEqual({ status: 400, error: 'invalid_request' });
      const repeated = fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `client_id=${id}&client_secret=${secret}&client_secret=${secret}`
      });
      expect(await oauthAnswer(repeated), path).toEqual({ status: 400, error: 'invalid_request' });
    }
  });

  // A row an older build wrote during the release window holds the plain secret; reads
  // hash it. Then back to schema version 5 with the row still plain: the next boot runs
  // migration 6 on it, and the client keeps its secret.
  it.skipIf(!PG_URL)('authenticates a client stored with a plain secret, before and after migration 6 hashes it', async () => {
    const legacy = {
      client_id: 'legacy-client',
      client_id_issued_at: 1,
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'client_secret_post',
      client_secret: LEGACY_SECRET,
      client_secret_expires_at: 0
    };
    await admin!.query(`INSERT INTO ${PG_SCHEMA}.oauth_clients (client_id, data) VALUES ($1, $2)`, [
      legacy.client_id,
      JSON.stringify(legacy)
    ]);
    const tokenAs = (secret: string) =>
      oauthAnswer(
        postForm('/token', {
          grant_type: 'refresh_token',
          refresh_token: 'not-a-token',
          client_id: legacy.client_id,
          client_secret: secret
        })
      );
    const expectOnlyTheSecretPasses = async () => {
      expect(await tokenAs(LEGACY_SECRET)).toEqual({ status: 400, error: 'invalid_grant' });
      expect(await tokenAs('wrong-secret')).toEqual({ status: 400, error: 'invalid_client' });
      expect(await tokenAs(sha256(LEGACY_SECRET))).toEqual({ status: 400, error: 'invalid_client' });
    };
    await expectOnlyTheSecretPasses();
    // Requests read the plain secret; they never rewrite the row.
    const beforeMigration = await admin!.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM ${PG_SCHEMA}.oauth_clients WHERE client_id = $1`,
      [legacy.client_id]
    );
    expect(beforeMigration.rows[0]!.data).toEqual(legacy);

    await admin!.query(`DELETE FROM ${PG_SCHEMA}.oauth_schema_migrations WHERE version = 6`);
    const exited = new Promise((resolve) => child!.once('exit', resolve));
    child!.kill('SIGTERM');
    await exited;
    await startServer();

    const stored = await admin!.query<{ data: Record<string, unknown> }>(
      `SELECT data FROM ${PG_SCHEMA}.oauth_clients WHERE client_id = $1`,
      [legacy.client_id]
    );
    const withoutSecret: Partial<typeof legacy> = { ...legacy };
    delete withoutSecret.client_secret;
    expect(stored.rows[0]!.data).toEqual({ ...withoutSecret, client_secret_hash: sha256(LEGACY_SECRET) });
    await expectOnlyTheSecretPasses();
  });

  it('never logs a client secret or its hash', () => {
    const all = stderr.join('') + stdout.join('');
    for (const secret of [confidential.secret, LEGACY_SECRET]) {
      expect(all).not.toContain(secret);
      expect(all).not.toContain(sha256(secret));
    }
  });

  it.skipIf(!PG_URL)('keeps a connection across a restart mid key rotation: hub gets the decrypted token, and a forced refresh rotates it under the new key', async () => {
    const token = await connectAgain();
    const live = await admin!.query<{ hub_access_token: string; hub_refresh_token: string }>(
      `SELECT hub_access_token, hub_refresh_token FROM ${PG_SCHEMA}.oauth_grants WHERE revoked_at IS NULL`
    );
    expect(live.rows).toHaveLength(1);
    expect(live.rows[0]!.hub_access_token).toMatch(/^v1\./);
    expect(live.rows[0]!.hub_refresh_token).toMatch(/^v1\./);

    // Restart as step 2 of a key rotation: the grant was written under the old key,
    // which only XYTE_MCP_TOKEN_KEY_PREVIOUS still holds.
    const keyIdOf = (key: string) =>
      createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 8);
    const oldKey = serverEnv.XYTE_MCP_TOKEN_KEY!;
    const newKey = randomBytes(32).toString('base64');
    expect(live.rows[0]!.hub_refresh_token).toMatch(new RegExp(`^v1\\.${keyIdOf(oldKey)}\\.`));
    const exited = new Promise((resolve) => child!.once('exit', resolve));
    child!.kill('SIGTERM');
    await exited;
    serverEnv = { ...serverEnv, XYTE_MCP_TOKEN_KEY: newKey, XYTE_MCP_TOKEN_KEY_PREVIOUS: oldKey };
    await startServer();
    expect(stderr.join('')).toContain(
      `hub token key id ${keyIdOf(newKey)} (previous: ${keyIdOf(oldKey)})`
    );

    const listDevices = () =>
      mcp(token, {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } }
      });
    expect((await listDevices()).status).toBe(200);
    expect((hub.requests.at(-1)!.headers as Record<string, string>).authorization).toBe('Bearer xoat_1');

    hubPairNumber = 2;
    rejectNextHubCall = true;
    const before = hub.requests.length;
    try {
      expect((await listDevices()).status).toBe(200);
    } finally {
      hubPairNumber = 1;
      rejectNextHubCall = false;
    }
    const [rejected, refresh, retried] = hub.requests.slice(before);
    expect((rejected!.headers as Record<string, string>).authorization).toBe('Bearer xoat_1');
    expect(new URLSearchParams(refresh!.body as string).get('refresh_token')).toBe('xort_1');
    expect((retried!.headers as Record<string, string>).authorization).toBe('Bearer xoat_2');
    const rotated = await admin!.query<{ hub_refresh_token: string; hub_refresh_token_hash: string }>(
      `SELECT hub_refresh_token, hub_refresh_token_hash FROM ${PG_SCHEMA}.oauth_grants WHERE revoked_at IS NULL`
    );
    expect(rotated.rows).toEqual([
      {
        hub_refresh_token: expect.stringMatching(new RegExp(`^v1\\.${keyIdOf(newKey)}\\.`)),
        hub_refresh_token_hash: createHash('sha256').update('xort_2').digest('hex')
      }
    ]);
  });

  it('answers a repeated callback from the browser that finished the sign-in with a neutral page', async () => {
    // Rows are readable only on the Postgres store: counted from this sign-in on.
    const since = (await admin?.query<{ now: string }>('SELECT now()::text AS now'))?.rows[0]?.now;
    const { hubUrl, cookie } = await approve();
    const url = `${base}/oauth/callback?state=${hubUrl.searchParams.get('state')}&code=hub-code`;
    const signIns = events('sign_in').length;
    const first = await fetch(url, { redirect: 'manual', headers: { Cookie: cookie } });
    expect(first.status).toBe(302);
    expect(first.headers.get('location')).toContain('code=xmcp_ac_');
    const hubCalls = hub.requests.length;
    await vi.waitFor(() => expect(events('sign_in')).toHaveLength(signIns + 1));
    const rowCounts = async () =>
      (
        await admin?.query<{ grants: string; codes: string }>(
          `SELECT (SELECT count(*) FROM ${PG_SCHEMA}.oauth_grants WHERE created_at >= $1) AS grants,
                  (SELECT count(*) FROM ${PG_SCHEMA}.oauth_tokens WHERE kind = 'code' AND created_at >= $1) AS codes`,
          [since]
        )
      )?.rows[0];
    const oneSignIn = PG_URL ? { grants: '1', codes: '1' } : undefined;
    expect(await rowCounts()).toEqual(oneSignIn);

    const flowCookie = cookieOf(first);
    const repeat = await fetch(url, { redirect: 'manual', headers: { Cookie: flowCookie } });
    expect(repeat.status).toBe(200);
    expect(await repeat.text()).toContain('This sign-in is already complete. You can close this tab.');
    expect(repeat.headers.get('location')).toBeNull();
    const flowCookieName = flowCookie.split('=')[0]!;
    expect(repeat.headers.getSetCookie().filter((set) => set.startsWith(`${flowCookieName}=`))).toEqual([]);
    expect(hub.requests.length).toBe(hubCalls);
    expect(await rowCounts()).toEqual(oneSignIn);
    await vi.waitFor(() => expect(events('sign_in')).toHaveLength(signIns + 2));
    expect(events('sign_in').at(-1)).toEqual({ event: 'sign_in', outcome: 'already_complete', step: 'callback' });
    // Its stderr may trail the response: give a stray event the time to show up.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(events('sign_in')).toHaveLength(signIns + 2);
  });

  it.skipIf(!PG_URL)('deletes expired tokens, pending sign-ins and old unused clients at boot, logging the counts', async () => {
    const grant = await admin!.query<{ id: string }>(
      `SELECT id FROM ${PG_SCHEMA}.oauth_grants WHERE revoked_at IS NULL LIMIT 1`
    );
    await admin!.query(
      `INSERT INTO ${PG_SCHEMA}.oauth_clients (client_id, data, created_at)
       VALUES ('unused-client', '{"client_id":"unused-client"}', now() - interval '31 days')`
    );
    await admin!.query(
      `INSERT INTO ${PG_SCHEMA}.oauth_tokens (token_hash, kind, grant_id, expires_at)
       VALUES ('expired-token', 'access', $1, now() - interval '1 hour')`,
      [grant.rows[0]!.id]
    );
    await admin!.query(
      `INSERT INTO ${PG_SCHEMA}.oauth_pending_sign_ins
         (id_hash, client_id, redirect_uri, code_challenge, csrf_hash, browser_key_hash, hub_pkce_verifier, expires_at)
       VALUES ('expired-pending', 'c', 'https://a/cb', 'ch', 'x', 'y', 'v', now() - interval '1 hour')`
    );
    const exited = new Promise((resolve) => child!.once('exit', resolve));
    child!.kill('SIGTERM');
    await exited;
    const logged = stderr.length;
    await startServer();

    await vi.waitFor(
      () =>
        expect(stderr.slice(logged).join('')).toMatch(
          /OAuth store cleanup: deleted [1-9]\d* expired token\(s\), \d+ ended grant\(s\), 1 unused client\(s\), 1 expired pending sign-in\(s\)/
        ),
      { timeout: 10_000 }
    );
    const left = await admin!.query(
      `SELECT 1 FROM ${PG_SCHEMA}.oauth_clients WHERE client_id = 'unused-client'
       UNION ALL SELECT 1 FROM ${PG_SCHEMA}.oauth_tokens WHERE token_hash = 'expired-token'
       UNION ALL SELECT 1 FROM ${PG_SCHEMA}.oauth_pending_sign_ins WHERE id_hash = 'expired-pending'`
    );
    expect(left.rowCount).toBe(0);
  });

  // The run above deleted all that was due. A statement trigger marks the last step's end.
  it.skipIf(!PG_URL)('writes no cleanup line for a boot run that deletes nothing', async () => {
    await admin!.query(`CREATE TABLE ${PG_SCHEMA}.cleanup_done (at timestamptz)`);
    await admin!.query(
      `CREATE FUNCTION ${PG_SCHEMA}.mark_cleanup_done() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN INSERT INTO ${PG_SCHEMA}.cleanup_done VALUES (now()); RETURN NULL; END $$`
    );
    await admin!.query(
      `CREATE TRIGGER mark_cleanup_done AFTER DELETE ON ${PG_SCHEMA}.oauth_clients
       FOR EACH STATEMENT EXECUTE FUNCTION ${PG_SCHEMA}.mark_cleanup_done()`
    );
    try {
      const exited = new Promise((resolve) => child!.once('exit', resolve));
      child!.kill('SIGTERM');
      await exited;
      const logged = stderr.length;
      await startServer();

      await vi.waitFor(
        async () =>
          expect((await admin!.query(`SELECT 1 FROM ${PG_SCHEMA}.cleanup_done`)).rowCount).toBe(1),
        { timeout: 10_000 }
      );
      // The clients step has committed; give its answer time to reach the server.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(stderr.slice(logged).join('')).not.toContain('OAuth store cleanup');
    } finally {
      await admin!.query(`DROP FUNCTION ${PG_SCHEMA}.mark_cleanup_done() CASCADE`);
      await admin!.query(`DROP TABLE ${PG_SCHEMA}.cleanup_done`);
    }
  });

  // A failed run is caught and logged (step and code only), and the server keeps serving.
  it.skipIf(!PG_URL)('logs a failed boot cleanup and keeps serving', async () => {
    await admin!.query(
      `CREATE FUNCTION ${PG_SCHEMA}.fail_cleanup() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RAISE EXCEPTION 'host=secret-host' USING ERRCODE = '57014'; END $$`
    );
    await admin!.query(
      `CREATE TRIGGER fail_cleanup BEFORE DELETE ON ${PG_SCHEMA}.oauth_clients
       FOR EACH STATEMENT EXECUTE FUNCTION ${PG_SCHEMA}.fail_cleanup()`
    );
    try {
      const exited = new Promise((resolve) => child!.once('exit', resolve));
      child!.kill('SIGTERM');
      await exited;
      const logged = stderr.length;
      await startServer();

      await vi.waitFor(
        () =>
          expect(stderr.slice(logged).join('')).toContain(
            '[xyte-mcp] error: OAuth store cleanup: the clients step failed, retried within an hour: 57014\n'
          ),
        { timeout: 10_000 }
      );
      expect(stderr.slice(logged).join('')).not.toContain('secret-host');
      expect(child!.exitCode).toBeNull();
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    } finally {
      await admin!.query(`DROP FUNCTION ${PG_SCHEMA}.fail_cleanup() CASCADE`);
    }
  });

  it.skipIf(!PG_URL)('keeps and manages a confidential registration across cleanup and restarts', async () => {
    const credentialsFrom = async (command: Promise<{ stdout: string; stderr: string }>) => {
      const output = await command;
      const credentials = JSON.parse(output.stdout) as { client_id: string; client_secret: string };
      expect(credentials.client_id).toBeTruthy();
      expect(credentials.client_secret).toBeTruthy();
      expect(output.stderr).not.toContain(credentials.client_secret);
      expect(output.stderr).not.toContain(sha256(credentials.client_secret));
      return credentials;
    };
    const restart = async () => {
      const exited = new Promise((resolve) => child!.once('exit', resolve));
      child!.kill('SIGTERM');
      await exited;
      await startServer();
    };
    const redirectUri = 'https://connector.example/callback';
    await expect(manageClient('provision', 'Managed connector', 'javascript:alert(1)')).rejects.toMatchObject({
      code: 1, stdout: '', stderr: expect.stringContaining('redirect URI')
    });
    const managed = await credentialsFrom(manageClient('provision', 'Managed connector', redirectUri));
    const { client_id: managedId, client_secret: originalSecret } = managed;
    const dynamicRegistration = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'client_secret_post',
        client_id: managedId,
        managed: true
      })
    });
    expect(dynamicRegistration.status).toBe(201);
    const dynamic = (await dynamicRegistration.json()) as { client_id: string; client_secret: string };
    expect(dynamic.client_id).not.toBe(managedId);
    expect(dynamic.client_secret).toBeTruthy();
    expect(dynamic).not.toHaveProperty('managed');
    const clientRow = (id: string) => admin!.query<{ data: Record<string, unknown>; managed: boolean; created_at: Date }>(
      `SELECT data, managed, created_at FROM ${PG_SCHEMA}.oauth_clients WHERE client_id = $1`,
      [id]
    );
    const dynamicRow = (await clientRow(dynamic.client_id)).rows[0]!;
    expect(dynamicRow).toMatchObject({ managed: false, data: { client_secret_hash: sha256(dynamic.client_secret) } });
    await expect(manageClient('rotate', dynamic.client_id)).rejects.toMatchObject({ code: 1, stdout: '' });
    await expect(manageClient('remove', dynamic.client_id)).rejects.toMatchObject({ code: 1, stdout: '' });
    expect((await clientRow(dynamic.client_id)).rows).toEqual([dynamicRow]);

    const grants = () => admin!.query<{ id: string }>(
      `SELECT id, revoked_at, hub_access_token, hub_refresh_token, hub_refresh_token_hash
         FROM ${PG_SCHEMA}.oauth_grants WHERE client_id = $1`,
      [managedId]
    );
    const stored = (await clientRow(managedId)).rows[0]!.data;
    expect(stored).toMatchObject({ client_secret_hash: sha256(originalSecret), client_secret_expires_at: 0 });
    expect(stored).not.toHaveProperty('client_secret');
    expect((await grants()).rowCount).toBe(0);
    await admin!.query(
      `UPDATE ${PG_SCHEMA}.oauth_clients SET created_at = now() - interval '31 days'
        WHERE client_id = ANY($1::text[])`,
      [[managedId, dynamic.client_id]]
    );
    await restart();
    await vi.waitFor(async () => expect((await clientRow(dynamic.client_id)).rowCount).toBe(0));
    expect((await clientRow(managedId)).rowCount).toBe(1);
    expect(await oauthAnswer(fetch(authorizeUrl(dynamic.client_id, redirectUri)))).toEqual({
      status: 400, error: 'invalid_client'
    });
    expect(await oauthAnswer(fetch(authorizeUrl(managedId, REDIRECT)))).toEqual({
      status: 400, error: 'invalid_request'
    });

    const first = await signIn(managed, redirectUri);
    const callMcp = (token: string) => mcp(token, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect((await callMcp(first.access_token)).status).toBe(200);
    expect((await postForm('/revoke', { ...managed, token: first.refresh_token })).status).toBe(200);
    const revokedGrant = await admin!.query(
      `UPDATE ${PG_SCHEMA}.oauth_grants SET revoked_at = now() - interval '8 days'
        WHERE client_id = $1 AND revoked_at IS NOT NULL`,
      [managedId]
    );
    expect(revokedGrant.rowCount).toBe(1);
    await admin!.query(
      `UPDATE ${PG_SCHEMA}.oauth_tokens SET expires_at = now() - interval '1 hour'
        WHERE grant_id IN (SELECT id FROM ${PG_SCHEMA}.oauth_grants WHERE client_id = $1)`,
      [managedId]
    );
    await admin!.query(
      `INSERT INTO ${PG_SCHEMA}.oauth_clients (client_id, data, created_at)
       VALUES ('second-sweep-sentinel', '{"client_id":"second-sweep-sentinel"}', now() - interval '31 days')`
    );
    await restart();
    await vi.waitFor(async () => expect((await clientRow('second-sweep-sentinel')).rowCount).toBe(0));
    expect((await grants()).rowCount).toBe(0);
    expect((await clientRow(managedId)).rowCount).toBe(1);
    const reconnected = await signIn(managed, redirectUri);
    expect((await callMcp(reconnected.access_token)).status).toBe(200);

    const rotated = await credentialsFrom(manageClient('rotate', managedId));
    expect(rotated.client_id).toBe(managedId);
    expect(rotated.client_secret).not.toBe(originalSecret);
    expect((await clientRow(managedId)).rows[0]!.data).toEqual({
      ...stored, client_secret_hash: sha256(rotated.client_secret)
    });
    const refresh = (secret: string) => postForm('/token', {
      grant_type: 'refresh_token',
      refresh_token: reconnected.refresh_token,
      client_id: managedId,
      client_secret: secret
    });
    expect(await oauthAnswer(refresh(originalSecret))).toEqual({ status: 400, error: 'invalid_client' });
    expect(await oauthAnswer(postForm('/revoke', { ...managed, token: reconnected.access_token }))).toEqual({
      status: 400, error: 'invalid_client'
    });
    expect((await refresh(rotated.client_secret)).status).toBe(200);
    expect((await callMcp(reconnected.access_token)).status).toBe(200);

    const pending = await fetch(authorizeUrl(managedId, redirectUri));
    expect(pending.status).toBe(200);
    const pendingCount = async () => (await admin!.query(
      `SELECT 1 FROM ${PG_SCHEMA}.oauth_pending_sign_ins WHERE client_id = $1`,
      [managedId]
    )).rowCount;
    expect(await pendingCount()).toBe(1);
    const grantId = (await grants()).rows[0]!.id;
    const removal = await manageClient('remove', managedId);
    expect(removal.stdout).not.toContain(rotated.client_secret);
    expect(removal.stderr).toContain(`Removed managed OAuth client ${managedId}. Revoked 1 connection(s). Connection IDs: ${grantId}`);
    expect(removal.stderr).not.toContain(rotated.client_secret);
    expect((await clientRow(managedId)).rowCount).toBe(0);
    expect((await grants()).rows).toEqual([{
      id: grantId,
      revoked_at: expect.any(Date),
      hub_access_token: null,
      hub_refresh_token: null,
      hub_refresh_token_hash: null
    }]);
    expect(await pendingCount()).toBe(0);
    expect((await callMcp(reconnected.access_token)).status).toBe(401);
    expect(await oauthAnswer(fetch(authorizeUrl(managedId, redirectUri)))).toEqual({
      status: 400, error: 'invalid_client'
    });
    expect(await oauthAnswer(refresh(rotated.client_secret))).toEqual({ status: 400, error: 'invalid_client' });
    const logs = stderr.join('') + stdout.join('');
    for (const secret of [originalSecret, rotated.client_secret]) {
      expect(logs).not.toContain(secret);
      expect(logs).not.toContain(sha256(secret));
    }
  }, 15_000);

  it.skipIf(!PG_URL)('removal waits for a grant being inserted by a callback and revokes it', async () => {
    const redirectUri = 'https://connector.example/callback';
    const provisioned = await manageClient('provision', 'Managed connector', redirectUri);
    const managed = JSON.parse(provisioned.stdout) as { client_id: string; client_secret: string };
    const managedId = managed.client_id;
    const { hubUrl, cookie } = await approve(authorizeUrl(managedId, redirectUri));
    const gate = new pg.Client({ connectionString: PG_URL });
    const waiterFor = async (blockingPid: number) => {
      const { rows } = await admin!.query<{ pid: number }>(
        'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [blockingPid]
      );
      expect(rows).toHaveLength(1);
      return rows[0]!.pid;
    };
    let callback: Promise<Response> | undefined;
    let removal: ReturnType<typeof manageClient> | undefined;
    await gate.connect();
    try {
      const { pid: gatePid } = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
      await gate.query('SELECT pg_advisory_lock($1::bigint)', [gatePid]);
      await admin!.query(
        `CREATE FUNCTION ${PG_SCHEMA}.hold_grant_insert() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN PERFORM pg_advisory_xact_lock(${gatePid}::bigint); RETURN NEW; END $$`
      );
      await admin!.query(
        `CREATE TRIGGER hold_grant_insert AFTER INSERT ON ${PG_SCHEMA}.oauth_grants
         FOR EACH ROW EXECUTE FUNCTION ${PG_SCHEMA}.hold_grant_insert()`
      );

      callback = fetch(`${base}/oauth/callback?state=${hubUrl.searchParams.get('state')}&code=hub-code`, {
        redirect: 'manual', headers: { Cookie: cookie }
      });
      void callback.catch(() => {});
      const insertPid = await vi.waitFor(() => waiterFor(gatePid), { timeout: 3_000 });
      removal = manageClient('remove', managedId);
      void removal.catch(() => {});
      await vi.waitFor(() => waiterFor(insertPid), { timeout: 3_000 });
    } finally {
      await gate.end();
      await Promise.allSettled([callback, removal]);
      await admin!.query(`DROP FUNCTION IF EXISTS ${PG_SCHEMA}.hold_grant_insert() CASCADE`);
    }
    const response = await callback!;
    expect(response.status).toBe(302);
    const issuedCode = new URL(response.headers.get('location')!).searchParams.get('code');
    expect(issuedCode).toMatch(/^xmcp_ac_/);
    await removal;
    expect(await oauthAnswer(postForm('/token', {
      grant_type: 'authorization_code',
      code: issuedCode!,
      code_verifier: verifier,
      ...managed,
      redirect_uri: redirectUri
    }))).toEqual({ status: 400, error: 'invalid_client' });
    expect((await admin!.query(
      `SELECT revoked_at IS NOT NULL AS revoked,
              hub_access_token IS NULL AND hub_refresh_token IS NULL AND hub_refresh_token_hash IS NULL AS cleared
         FROM ${PG_SCHEMA}.oauth_grants WHERE client_id = $1`,
      [managedId]
    )).rows).toEqual([{ revoked: true, cleared: true }]);
  }, 15_000);

  it.skipIf(!PG_URL)('refuses a callback whose Hub exchange finishes after its client was removed', async () => {
    const redirectUri = 'https://connector.example/callback';
    const provisioned = await manageClient('provision', 'Managed connector', redirectUri);
    const { client_id: managedId } = JSON.parse(provisioned.stdout) as { client_id: string };
    const { hubUrl, cookie } = await approve(authorizeUrl(managedId, redirectUri));
    const held: Array<() => void> = [];
    heldCodeExchanges = held;
    const callback = fetch(`${base}/oauth/callback?state=${hubUrl.searchParams.get('state')}&code=hub-code`, {
      redirect: 'manual', headers: { Cookie: cookie }
    });
    void callback.catch(() => {});
    try {
      await vi.waitFor(() => expect(held).toHaveLength(1));
      await manageClient('remove', managedId);
    } finally {
      heldCodeExchanges = undefined;
      for (const answer of held) answer();
      await Promise.allSettled([callback]);
    }

    const response = await callback;
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Authorization expired or invalid. Restart the connection.');
    expect(response.headers.get('location')).toBeNull();
    expect((await admin!.query(`SELECT 1 FROM ${PG_SCHEMA}.oauth_grants WHERE client_id = $1`, [managedId])).rowCount).toBe(0);
  });

  // The platform router drops a request after 30 s. Two connections with their own hub tokens,
  // so both cases share one ~25 s wait: a hub that answers after 40 s, and a 401 at 13 s whose
  // refresh answers 13 s later (the deadline fires during the refresh, which must still land).
  it('answers a slow tool call with a timeout under 30 s, keeping the connection, even mid-refresh', async () => {
    const signIn = async (pair: number) => {
      hubPairNumber = pair;
      const token = await connectAgain();
      return { token, connection: events('sign_in').at(-1)!.connection };
    };
    const slow = await signIn(20);
    const refreshing = await signIn(21);
    hubPairNumber = 22; // the pair the refresh hands out
    hubCallDelays.set('xoat_20', 40_000);
    hubCallDelays.set('xoat_21', 13_000);
    expiredHubTokens.add('xoat_21');
    refreshDelayMs = 13_000;
    const listDevices = (token: string) =>
      mcp(token, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } }
      });
    const timedCall = async (token: string) => {
      const startedAt = performance.now();
      const response = await listDevices(token);
      const body = (await response.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
      return { status: response.status, body, ms: Math.round(performance.now() - startedAt) };
    };
    try {
      const results = await Promise.all([timedCall(slow.token), timedCall(refreshing.token)]);
      for (const { status, body, ms } of results) {
        expect(status).toBe(200);
        expect(body.result?.isError).toBe(true);
        expect(body.result?.content?.[0]?.text).toContain('did not finish within the time limit');
        expect(body.result?.content?.[0]?.text).toContain(
          'Wait a few seconds and try again, or narrow the request (for example a filter or a smaller page).'
        );
        expect(ms).toBeGreaterThan(24_000);
        expect(ms).toBeLessThan(30_000);
      }
      // The refresh lands after the timeout answer and is saved: no outcome unknown, no revoke.
      await vi.waitFor(
        () =>
          expect(events('hub_refresh').filter((line) => line.connection === refreshing.connection)).toEqual([
            expect.objectContaining({ outcome: 'ok' })
          ]),
        { timeout: 5_000 }
      );
    } finally {
      hubCallDelays.clear();
      expiredHubTokens.clear();
      refreshDelayMs = 0;
      hubPairNumber = 1;
    }
    const sentWith = (token: string) =>
      hub.requests.filter(
        (request) => (request.headers as Record<string, string>).authorization === `Bearer ${token}`
      ).length;
    // A retry with the new token would follow the refresh at once; the timed-out call sends none.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sentWith('xoat_22')).toBe(0);
    // Exactly the first attempt and one retry after its 15 s per-attempt timer; the deadline
    // (25 s) aborts that retry and stops any further one.
    expect(sentWith('xoat_20')).toBe(2);
    expect(events('tool_call').slice(-2)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connection: slow.connection, outcome: 'error', reason: 'timeout' }),
        expect.objectContaining({ connection: refreshing.connection, outcome: 'error', reason: 'timeout' })
      ])
    );

    for (const { token } of [slow, refreshing]) {
      const response = await listDevices(token);
      expect(((await response.json()) as { result?: { isError?: boolean } }).result?.isError).toBeFalsy();
    }
    expect(sentWith('xoat_22')).toBe(1);
    const ended = [slow.connection, refreshing.connection];
    expect(events('revoke').filter((line) => ended.includes(line.connection))).toEqual([]);
  }, 45_000);

  // OPERATIONS.md: a tool call whose hub token refresh fails logs reason auth or network, no status.
  it('logs a tool call whose hub refresh gets invalid_grant as reason auth, with no status', async () => {
    hubExpiresIn = 30; // this sign-in's hub token starts inside the refresh window
    const token = await connectAgain();
    hubExpiresIn = 3600;
    invalidGrantNextRefresh = true;
    try {
      const line = await loggedToolCall({ key: 'organization.devices.getDevices' }, token);
      expect(line).toMatchObject({
        endpoint: 'organization.devices.getDevices',
        outcome: 'error',
        reason: 'auth'
      });
      expect(line).not.toHaveProperty('status');
      expect(line).not.toHaveProperty('error_code');
      expect(events('hub_refresh').at(-1)).toMatchObject({ connection: line.connection, outcome: 'invalid_grant' });
    } finally {
      invalidGrantNextRefresh = false;
    }
  });

  it('logs a tool call whose hub refresh cannot reach the hub as reason network, with no status', async () => {
    hubExpiresIn = 30;
    const token = await connectAgain();
    hubExpiresIn = 3600;
    const { port: hubPort } = hub.server.address() as { port: number };
    hub.server.closeAllConnections();
    await new Promise<void>((resolve) => hub.server.close(() => resolve()));
    try {
      const line = await loggedToolCall({ key: 'organization.devices.getDevices' }, token);
      expect(line).toMatchObject({
        endpoint: 'organization.devices.getDevices',
        outcome: 'error',
        reason: 'network'
      });
      expect(line).not.toHaveProperty('status');
      expect(line).not.toHaveProperty('error_code');
      expect(events('hub_refresh').at(-1)).toMatchObject({
        connection: line.connection,
        outcome: 'unreachable',
        error_code: 'ECONNREFUSED'
      });
    } finally {
      await new Promise<void>((resolve) => hub.server.listen(hubPort, '127.0.0.1', resolve));
    }
  });

  // The request that started the refresh is gone (client hung up), so only
  // drain() stands between SIGTERM and an exit that loses the rotated pair.
  // Windows has no SIGTERM: kill() ends the child at once, so there is no shutdown to observe.
  it.skipIf(process.platform === 'win32')('on SIGTERM, waits for an in-flight hub refresh, then exits cleanly', async () => {
    hubExpiresIn = 30; // this sign-in's hub token starts inside the refresh window
    const token = await connectAgain();
    hubExpiresIn = 3600;

    heldRefreshes = [];
    // A raw request, so hanging up really closes the socket under it.
    const call = httpRequest(`${base}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}` }
    });
    call.on('error', () => undefined);
    call.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'xyte_api_read', arguments: { key: 'organization.devices.getDevices' } }
      })
    );
    await vi.waitFor(() => expect(heldRefreshes).toHaveLength(1));
    call.destroy();

    const exited = new Promise<number | null>((resolve) => child!.once('exit', resolve));
    child!.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(child!.exitCode).toBeNull(); // still waiting on hub

    for (const answer of heldRefreshes!) answer();
    heldRefreshes = undefined;
    expect(await exited).toBe(0);
    expect(stderr.join('')).toContain('SIGTERM');
    expect(stderr.join('')).not.toContain('lost at shutdown');
  });

  // Last: by now the fake hub has seen every kind of call the server makes.
  it('sent the rate bucket secret on every hub call, and never logged it', () => {
    const grantTypes = hub.requests.map((request) => new URLSearchParams(request.body as string).get('grant_type'));
    expect(grantTypes).toContain('authorization_code');
    expect(grantTypes).toContain('refresh_token');
    const urls = hub.requests.map((request) => request.url as string);
    expect(urls).toContain('/oauth/revoke');
    expect(urls.some((url) => url.startsWith('/core/v1/organization/'))).toBe(true);
    for (const request of hub.requests) {
      expect((request.headers as Record<string, string>)['x-mcp-rate-bucket-secret'], String(request.url)).toBe(
        RATE_BUCKET_SECRET
      );
    }
    expect(stderr.join('')).not.toContain(RATE_BUCKET_SECRET);
    expect(stdout.join('')).not.toContain(RATE_BUCKET_SECRET);
  });
});
