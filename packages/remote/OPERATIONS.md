# Operating the hosted server

The one hub setting to check before launch, how to stop the hosted MCP server, how to cut off
one organization or one connection, what it logs, and which alerts to set up. It assumes the
Heroku deployment from the [README](../../README.md#deploy-it). `<app>` is the Heroku app name.

Who acts: the on-call engineer with access to the hosting app; "Before launch" also needs
someone with a hub console in that hub environment. The names and the alert targets are in the
internal runbook, not here.

**Connection** in this document means one MCP grant: one user who signed in through one
client (for example, one person's claude.ai connector). It is not the hub's org-level
"connected app". The `connection` field in the logs is the grant's id.

## Before launch

Needs a hub console in the hub environment this server talks to, once per environment.

- First check you have the right application: `rake "oauth:show[<hub OAuth client id>]"` (its
  client id is the value of `XYTE_MCP_HUB_OAUTH_CLIENT_ID`). Its `redirect_uris` must hold the
  origin of `XYTE_MCP_ISSUER_URL` (no trailing slash) + `/oauth/callback`. If not, it is the wrong
  application: fix the client id before you change anything.
- Turn on each signed-in user's own access with
  `rake "oauth:set_signed_in_user_access[<hub OAuth client id>,on,<your name>]"`; a new
  registration can set it at once (see "Registering at hub" in the
  [README](../../README.md#oauth-21)).
- Read it back with `oauth:show` before you open sign-in to non-administrators. It must print
  `acts_with_signed_in_user_access: true`; if it prints `false`, run the previous step again.
- This read-back is the only gate: the server does not check the setting, and sign-in and the
  health check work without it. Without it, every member the connection's sign-in policy admits
  acts as the organization (admin-only actions included). Check again after any hub-side change
  to the app; a new registration gets a new client id with the setting off.
- These rake tasks come with the hub's hosted-MCP release. On an older hub, turn the setting on
  and read it back in a Rails console instead (see "Registering at hub" in the
  [README](../../README.md#oauth-21)).

## Kill switch: stop the whole server

```bash
heroku maintenance:on -a <app>    # stop
heroku maintenance:off -a <app>   # start again
```

- It works at once, with no deploy.
- Heroku's router answers `503` on every path, `/healthz` too. So the "server down" alert
  fires. This is expected.
- It is safe for users. A `503` is not a `401` and not `invalid_grant`, so clients keep
  their tokens and nothing is revoked. When you switch it off, connections work again
  without a new sign-in, as long as the stop is shorter than the token lifetimes: MCP access
  tokens live 1 hour and refresh tokens 30 days (clients refresh on their own).
- A stop does not extend a connection. Every connection ends 90 days after its sign-in, however
  often it is used: the hub refresh chain behind it keeps the expiry of the first sign-in (see
  [the 90-day end](#the-90-day-end)).

Accepted limits:

- No `Retry-After` header, so clients cannot know when to try again.
- Users cannot disconnect from their client during the stop (the revoke call also gets `503`).
- A sign-in in progress fails. The user starts it again after the stop.

Do **not** use hub's `oauth:disable` as a kill switch. `oauth:enable` does not bring the
grants back: every connection stays revoked and every user must sign in again. Use it only as
the last resort, to cut the whole app off permanently at the hub.

## Cut off one organization

An admin of that organization disconnects the app in the hub, under **Connected apps**. This
ends the connection of every member of that organization. To connect again, an admin must
approve the app again.

The hub shows **Connected apps** to every organization that has approved the app (its hub
grant is active), so no flag is needed. A user who disconnects from their client does not
change this. Once an admin disconnects the app there (or the hub grant is revoked another
way), the screen hides again, unless the partner has the `connected_apps` feature flag on. When no admin of the organization is available, the steps
for support are in the hub's internal runbook (`docs/remote_mcp_support_runbook.md`).

## Cut off one connection

Run one statement on the MCP database (`heroku pg:psql -a <app>`), with the `connection` id
from the logs:

```sql
UPDATE oauth_grants
   SET revoked_at = now(), hub_access_token = NULL, hub_refresh_token = NULL,
       hub_refresh_token_hash = NULL
 WHERE id = <connection> AND revoked_at IS NULL;
```

This is the same change the server makes when a client disconnects (the table's `CHECK`
needs `revoked_at` set when the hub tokens are removed). It works on the next request: the
client gets a `401` and its refresh fails. A hub call already running can still finish.

The user can sign in again and get a new connection. It does not sign the user out at the
hub. To keep them out, cut off the organization (above).

This cut-off writes no `revoke` event: only the server writes those. Record it, with the
`connection` id, in the ticket or the runbook, so the next person searching the logs for why
the connection ended finds the reason. Record there too whatever you may need from its row
later (user, organization): the cleanup deletes the row about a week after its last token
expires (see "Cleanup of old rows").

## Log events

Besides plain `[xyte-mcp] ...` lines, the server writes one JSON line per event to stderr.
The event lines are the ones whose message starts with `{`; a query parses only those. They
carry no time or level of their own: the platform's line prefix (`app[web.1]:` on Heroku)
gives the time. The lines never hold a token, a request or response body, an email or a tool
argument value. Only schema or catalog names, value types and counts of extra arguments
can appear in argument diagnostics. A field without a value is left out.

### Optional event export

For Coralogix EU1, configure both `XYTE_MCP_CORALOGIX_APPLICATION` and
`XYTE_MCP_CORALOGIX_KEY` at startup. Use a dedicated Send-Your-Data key and an
application label of 1–64 letters, digits, hyphens, underscores or dots, beginning
with a letter or digit. Without both settings export is off. Remove the key and
restart to stop export. Keep this separate from any platform drain to avoid duplicates.

The server posts a filtered copy of `mcp_request`, `tool_call`, `sign_in`, `hub_refresh`
and `revoke` to `https://ingress.eu1.coralogix.com/logs/v1/singles` under subsystem
`web`. It sends known labels, timing, status, the request UUID and verified account
and connection identifiers where available. Restrict access and retention accordingly.
Argument diagnostics are limited to predefined categories, fields and types. Raw registration
IDs, HTTP headers, argument shapes, error codes from exceptions or response bodies,
process crash details and plain text stay local. The original stderr stream is unchanged.

Check a controlled request against the same UUID in both places. Delivery is best effort.
There is one batch in flight and space for 100 more events. Each batch waits 250 ms before
sending and times out after two seconds. Failures, queue overflow or process exit can lose
events. There are no retries or shutdown delays. A dropped batch or full queue emits a
fixed warning on stderr at most once per minute. Use platform monitoring for delivery
gaps and service health.

### Trace a support request

The OAuth server traces requests to `/mcp` by default. Set `XYTE_MCP_TRACE=0` to
disable transport events and propagation. Static bearer tests require `1` for local events.
Only OAuth tool requests propagate an ID to Hub. Refresh and revoke use the connection ID
for diagnosis, since a refresh may serve several concurrent requests.
Only the first 429 response per key per window is traced. Use router counts for total throttled traffic.
The existing `tool_call` log remains available either way. The internal Hub support runbook links to the
restricted dashboard configuration, collector and saved queries for service and tenant health.

1. Ask for the organization, member, client and approximate time with timezone. Resolve
   the Hub IDs through Server Admin. Filter `mcp_request` by `organization` and `user`,
   then by `connection`. A connection spans many chats. A successful `tools/list` proves
   discovery. If no `tools/call` follows, check the time range, connection and log coverage.
   The server cannot tell why a client stopped.
2. Follow the fresh `request_id` on each request through `mcp_request` and `tool_call`.
   Transport `status` is the MCP HTTP response. Tool `status` is the final Hub HTTP status.
   Check `stage`, `handled`, `outcome`, `reason` and `rpc_code` even on HTTP 200.
   `handled` records a completed handler by response close. For an aborted connection,
   a tool may still finish later. `validation_reason`, `validation_field` and `expected_type`
   describe rejected input when known. Unknown field names and argument values are omitted.
3. For authenticated Hub API traffic, configure the same rate bucket secret on both
   services. The server sends `X-MCP-Request-Id` to the configured Hub origin with that
   secret. Each attempt shares the MCP ID and retains its own Hub `request_id`.
   First verify the deployed Hub supports the `mcp_request_id` column and filter.
   Older versions may ignore the filter and return unrelated rows.
   As an administrator in the affected organization, use
   `GET /ui/api_call_logs?mcp_request_id=<uuid>` after the log worker has run. Confirm
   the OAuth application, user and all matching rows. There is no row for discovery,
   pre-Hub validation errors or unauthenticated requests. A missing row alone cannot
   distinguish a service outage, worker delay or a missing or mismatched secret.
4. For authentication failures before verification, search by time and `stage=auth`. No
   organization or user is known at that point. Failures before Express require router
   logs. For refresh and revocation history, use the connection and the events below.

Set `XYTE_MCP_TRACE_COPILOT_CLIENT_ID`, `XYTE_MCP_TRACE_CHATGPT_CLIENT_ID` and
`XYTE_MCP_TRACE_CLAUDE_CLIENT_ID` to comma-separated, independently verified MCP OAuth
registration IDs for this deployment. Use the registration associated with a confirmed
sign-in, never a client secret, an app name, a User-Agent or the Hub OAuth client ID.
Check mappings after reconnects and remove retired registrations. Only verified grants
get a client label. Unmapped or ambiguous IDs are `unknown`. Labels are diagnostic
only and confer no permissions. The `client` field of older `sign_in` failures has a
different meaning (registration ID), so scope client charts to the two request events.

### Reading a request trace

`stage` is the last point reached when the response closes.

| Stage | Meaning |
| --- | --- |
| `auth` | Identity lookup, including a missing or refused bearer. No verified identity yet. |
| `http` | Identity verified. Includes rate checks and the HTTP method check. |
| `body` | Reading or checking the request body. |
| `transport` | Passed to the SDK transport for content negotiation and envelope checks. |
| `sdk` | SDK reply without a completed tool handler, including discovery and early rejections. |
| `tool` | The handler reported its result. |

Both events below can carry a server-generated UUID (`request_id`) and the verified
`client` label (`copilot`, `chatgpt`, `claude` or `unknown`) when tracing is on.
Validation fields appear on `mcp_request` for SDK rejections and on `tool_call` for
handler refusals. Join by `request_id` to see both sides.

| Validation field | Values when known |
| --- | --- |
| `validation_reason` | `missing_parameter`, `wrong_type`, `invalid_value`, `unsupported_filter`, `unsupported_path`, `unsupported_body`, `unsupported_fields`, `wrong_tool` |
| `validation_field` | `arguments`, a schema field such as `key`, `readOnly`, `search`, `path`, `query`, `fields`, `body`, or a catalog name in `path.<name>` or `query.<name>` |
| `expected_type` | `object`, `boolean`, `string`, `string_array`, `string_or_number` or `string_or_number_or_boolean` |

For `handled=true`, `reason` uses the `tool_call` vocabulary below. In particular,
`auth` points to a failed Hub refresh or ended sign-in. For earlier failures, use this table.

| Request reason | Trigger |
| --- | --- |
| `missing_token`, `invalid_token` | HTTP 401 without or with an authorization header, respectively. |
| `unavailable`, `rate_limit`, `post_only` | Service temporarily unavailable (503), limit reached (429), or unsupported HTTP method (405). |
| `body_too_large`, `body_read_failed`, `invalid_json`, `batch` | Size limit, body read failure, JSON parse failure, or a refused batch. |
| `unsupported_media_type`, `not_acceptable`, `unsupported_protocol` | Content type or encoding rejected, Accept header rejected, or unsupported protocol version. |
| `invalid_envelope`, `missing_rpc_id` | Malformed JSON-RPC message, or a known request method acknowledged as a notification (202) without an ID. |
| `method_not_found`, `invalid_params` | RPC method unavailable (-32601) or invalid parameters (-32602). |
| `unknown_tool`, `invalid_arguments`, `sdk_rejected` | Tool unavailable, malformed arguments, or other SDK tool rejection. |
| `internal_error` | Internal server failure. |

### Event fields

For `xyte_api_read` list responses and `unsupported_fields` failures, local and exported
`tool_call` events include `hub_requests` (Hub client calls before internal retries),
`has_total_count` (a valid total supplied by Hub at the top level or in `page_info`,
including capped totals and excluding inferred ones), and `projected` (field selection requested).
These three fields exclude filter values, requested names and counts of matching rows.
`validation_field` can separately identify an argument or a known parameter.
When a requested projection fails, `reason=validation` and `validation_reason=unsupported_fields`
can accompany a successful Hub status. A malformed device statistic on HTTP 200 is an
`exception` with local `error_code=unexpected_response`.

For exact `tools/list` log filters, include `xyte_count_devices` after `xyte_api_read` and
before the optional `xyte_api_write`. Prefer checking membership over matching the whole string.
Each read requests one page. The client can request subsequent pages separately.

| Event | When | Fields |
| --- | --- | --- |
| `mcp_request` | A traced HTTP response closes, including an early failure or disconnect | `request_id`, `client` and validation fields above. Verified OAuth IDs `organization`, `user`, `connection`. Last `stage` and optional `reason` as above. `http_method`, HTTP `status` on completed responses, numeric `rpc_code` on an observed error, `outcome` (`ok`, `error`, `aborted`), `duration_ms` from ingress. `method` and `tool` are recognized names or `unknown`. `tools` lists advertised names. `arguments` describes the container type or schema names and types, `extra_arguments` counts unrecognized keys. `handled` and `is_error` indicate handler completion and tool error when known. `protocol_header`, `requested_version`, `negotiated_version` use supported protocol versions or `other`. `accepts_json`, `accepts_sse` flag the advertised media types. `diagnostic_error=true` means inspection failed and method, tool or validation fields may be incomplete. |
| `tool_call` | A successful write with an incomplete reply carries `body_lost` (`timeout` or `network`) in local logs only. Every tool call that reaches a tool handler (calls the MCP library rejects first are visible only in the transport event; on a read-only server that includes `xyte_api_write`, which it does not list) | `request_id`, `client`, `hub_requests`, `has_total_count`, `projected` for list reads and projection errors, `validation_reason`, `validation_field`, `expected_type` when known (values in [Reading a request trace](#reading-a-request-trace)). `connection`, `organization` (hub tenant id), `user` (hub user id) — OAuth mode only; `tool` (`xyte_endpoints_list`, `xyte_endpoint_describe`, `xyte_api_read`, `xyte_count_devices` or `xyte_api_write`; before 0.6.0 one `xyte_api_call` did both, so a saved query on `tool="xyte_api_call"` no longer matches); `endpoint` (catalog key of the hub request, or of the endpoint a refusal named; never an unknown key the caller sent); `status` (final hub HTTP status; absent when there was no hub call, no answer, or a failed hub token refresh — see below); `outcome` (`ok` or `error`; a tool that throws is `error`); `reason` on every `error` line, never on `ok` (an error result whose tool gave no reason is logged as `exception`): `http` (hub answered with an error status), `network` or `timeout` (no hub answer: on the tool's own hub request, which the line's `endpoint` names, the write may still have landed; with no `status`, when it came from a hub token refresh (see below), a busy sign-in or a restarting server, the tool's hub request was never sent; `timeout` is also the 25 s limit on a whole tool call, counted from the request's arrival: it can come before the tool's hub request was sent (nothing sent, e.g. while the call waits on a hub token refresh, which carries on and writes its own `hub_refresh` line, possibly `ok`) or while that request is in flight (a write may have landed); the line carries the `endpoint` either way), `auth` (the hub refresh was refused (including rate-limited or a paused app) or the sign-in ended; no status, see below), `validation` (an argument was refused after a successful read for `unsupported_fields`, otherwise before any hub call, including a key sent to the wrong tool: one that makes a change sent to `xyte_api_read` on a write-enabled server, or one that only reads sent to `xyte_api_write`; and `xyte_endpoint_describe` of a key that makes a change on a read-only server), `write-blocked` (a change refused by the write policy: a key that makes a change sent to `xyte_api_read` on a read-only server, or a DELETE without `confirm`), `unknown-endpoint`, `config` (no credential for that endpoint), `exception` (an error that is not one of the server's own kinds — for example a database error while reading the sign-in — or a bug); `error_code` (on `http`: hub's `error_code` from the error body, e.g. `no_access_to_resource`, only when it is lowercase letters, digits and `_`, starting with a letter, at most 64 characters; on `exception`: the error's own code, e.g. a Postgres SQLSTATE such as `28P01` or `ECONNRESET`, which tells a database or network failure from a bug, or else its class name, e.g. `TypeError`, so a bug is visible; only when it is letters, digits and `_`, at most 64 characters; never a message or other body text; `hub_refresh` lines use `error_code` too (for a connect errno), so a query on it filters on `event` = `tool_call`); `duration_ms` (from the tool handler's start, not from the request's arrival: a call stopped by the 25 s limit shows a little under 25000) |
| `sign_in` | The end of a sign-in | `outcome`: `ok` (with `connection`, `organization`, `user`), `denied` (the user said no on our consent page or at the hub), `already_complete` (a repeat from a browser whose sign-in already finished, below; with `step`: `callback` or `consent`, the request that repeated), `failed` (with `reason`, below); `client` (the registered client id) on `denied` and `failed` when the sign-in got far enough to know it; `live_sign_ins` (sign-ins in progress at the time) on `failed` `ip_limit` and `pool_full` |
| `hub_refresh` | The server refreshes a hub token | `connection`, `organization`, `user`; `outcome`: `ok`, `rate_limited` (hub `429`, the connection is kept), `rejected` (other hub `4xx` (not `429`, not `401` `invalid_client`), or a `3xx`: token requests never follow a redirect; the connection is kept), `client_rejected` (hub `401` `invalid_client`: the hub refuses this server's own OAuth client; the connection is kept and its refreshes pause for 5 minutes, see [Hub refuses this server's OAuth client](#hub-refuses-this-servers-oauth-client)), `unreachable` (the DNS lookup or connect failed, before the request was sent — decided by where the error came from, not its code alone: the hub never saw it, the connection is kept and the call fails with a retryable error; `error_code` names it, e.g. `ECONNREFUSED`, `ENOTFOUND`, or a connect timeout: `UND_ERR_CONNECT_TIMEOUT`, or `ETIMEDOUT` during a dual-stack connect), `invalid_grant` (the hub chain is dead), `unknown` (a request timeout, a network error after the request was sent, hub `5xx` or an unreadable answer: the connection ends); `hub_status` when known |
| `process_crash` | The server process ends on an error; the platform restarts it | `reason`: `unhandled_rejection` or `uncaught_exception` (an error nothing handled), `listener_error` (the HTTP listener failed after boot, e.g. `EMFILE`), `startup` (boot failed for a reason other than configuration, e.g. `EADDRINUSE`; a configuration error keeps its plain `[xyte-mcp] error:` line and hints); `error_code` (the error's own code, e.g. `ECONNRESET`, else its class name, e.g. `TypeError`; `unknown error` for a thrown value that is not an Error, with no `stack`); `value_type` (for such a value: its type, e.g. `string`, or its class name); `kind` (for one of the server's own errors: its kind, e.g. `network`); `cause_code` (the code of the error's `cause`, when it has one); `stack` (up to 5 `at …` frames, the server's own before `node_modules` and Node's internals, joined with ` \| `). Never the error's message or the value |
| `revoke` | A connection ends | `connection`, `organization`, `user`; `reason`: `client` (the user disconnected), `invalid_grant` (the hub chain is dead), `refresh_unknown` (the refresh outcome was unknown), `hub_save_failed` (the hub refresh worked but the new tokens could not be saved, after retries: the connection is revoked rather than left holding the old, now used token), `unreadable_token` (its stored hub tokens could not be decrypted on read: an unknown key, a tampered or plain-text value). Not written for the operator's SQL cut-off or the managed client removal command, nor by a hub refresh that finds the connection already ended, nor per connection by the boot sweep of plain-text or malformed tokens (one `[xyte-mcp]` line with their count) or by schema version 2's one-time sign-out of every connection |

A repeat of a callback that succeeded, or a re-posted Approve or Deny, from the same browser
within 10 minutes (a reload, the back button), is not a failure: it gets a "This sign-in is
already complete" page, changes nothing, and writes `sign_in` `already_complete`, with `step`
naming the request (`callback` or `consent`). That page answers any request carrying a `done`
flow cookie, so `already_complete` also counts probes with a self-set cookie; many of them at
once point at a script, not at users reloading.

`sign_in` `failed` reasons:

- `expired`: the sign-in link is unknown or older than 10 minutes, or was already used: a
  hub callback replayed from another browser (one without the `done` cookie), or one
  arriving while the first is still being processed. Also an Approve or Deny on a sign-in
  used or expired between the consent page and the click, a hub callback that lost the race
  for the sign-in to another instance, and a sign-in whose hub PKCE verifier this instance cannot decrypt, logged as
  `[xyte-mcp] error: pending sign-in unreadable: <reason> (key id …)` (`XYTE_MCP_TOKEN_KEY`
  changed mid-sign-in without the old key as `XYTE_MCP_TOKEN_KEY_PREVIOUS`; the user starts
  the sign-in again). The user sees "Authorization expired". A repeat from the browser that
  finished the sign-in is not `expired` but `already_complete` (above).
- `client_unregistered`: the registration disappeared while the hub sign-in was in progress.
  The callback ends on the expired page without saving a new connection or issuing a code.
- `csrf`, `cookie`: the consent form or the hub callback did not come from the browser that
  opened the consent page. One-off: a user switched browsers. Many: someone is forging them.
- `not_approved`: the hub callback came for a sign-in nobody approved on our consent page.
- `hub_error`: the hub answered with an error other than `access_denied`.
- `exchange`: the hub code exchange or saving the connection failed (an `[xyte-mcp] error:
  hub sign-in failed` line has the detail).
- `store`: `/authorize` could not save the new sign-in (the database is down or slow); the
  client gets a `server_error` redirect. An `[xyte-mcp] error: authorize:` line has the
  error code. Not to be confused with `pool_full`.
- `pool_full`: the global cap. 10,000 sign-ins in progress, counted across all instances,
  answer `/authorize` with `503` "Too many sign-ins in progress"; a slot frees when one of
  them finishes or expires (10 minutes). The event carries `live_sign_ins`, the number in
  progress at the time.
- `ip_limit`: the per-IP cap, which applies only while 1,000 or more sign-ins are in progress
  across all instances (normal traffic stays below that, so a shared network or repeated
  reloads lock nobody out). Then 20 sign-ins in progress from one IP (an IPv6 address counts
  by its /56) answer the next `/authorize` from it with `429` "Too many sign-ins in progress
  from your network" and `Retry-After: 600`; a slot frees when one of them finishes or
  expires (10 minutes). The event carries `live_sign_ins`, the number in progress at the
  time. The database stores a SHA-256 of the IP key, not the IP; the event names the
  client, never the IP or its hash.
  The IP is the last `X-Forwarded-For` hop (Express `trust proxy` is 1, the platform
  router): if a CDN or another proxy is ever put in front of the hostname, raise the
  trust-proxy hops, or every user shares one key.
- `error`: an unexpected failure (a stack trace is on the line above).

A refused authorization code at `/token` (unknown, expired, already used, its connection
ended, or issued to another client) answers `400` `invalid_grant` with the same description
every time, so the answer tells nothing about which. Only a code presented by a client it was
not issued to writes a line: `[xyte-mcp] error: token: authorization code presented by another
client (client <client_id>)`, naming the presenting client, never the code or the connection;
the code stays usable by its own client. One-off: a client bug; many: someone is trying codes
taken from other clients.

When a tool call's hub token refresh fails (because the token was due, or the hub rejected
it), the `tool_call` line has `outcome` `error`, no `status`, and `reason` `auth` (the hub
refused the refresh, its client is refused or paused, or the sign-in ended) or `network` (the hub
could not be reached, or the sign-in was busy or the server restarting). The detail is on the
`hub_refresh` line of the same `connection` just before it; concurrent calls of one connection
share one refresh, so they share that one `hub_refresh` line (`unreachable` there means the DNS lookup or
connect failed, so the request was never sent; the connection is kept and the next call
retries); if there is none, the connection may be inside a refresh pause: look for that
connection's earlier `client_rejected` line, or its `hub_refresh_blocked_until` (see
[Hub refuses this server's OAuth client](#hub-refuses-this-servers-oauth-client)); otherwise
look for that grant's `grant lock transaction failed for a hub refresh` line (below); failing
that, the connection ended mid-call (`auth`: its `revoke` line, or an operator cut-off) or the
server was shutting down (`network`). A `timeout` with an `endpoint` but no `status` can be the
25 s tool-call limit hit while the call waited on such a refresh: that connection's
`hub_refresh` line may still say `ok`, and its next call uses the new tokens.

One connection's hub refresh runs once at a time across all server processes (a Postgres row
lock); a revoke of the connection waits for it too. A call that waits longer than the hub
timeout plus 5 s (20 s by default) for the lock fails with a retryable error ("This Xyte
sign-in is busy") and an `[xyte-mcp] error: grant <id>: grant lock transaction failed for a
hub refresh (<code>)` line (`55P03` for the lock wait; another code when the lock's database
transaction failed some other way); nothing was sent to the hub, and the connection is kept.
When all 3 lock connections of the process are busy, the call first waits up to 10 s for one,
so the worst case is about the hub timeout plus 15 s; a failed wait for a connection shows the
code literally as `Error`. A disconnect that cannot get the lock in that time answers `500`,
with an `[xyte-mcp] error: grant <id>: grant lock transaction failed for a revoke (<code>)`
line; the connection is not revoked, and the client may retry. During shutdown a disconnect
answers `400` `temporarily_unavailable`, with no log line. Whichever of these waits runs, a tool
call ends as `timeout` 25 s after its request arrived; the wait itself carries on.

While the hub drops connection attempts (no answer at all, rather than a refusal), every call
of a connection due for a refresh holds one of the 3 lock connections for about 10 s (the
connect timeout) and ends `unreachable`. Other calls may then get "This Xyte sign-in is busy",
and a disconnect may answer `500` as above, until the hub answers again. Keeping the connection
on a connect timeout needs `XYTE_MCP_TIMEOUT_MS` above about 11 s (undici's connect timeout is
10 s); with a lower value the request timeout fires first, the outcome is `unknown`, and a
silent hub ends connections as before.

Saving the new tokens after a hub refresh is retried while the lock is held, and if every try
fails the connection is revoked under the same lock (`hub_save_failed`). Only when the lock's
own database connection or its commit fails is the lock released before the tokens are safe:
the save is then retried outside it, and another process may meanwhile send the stored,
already used token and end that connection. If the database is fully down, so that neither
saving the new tokens nor revoking the connection works, the new tokens live only in that
process's memory (an `[xyte-mcp] error: ERROR grant <id>: could not save rotated hub tokens`
line) until a later refresh saves them; a restart before the save loses them.

Two more `[xyte-mcp] error: ERROR grant <id>:` lines mean the stored token may be one hub has
already used, so that connection may end on its next refresh:
`could not revoke the grant after a failed hub refresh` (the hub refresh failed or its new
tokens could not be saved, and the database refused the revoke too), and
`rotated hub tokens lost at shutdown` (new tokens held in memory were never saved).
The client-refusal line `hub rejected this server's OAuth client` uses the same
`ERROR grant <id>:` prefix but means something else: a configuration or hub OAuth application
problem, with the stored tokens intact (see
[Hub refuses this server's OAuth client](#hub-refuses-this-servers-oauth-client)).

Each server process holds up to 8 Postgres connections: 5 for requests and 3 for the refresh
lock; at boot it first holds 1 for the schema check, closed before the other 8 open. The release
phase holds 1 while it runs. So the peak is dynos × 8 + 1 during the release (the old dynos hold
theirs), and about 2 × dynos × 8 during a preboot or rolling deploy, while old and new dynos
overlap. Check both against the Postgres plan's connection limit before scaling.

### Hub refuses this server's OAuth client

When the hub answers a refresh with `401` `invalid_client`, it refuses this server's own OAuth
client: its OAuth application for this server is disabled, `XYTE_MCP_HUB_OAUTH_CLIENT_SECRET`
is wrong (for example during a client-secret rotation), or `XYTE_MCP_HUB_OAUTH_CLIENT_ID` is
wrong. The hub sends the same answer to every connection, and a wrong secret must not end
every sign-in, so the connection is kept and its stored refresh token is
unchanged. That connection then sends the hub no refresh for 5 minutes (stored per connection
in the database, so every instance honours it). During a rolling deploy, or after a rollback
to a build before schema version 7, an older instance ignores the pause and still sends a
refresh per call (logged as `rejected` with `hub_status` `401`). The tool call, and every
call of that connection during the pause, fails with "Xyte has switched off this connection
for now." and the hints "Nothing is wrong on your side, and reconnecting now will not help.",
"Try again later. If you are then asked to sign in again, reconnect the Xyte connector." and
"For details, contact Xyte support." Each first refusal writes one
`hub_refresh` event with `outcome` `client_rejected` and one line, per connection per pause:

```
[xyte-mcp] error: ERROR grant <id>: hub rejected this server's OAuth client (401 invalid_client) on refresh; refreshes for this connection paused for 300 s. Check that the hub OAuth application is enabled and that the server's hub client id and client secret are current.
```

Calls during the pause write no further `hub_refresh` event or error line (their `tool_call`
line still has `outcome` `error`). Recovery depends on the cause:

- A wrong client secret or client id: set `XYTE_MCP_HUB_OAUTH_CLIENT_SECRET` (or
  `XYTE_MCP_HUB_OAUTH_CLIENT_ID`) to the hub's current value. Connections then recover by
  themselves within 5 minutes, with no new sign-in: after the pause, the next call refreshes
  with the same refresh token.
- A disabled hub OAuth application: disabling it at the hub revokes every token the hub issued
  to it, and enabling it again does not restore them. While it is disabled, connections pause
  as above. Once it is enabled again, each connection's next refresh gets `invalid_grant`, the
  connection ends (a `revoke` with reason `invalid_grant`, so expect a
  [revoke spike](#where-to-look-first)), and every user has to reconnect the Xyte connector
  (sign in again), an organization administrator first: disabling the hub application also
  revokes each organization's connection to it, so members cannot sign in until an
  administrator connects again and chooses who may sign in. A member who tries before that
  sees on the hub's consent screen that the organization has not approved the application
  yet, with only Deny offered. Deny sends the member back here with `access_denied`, logged
  as `sign_in` with `outcome` `denied`; leaving the page instead logs nothing, and the
  sign-in stays pending (counted toward the per-IP and pool limits) until it expires after
  10 minutes. The same holds for a sign-in started while the application is disabled: it
  stops on the hub's error page and leaves no `sign_in` line.

If the hub still refuses after a pause, a new 5-minute pause and a new line follow. If saving
the pause fails, the line instead says `the refresh pause could not be saved (<code>), so
refreshes for this connection are not paused`, and that connection's next call asks the hub
again (and logs again). One known edge: the pause is written inside the grant-lock
transaction, so if that transaction's commit fails after the line said `paused for 300 s`, the
pause is lost. A second line then says so:

```
[xyte-mcp] error: grant <id>: the refresh pause was not saved (the lock commit failed, <code>); the next call asks the hub again
```

The next call asks the hub again and logs again. To count the connections
paused right now:

```sql
SELECT count(*) FROM oauth_grants WHERE hub_refresh_blocked_until > now() AND revoked_at IS NULL;
```

### Cleanup of old rows

At boot and then every hour the server deletes sign-ins in progress past their 10 minutes,
expired tokens, revoked connections with no token left 7 days after the revoke, connections
left without a client (for example, by an earlier build), connections
with no token left 97 days after the sign-in (a sign-in never completed, or a user idle past
the refresh lifetime: [the 90-day end](#the-90-day-end) has passed, plus a week),
dynamically registered clients with no connection 30 days after registration, and ended `/mcp`
rate-limit windows. When it deletes any counted row it writes one line (a run that deletes
only ended rate-limit windows writes none): `[xyte-mcp] OAuth store cleanup: deleted <n> expired token(s), <n> ended
grant(s), <n> unused client(s), <n> expired pending sign-in(s)`. Every dyno runs the
cleanup; a run at the same time as another deletes nothing more, so the counts are not
doubled and a dyno may log nothing. A failed step writes `[xyte-mcp] error: OAuth store
cleanup: the <pendingSignIns|tokens|grants|clients|rateLimitCounters> step failed, retried within
an hour: <code>` and ends that run; the steps before it are kept and still logged in the
`deleted` line, and the next run tries again. `<code>` is the error code, as in `healthz:
token store check failed: <code>`, except that `query timeout` (pg's query timeout, 10 s) and
`connection terminated` (a dropped connection) stand for pg errors with no code; a plain `Error`
is usually a connect timeout (10 s). A query timeout stops only the wait: the delete may still
finish in Postgres, so the next run's counts are lower. A run that fails outside the steps writes
`[xyte-mcp] error: OAuth store cleanup failed, retried within an hour: <reason>`.

A returning user can hit this for a dynamically registered client. When all connections were revoked (a disconnect,
or [the 90-day end](#the-90-day-end)) or abandoned (no token left and signed in more than 97
days ago) and deleted, and the client is more than 30 days old, the client is deleted too. The user's next sign-in from that
client gets a `400` `invalid_client` ("Invalid client_id") answer from `/authorize`, and
from `/token` and `/revoke` too (a client usually first retries its stored refresh token).
The server logs nothing for it: the router's lines are the only trace. The fix is to remove
the connector in the client and add it again.

Client secrets are stored as their SHA-256 hash (`client_secret_hash` in `oauth_clients.data`),
so a database copy holds no usable secret, except on rows an older build wrote (see
[Schema version 6](#schema-version-6-client-secrets-hashed)). Client secrets do not expire. A confidential client (one registered with a secret) stored by
an older pre-release build still carries that build's 30-day secret expiry: from then on
`/token` and `/revoke` answer `400` `invalid_client` ("Client secret has expired") while
`/authorize` still accepts it. The fix is the same: remove the connector and add it again.

### Managed OAuth clients

Use a managed registration for a connector configured with a fixed client ID and secret.
Its registration survives cleanup even before the first sign-in and after the last connection
ends. Users still sign in through the same consent and PKCE flow. Configure the connector
to send its client ID and secret in the token request body (`client_secret_post`).

Use a release with schema version 8 or later. On Heroku, check `heroku ps --json -a <app>`
and confirm every web dyno's `release.version` matches that release before provisioning.
A brief overlap is safe for new clients. During a rollback, an older build's startup
and hourly cleanup can delete registrations over 30 days old with no grants.
Roll forward to a build that supports managed registrations before recovering a deleted client.

Run the commands from the built release in a trusted operator shell. Load the target hosted
MCP deployment's `DATABASE_URL` and its Postgres TLS settings through your approved secrets
workflow. Verify the target deployment and use the exact HTTPS redirect URI supplied by the
connector administrator. You can supply multiple HTTPS URLs. Loopback hosts, embedded
credentials and fragments are refused.

```bash
credential_file=$(mktemp)
node packages/remote/dist/manage-oauth-client.js provision 'Connector name' 'https://connector.example/oauth/callback' > "$credential_file"
```

On success, transfer the JSON client ID and secret to the connector's approved secret store,
then delete the temporary file. Provisioning and rotation emit the new secret once on stdout
and refuse to run with stdout connected to a terminal. Keep that output out of deployment
logs, session recordings and tickets. Record the client ID and the
connector that owns it in the operational record.

- **Rotate a secret** using `node packages/remote/dist/manage-oauth-client.js rotate <client-id>`
  with stdout redirected to a new private temporary file as above. The old secret stops
  working immediately. Update the connector promptly. The ID, redirect URIs and existing
  grants stay in place. A lost secret can be replaced this way.
- **Recover a deleted registration** by provisioning a new one, updating the connector with
  its new client ID and secret, and signing in again. Use the same process to change a
  registration's redirect URIs. Remove the previous registration after verifying the replacement.
- **Remove a registration** using `node packages/remote/dist/manage-oauth-client.js remove <client-id>`.
  This ends the client's sign-ins and revokes its hosted MCP grants without disconnecting
  any organization in hub. Calls already in flight can finish. Users must sign in with a
  new registration to reconnect. The command prints the connection count and IDs to stderr.
  Record them with the client ID in the operator ticket. The server writes no `revoke` event
  for this command. If a sign-in or refresh holds a lock and removal times out, the transaction
  rolls back. Retry after the active request finishes.

### The 90-day end

Every connection ends 90 days after its sign-in, however often it is used: each hub refresh
hands out a new token with the expiry of the first sign-in. The first hub refresh after that
day logs `hub_refresh` `invalid_grant`, then `revoke` `invalid_grant`, and the user has to sign
in again. This is expected. Everyone who signed in on the same day (launch day, for example)
reaches it together, 90 days later.

## A failed release

The Procfile's release phase runs on every release (and Heroku runs it again on a config-var
change you make and on a rollback, not on an add-on's own config-var change such as a Postgres
credential rotation of `DATABASE_URL`). On every app it first resolves the HTTP config as a web
dyno's boot does, so a config error fails the release even without OAuth or a database. Then,
when the app is not in OAuth mode (`XYTE_MCP_ISSUER_URL` unset) or has no `DATABASE_URL`, it
logs `nothing to migrate` and passes; otherwise it applies the schema migrations once per
release. It does not check the token key against the stored hub tokens, so a
key the live connections were not written with passes the release and is refused only at boot
(see [key rotation](../../README.md#security-notes)). When it fails, the release log
(`heroku releases:output <version> -a <app>`) ends with `[xyte-mcp] error: OAuth store
migration failed: <reason>`, or with the config error,
possibly followed by hints, and `heroku releases -a <app>` shows that release as failed. No new
dyno starts: the old build keeps serving, and the database is unchanged (a config error stops
the release before any migration; all pending migrations run in one transaction). A SQL or
migration failure shows the inner `OAuth store schema migration N (<name>) failed:` (or
`OAuth store schema lock/version check failed:`) after the outer `OAuth store migration
failed:`; a connect or TLS failure has the outer prefix only.

- A config error (any `[xyte-mcp] error:` without `OAuth store migration failed`, other than a
  `postgres migration pool:` line, which is a connection error): fix the config var it names,
  which starts a new release.
- A certificate or TLS config error (with hints): fix the config var it names (`DATABASE_URL`,
  `NODE_EXTRA_CA_CERTS`, `PGSSLMODE`), which starts a new release.
- `28P01` (bad password), `3D000` (no such database) or `Invalid URL` (a malformed DSN) on an
  `OAuth store migration failed` line: fix `DATABASE_URL`; a retry does not help.
- The database down, a failover or a connect timeout (a connection error names no config
  var): wait until the database is reachable, then run the release again
  (`heroku releases:retry -a <app>`).
- Code `53300` (too_many_connections): the old dynos hold the plan's connections. Scale web
  down or restart it (`heroku ps:restart web -a <app>`), then retry the release.
- `… which this build … does not know and which breaks rollback`: a rollback or an older build
  against a newer breaking schema. Release a build at that version or later instead. This
  stop covers only builds with the release phase: a rollback to an earlier build restarts the
  dynos, which then refuse to boot in a crash loop. To stop it, roll forward: deploy (or roll
  back to) a build at or above the schema version. A build from before schema versioning does
  not check at all and runs against the newer schema. So never roll back past a breaking
  migration.
- Code `57P01` (admin shutdown), an `08…` code, or a code-less `Connection terminated
  unexpectedly` on a migration line: the connection dropped (a failover); retry the release.
- Code `55P03` (lock timeout: another run, or a running query, holds the lock) on the
  lock/version check or a migration line: retry the release. A migration that times out
  because a hub refresh held a connection's row lock at that moment is one such case: run the
  release again. Only other database codes on a migration line mean the migration needs
  fixing, in a new build.
- A stack trace with no `[xyte-mcp]` line: a bug in the build. Roll forward with a fixed
  build; do not roll back past a breaking migration.

### Schema version 6: client secrets hashed

Migration 6 (`hash_client_secrets`) replaces each stored client secret with its SHA-256 hash.
It is one-way: the plain secrets are gone and cannot be restored.

- During the release window, old dynos still serving read a migrated client as public: they
  accept a confidential client at `/token` and `/revoke` without checking its secret (PKCE,
  the code and the refresh token are still required), so no client is locked out.
- A rollback past this release leaves confidential clients unchecked by secret the same way
  until a roll-forward. The older build still serves, so the migration is marked rollback-safe.
  For as long as the rollback lasts, the older build also stores the secrets of the clients
  it registers in plain text, and the roll-forward does not hash them (migration 6 has run).
- After the release, and after any roll-forward that follows a rollback past this release,
  check for clients an older build registered with a plain secret:
  `SELECT count(*) FROM oauth_clients WHERE jsonb_typeof(data->'client_secret') = 'string' AND data->>'client_secret' <> '';`.
  A non-zero count needs no immediate action: those clients keep working (their secret is
  hashed on read), but their plain secret stays in the database until a later migration
  re-hashes it (not scheduled yet).

## Hub rate limit

The same shared secret authenticates `X-MCP-Request-Id` for Hub API log correlation.
An unset secret or `XYTE_MCP_TRACE=0` prevents the OAuth tool client from sending the
header. Hub records `mcp_request_id` only if the secret matches.

`XYTE_MCP_RATE_BUCKET_SECRET` (optional) must equal `MCP_RATE_BUCKET_SECRET` on the hub. When
it is set, the server sends it on every hub call, and the hub moves the API calls and the hub
token, refresh and revoke calls from its per-IP limits to one shared bucket for this server,
sized by `MCP_RATE_BUCKET_LIMIT_PER_MINUTE` on the hub. The token, refresh and revoke calls
still count against the hub's per-client-per-IP limit on `/oauth/token` and `/oauth/revoke`
(300 a minute for this server's OAuth client from each egress IP); the secret does not lift
that one. When it is unset, the hub limits hosted traffic per IP. The value is never logged;
the boot log says `hub rate bucket secret: set` or `not set`.

Leading and trailing whitespace is trimmed. Inner spaces, tabs, line breaks or non-ASCII
characters are a config error that names the variable but not the value, so it fails the
release (see [A failed release](#a-failed-release)). The hub does not trim its value: set
`MCP_RATE_BUCKET_SECRET` on the hub with no surrounding whitespace, or it never matches.

While the secret is set, the server does not follow hub redirects, so `XYTE_HUB_URL` must be
the final hub address. Hub token and revoke requests never follow a redirect, set or not: a
`XYTE_HUB_URL` that redirects (for example `http://` to `https://`) breaks sign-in and every refresh.
A redirect fails the call and shows up as:

- `tool_call` with `status=302` (only while the rate-bucket secret is set);
- `hub_refresh` with `outcome=rejected` and `hub_status=302`;
- `tool_call` with `outcome=error`, `reason=auth` and no `status`, right after that `hub_refresh` line;
- `hub code exchange failed: 302` on a sign-in, with `sign_in` `outcome=failed` `reason=exchange`;
- `hub revoke failed: 302` on a disconnect.

The fix is `XYTE_HUB_URL` pointing at the final address (the redirect's target).

- **Rollout:** set the same value on both apps, in either order. Until both match, the hub
  silently keeps the per-IP limits: nothing fails, and neither this server nor the hub logs
  anything about it. The same holds for a typo. After a change, check the shared counter from
  a hub Rails console while this server makes calls:

  ```ruby
  Rack::Attack.cache.store.read("rack::attack:#{Time.now.to_i / 60}:mcp/shared:hosted-mcp")
  ```

  It counts this minute's requests in the shared bucket, so it grows as the server makes hub
  calls (it starts again each minute). If it stays `nil` while the server is busy, the secret
  does not match.
- **Rotation:** change the value on both apps together. Requests sent while the two differ fall
  back to the per-IP limits.

## Alerts

Written as log queries, so they fit any log tool. Every threshold is a **first guess; tune
it from production data**.

| Alert | Query | First guess |
| --- | --- | --- |
| Server down | Uptime check on `GET /healthz` | Fails 2 checks in a row. Timeout about 25 s: with a hung database the check can take up to 20 s (connect + query timeout, 10 s each) before it answers `503`. Probes share one database check and reuse its answer for 2 s. |
| 5xx rate | Router lines with `status>=500` (this includes our own `500` and `503` answers) | More than 5% of requests over 5 minutes, with at least 20 requests |
| Hub refresh failures | `hub_refresh` with `outcome` other than `ok` | More than 5 in 15 minutes. Expect it to fire 90 days after a busy sign-in day ([the 90-day end](#the-90-day-end)). `unreachable` repeats on every call of a connection while the hub cannot be reached, so count distinct `connection` values, or alert on `unreachable` separately. `client_rejected` is counted here too and has its own alert below; exclude it from this query if you run both. |
| Hub refuses the server's OAuth client | `hub_refresh` with `outcome=client_rejected` (one per connection per 5-minute pause, while the pause can be saved) | Any in 15 minutes, alerting once per window (grouped by nothing, or deduplicated), not once per connection: one refusal hits every active connection. It also fires during a planned client-secret rotation, until `XYTE_MCP_HUB_OAUTH_CLIENT_SECRET` holds the new secret. See [Hub refuses this server's OAuth client](#hub-refuses-this-servers-oauth-client). |
| Revoke spike | `revoke` events, counted by `reason` | More than 10 with a reason other than `client` in 1 hour. Expect it to fire 90 days after a busy sign-in day ([the 90-day end](#the-90-day-end)). |
| Cleanup failures | `OAuth store cleanup: the <step> step failed` or `OAuth store cleanup failed` | The same failure in 3 consecutive hourly runs on a dyno. The `deleted` line after a partial run still looks normal. |
| Rate-limit hits | Router lines with `status=429` (the limits on `/register`, `/token`, `/revoke`, `/authorize`, `/oauth/callback`, and `/mcp`: per connection, and per IP for unauthenticated calls), plus `hub_refresh` with `outcome=rate_limited`, plus `tool_call` with `status=429` | More than 10 in 15 minutes |

### Where to look first

- **Server down:** `heroku ps -a <app>` and the latest lines of `heroku logs -a <app>`.
  `healthz: token store check failed: <code>` means the database; check the Postgres add-on.
  The code is the error code (`ECONNREFUSED`, or a Postgres one such as `28P01`), not the
  message. A crash at boot shows in the lines above the router errors; a crash after boot
  writes one `process_crash` event (its `stack` names the code that failed).
- **Many `tool_call` timeouts:** `reason` `timeout` lines with `duration_ms` near 25000 are
  the per-call limit: the hub answers slowly. Check the hub's response times, and the
  `hub_refresh` lines of the same connections for slow or failing refreshes. The limit counts
  from the request's arrival, so one hit after a slow token check or rate-limit store shows a
  `duration_ms` well under 25000 (down to about 0 when no time was left). No field tells a
  limit hit from a 15 s per-attempt hub timeout (`XYTE_MCP_TIMEOUT_MS`) that ended the call.
  Each attempt must receive the full reply, including the body, within that timeout.
  A slow body can time out at 15 s, leaving less than 10 s for another attempt. Three
  full attempts plus 750 ms of backoff fit only at about 8 s per attempt or less, before
  any time spent on authentication. Try smaller pages first. Lowering the timeout also
  affects token refreshes (see the connect timeout above).
- **Server down, boot stopped on the token key:** a missing or invalid `XYTE_MCP_TOKEN_KEY`,
  or `live grants use hub token key id(s) …` (a live connection uses a key the server has
  neither as `XYTE_MCP_TOKEN_KEY` nor as `XYTE_MCP_TOKEN_KEY_PREVIOUS`). See the key, rotation
  and lost-key notes under [Security notes](../../README.md#security-notes). On Heroku a
  missing or invalid `XYTE_MCP_TOKEN_KEY` now fails the release instead (see `heroku
  releases:output`), and the old build keeps serving.
- **Server down, boot stopped on `DATABASE_URL`:** `XYTE_MCP_ISSUER_URL is not local, so
  DATABASE_URL is required: without it OAuth state is held in memory, lost on every restart
  and not shared between instances.` The Postgres add-on or its config var is missing: set
  `DATABASE_URL` and `XYTE_MCP_TOKEN_KEY`. A release without `DATABASE_URL` fails on Heroku
  instead; removing the Postgres add-on is an add-on config change that skips the release
  phase, so that path still ends here, at boot.
- **5xx rate:** the router `code=` (`H10` crashed, `H12` timeout, `H80` maintenance mode) and
  the `[xyte-mcp] error:` lines at the same time. `token check failed` means the database.
  So does `rate limit check failed: <code>` (a `503` on `/mcp`: the per-connection rate
  counter could not be written); a plain `Error` code there is a pg pool or query timeout.
  A `503` on `/authorize` with a `sign_in` `failed` `pool_full` event is the cap of 10,000
  sign-ins in progress, not an outage: many sign-ins started and not finished.
- **Hub refresh failures:** the `outcome` and `hub_status`. Many `unknown`, `unreachable` or
  `5xx` at once means the hub or the network to it; check the hub's health first, and for
  `unreachable` (a failed DNS lookup or connect) the hub URL and DNS (`error_code`
  `ENOTFOUND` or `EAI_AGAIN`) or the network path to the hub (`ECONNREFUSED`, or a connect
  timeout: `UND_ERR_CONNECT_TIMEOUT`, or `ETIMEDOUT` during a dual-stack connect). `client_rejected`
  means the hub refuses this server itself: check that the hub OAuth application is enabled,
  and the server's hub OAuth client id and secret (`XYTE_MCP_HUB_OAUTH_CLIENT_ID`,
  `XYTE_MCP_HUB_OAUTH_CLIENT_SECRET`); see [Hub refuses this server's OAuth client](#hub-refuses-this-servers-oauth-client).
  A hub OAuth client-secret rotation in progress (the step after the token-encryption upgrade)
  causes a burst of `client_rejected` until `XYTE_MCP_HUB_OAUTH_CLIENT_SECRET` holds the new
  secret; a wrong client id shows up as `client_rejected` too. Many `rejected` with
  `hub_status` `401` or `400` at once (another 4xx answer, such as an `invalid_request`)
  points the same way.
  `invalid_grant` on connections signed in about 90 days ago is [the 90-day end](#the-90-day-end).
- **Revoke spike:** the `reason`. First rule out [the 90-day end](#the-90-day-end):
  `invalid_grant` on connections whose sign-in was about 90 days ago (find it on their
  `sign_in` `ok` line). Otherwise `invalid_grant` for many users at once often means a change
  at the hub (for example this server's tokens were revoked or purged there). A wrong client
  secret or client id does not show up as revokes but as `hub_refresh` `client_rejected`. A
  disabled hub OAuth app first shows up as `client_rejected`, and once it is enabled again as
  an `invalid_grant` revoke spike across its connections (the hub revoked their tokens when it
  was disabled); see [Hub refuses this server's OAuth client](#hub-refuses-this-servers-oauth-client).
  `hub_save_failed` means database trouble: the new hub tokens could not be saved, so look at the database first.
- **Rate-limit hits:** which source. Router `429` on `/token` or `/register` from one IP is
  usually a client's backend. A hub `429` is shared by every organization on the server, not
  one tenant; count the `organization` values before chasing one
  ([Hub rate limit](#hub-rate-limit)):
  - Router `429` on `/authorize`: with a `sign_in` `failed` `ip_limit` event at the same time,
    the per-IP cap on sign-ins in progress (an HTML page); otherwise the SDK's `/authorize`
    limiter (100 per 15 minutes per IP per instance: its store is in memory), whose `429` is
    a JSON `too_many_requests` body.
  - Router `429` on `/oauth/callback`: its own limiter, 30 a minute per client address per
    instance (an IPv6 address counts by its /56), keyed on the client address the platform
    router appends to `X-Forwarded-For` (an HTML page and an
    `[xyte-mcp] error: 429 GET /oauth/callback — rate limited (per IP)` line for every refused
    request, unlike `/mcp`, which logs only the first refusal per key per window).
  - `tool_call` `status=429`: the shared bucket when the secret is set, otherwise the per-IP
    limit for this server's address. The boot line `hub rate bucket secret: set` or `not set`
    says which.
  - `hub_refresh` `rate_limited`: the same, or the hub's per-client-per-IP limit on
    `/oauth/token` and `/oauth/revoke` (300 a minute per egress IP), which the secret does
    not lift.
