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

## 0.5.3

- Catalog regenerated from the hub release of 2026-11-26 (DEV-8305, DEV-7341, DEV-8208):
  - Partner Get Devices / Get Device Info: `created_at` and `claimed_at` on every device.
  - Organization API: new Move Device to Edge (`POST /core/v1/organization/edges/devices/:device_id/move`).
  - Organization Get Devices / Get Device / Claim Device: `merged_effective_status_updated_at`.

## 0.5.2

- Spaces: the `room_status` filter is available (catalog regenerated from hub, PR #65, DEV-8207).
- Restores the npm `latest` tag to the newest release. 0.5.0 was published after 0.5.1, so `latest` pointed at 0.5.0 instead of 0.5.1.
