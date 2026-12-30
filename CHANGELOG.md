# Changelog

## Unreleased

- `xyte_api_call` refuses `.` and `..` as a path parameter value. Before, `..` as the command ID built Cancel Command as a DELETE to the Delete Device address, with only the Cancel Command confirm.
- Partner coupons no longer need store coupons enabled for the partner; the Store plan feature alone gates them (hub xyte-io/server#10278, DEV-8685). Catalog descriptions of the coupons, organization tags and Get Organizations endpoints updated to match; the coupon loop's `gates` check now expects the 403 from a partner without the Store plan feature (`XYTE_LOOP_NO_COUPONS_PARTNER_KEY`). An existing `XYTE_LOOP_NO_COUPONS_PARTNER_KEY` set up for a partner with the Store plan feature but store coupons off must now point at a partner without the Store plan feature, or the check fails. The check also asserts the 403 body names the pricing plan, so a read-only key no longer passes it.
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
