# Changelog

## 0.5.4

- Every API request sends `X-Xyte-Client: xyte-mcp/<version>`, so Xyte can count MCP calls per organization or partner in the API call log (Settings > API Keys > Call Log, admins only) once the matching hub release is live; until then they show as direct calls (DEV-8704).
- Partner coupons no longer need store coupons enabled for the partner; the Store plan feature alone gates them (hub xyte-io/server#10278, DEV-8685). Catalog descriptions of the coupons, organization tags and Get Organizations endpoints updated to match; the coupon loop's `gates` check now expects the 403 from a partner without the Store plan feature (`XYTE_LOOP_NO_COUPONS_PARTNER_KEY`). An existing `XYTE_LOOP_NO_COUPONS_PARTNER_KEY` set up for a partner with the Store plan feature but store coupons off must now point at a partner without the Store plan feature, or the check fails. The check also asserts the 403 body names the pricing plan, so a read-only key no longer passes it.
- Catalog updates:
  - Organization API: new Get Exports (`GET /core/v1/organization/exports`) and Get Export (`GET /core/v1/organization/exports/:date`) for the nightly data exports (PR #72, DEV-8183).
  - Organization Get Model / Get Models: response docs, including `release_stage` (`alpha`, `beta` or `public`); Get Device / Get Devices: `model.release_stage` (PR #73, DEV-8204).
  - Partner Get Orders / Get Products / Get Product: `store_department`; Get Store Settings notes which settings a store department can override (PR #70, DEV-7450).
  - Scheduled-maintenance window times say (UTC) on Get Device / Get Devices, Get Space / Get Spaces and Get Space Maintenance Schedules (PR #78, DEV-8381).
  - Organization API: new Get Device Details History; assets create/get/list/update document `custom_fields`; incidents list and delete docs synced; query params from hub #9983 (PR #77, DEV-8191).
  - Get Incidents: `total_count` is capped at 10000 and the new boolean `total_count_capped` says when it was (PR #75, DEV-8338).
- Lockfile: cross-spawn 7.0.6 to 7.1.2 and hono 4.13.12 to 4.13.23, clearing the npm audit advisories (PR #86, DEV-8400).
- Dev-only lockfile: `npm audit fix` clears the remaining dev-tree advisories (brace-expansion, typescript-eslint); no runtime change (PR #87).
- Lost replies (DEV-9110):
  - `XYTE_MCP_TIMEOUT_MS` now covers the whole reply, not only its headers. A reply that stalled halfway used to hang the call forever. A healthy reply slower than the timeout now fails too; raise the timeout if you hit that, but keep three attempts within your MCP host's own tool-call limit.
  - A read whose connection is cut mid-reply is retried like any other network failure, instead of failing with "terminated".
  - A write answered with success whose reply content is lost is reported as a success, with `data: null` and a new optional `warning` in the `xyte_api_call` result (details such as a new id are then unknown), and its real status plus `body_lost=<timeout|network>` in the write log.
  - `PUT` and `DELETE` are no longer retried; only reads are. A repeated `DELETE` that had already landed came back as 404.
  - A write with no answer, a 5xx or a 408 says it may have gone through and to read it back first; a read with no answer says it was already tried several times, and suggests narrowing it or raising `XYTE_MCP_TIMEOUT_MS` after a timeout, or checking the connection or hub URL after a network failure. A request that never reached Xyte (unknown host, refused connection) says it was not sent. After retries, the error gives the number of attempts and the total time. An HTTP error with an empty body no longer prints `undefined`.
- `xyte_endpoints_list` `search` matches words instead of one exact phrase, so "list devices" and "send a command" find their endpoints (DEV-9110). Common verbs have synonyms and the best match comes first, so a search can return more rows than before, in a different order. "list" or "show" alone returns every Get endpoint, so add a noun or a group. Everything the exact phrase matched is still returned.

## 0.5.3

- Catalog regenerated from the hub release of 2026-11-26 (DEV-8305, DEV-7341, DEV-8208):
  - Partner Get Devices / Get Device Info: `created_at` and `claimed_at` on every device.
  - Organization API: new Move Device to Edge (`POST /core/v1/organization/edges/devices/:device_id/move`).
  - Organization Get Devices / Get Device / Claim Device: `merged_effective_status_updated_at`.

## 0.5.2

- Spaces: the `room_status` filter is available (catalog regenerated from hub, PR #65, DEV-8207).
- Restores the npm `latest` tag to the newest release. 0.5.0 was published after 0.5.1, so `latest` pointed at 0.5.0 instead of 0.5.1.
