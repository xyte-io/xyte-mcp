# Hosted MCP monitoring on Aran

[dashboard.json](dashboard.json) and [vector.yaml](vector.yaml) are deployment inputs. Deploying the MCP app alone does not create a drain, dashboard or alerts.

## Connect one environment

1. Confirm the log owner, approved region, retention and deletion period for indexed logs and archives, and who may query member IDs. Restrict both data and dashboard access to authorized operators. Dashboard filters do not enforce access. Disable public sharing.
2. Run [Vector](https://vector.dev/docs/reference/configuration/sources/heroku_logs/) on an isolated collector with this config (tested with 0.64.0). Confirm the [Coralogix ingestion URL](https://coralogix.com/docs/developer-portal/apis/log-ingestion/coralogix-rest-api-singles/) belongs to the approved team region before loading a key. EU1 is an example. Mount `/run/secrets/hosted-mcp.json` read-only from a secret store. Use a flat JSON object with two nonempty strings, `drain_password` (unique URL-safe password) and `ingest_key` (dedicated Send-Your-Data key). Keep both out of tickets and shell history.
3. Run `vector validate --no-environment vector.yaml` and `vector test vector.yaml` with test secrets before starting the service. Put an HTTPS proxy in front of `127.0.0.1:8088`. Preserve Basic auth and Logplex headers. Disable request, body and credential logging and return non-chunked responses. Configure one [Heroku HTTPS drain](https://devcenter.heroku.com/articles/log-drains) for the Aran MCP app to the proxy at `/events`, with username `hosted-mcp` and the drain password. Never point a raw drain at Coralogix.
4. The collector receives the full Logplex stream in memory. Only JSON events from `app[web.N]` named `mcp_request`, `tool_call`, `sign_in`, `hub_refresh` or `revoke` may leave it. Vector builds new records without router lines, free text, raw OAuth client IDs, headers, arguments or bodies. Use the [trace settings](../OPERATIONS.md#trace-a-support-request) for verified client labels. Ensure a controlled read yields application `xyte-mcp`, subsystem `aran` and a top-level `event` in the parsed log. Check Vector delivery failures and discarded events. Disable the drain if unexpected fields appear.
5. [Import the JSON](https://coralogix.com/docs/user-guides/custom-dashboards/tutorials/import-and-export-custom-dashboards/) in Custom Dashboards. Select the team's log tier if Archive is unavailable. Compare the dashboard with the controlled read and the Hub log row. For another environment, provision a separate collector, credentials and access controls, then change the subsystem in Vector, every query and the dashboard name before use.

## Trace one member

Set a narrow time window and enter the organization and user UUIDs from Hub. Narrow further by connection (MCP grant ID). Filter by `copilot`, `chatgpt`, `claude` or `unknown`. Use `*` for all. Refresh and revoke events have no client label. Pre-authentication failures cover the whole service. A missing-token challenge can be normal during discovery. Traffic without tool calls can indicate discovery alone. An empty window is inconclusive until log delivery is confirmed.

Save these DataPrime queries in a restricted workspace with placeholders intact. Replace the UUIDs when investigating a case.

**Member activity** shows discovery and tool calls in time order. Count only `mcp_request` for traffic. The same call can also emit a `tool_call`. An HTTP 200 may still carry an MCP error.

```text
source logs
| filter $l.applicationname == 'xyte-mcp' && $l.subsystemname == 'aran'
| filter $d.organization == '<organization-uuid>' && $d.user == '<user-uuid>'
| filter $d.event == 'mcp_request'
| orderby $m.timestamp asc
| choose $m.timestamp as ts, $d.client, $d.connection, $d.method, $d.tool, $d.outcome, $d.reason, $d.request_id
```

**Request detail** joins the two views by the MCP request ID. Check the stage and validation fields, then look up the same UUID as `mcp_request_id` in [Hub API call logs](../OPERATIONS.md#trace-a-support-request). Each Hub attempt has a separate Hub request ID. Discovery and local refusals produce no Hub attempt.

```text
source logs
| filter $l.applicationname == 'xyte-mcp' && $l.subsystemname == 'aran'
| filter $d.organization == '<organization-uuid>' && $d.user == '<user-uuid>'
| filter $d.request_id == '<request-uuid>'
| orderby $m.timestamp asc
| choose $m.timestamp as ts, $d.event, $d.stage, $d.handled, $d.endpoint, $d.status, $d.reason, $d.rpc_code, $d.validation_reason, $d.validation_field, $d.expected_type, $d.error_code, $d.duration_ms
```

## Before enabling alerts

- Agree on a responder and test the notification route. Include the environment and dashboard link. Omit customer identifiers. Track delivery gaps and retries because missing or duplicated logs affect counts.
- Start with the [operations thresholds](../OPERATIONS.md#alerts). Deduplicate `hub_refresh` with `outcome=client_rejected` across connections over 15 minutes. Check other refresh failures, non-user revocations and Hub rate limits separately.
- Keep external `/healthz` checks and platform metrics for HTTP 5xx, 429, cleanup and failed releases. The filtered stream cannot detect failures before the app receives a request. To stop forwarding, detach the drain, stop the collector and revoke its credentials.
