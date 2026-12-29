# Changelog

## Unreleased

- Partner coupons no longer need store coupons enabled for the partner; the Store plan feature alone gates them (hub xyte-io/server#10278, DEV-8685). Catalog descriptions of the coupons, organization tags and Get Organizations endpoints updated to match; the coupon loop's `gates` check now expects the 403 from a partner without the Store plan feature (`XYTE_LOOP_NO_COUPONS_PARTNER_KEY`). An existing `XYTE_LOOP_NO_COUPONS_PARTNER_KEY` set up for a partner with the Store plan feature but store coupons off must now point at a partner without the Store plan feature, or the check fails. The check also asserts the 403 body names the pricing plan, so a read-only key no longer passes it.
- Organization Start Claim (`organization.edges.devices.startClaim`): the description now covers the 422 for a model that can only be monitored through its vendor's Core, with `error_code` `monitored_through_core` (hub xyte-io/server#10439, DEV-9103).

## 0.5.3

- Catalog regenerated from the hub release of 2026-11-26 (DEV-8305, DEV-7341, DEV-8208):
  - Partner Get Devices / Get Device Info: `created_at` and `claimed_at` on every device.
  - Organization API: new Move Device to Edge (`POST /core/v1/organization/edges/devices/:device_id/move`).
  - Organization Get Devices / Get Device / Claim Device: `merged_effective_status_updated_at`.

## 0.5.2

- Spaces: the `room_status` filter is available (catalog regenerated from hub, PR #65, DEV-8207).
- Restores the npm `latest` tag to the newest release. 0.5.0 was published after 0.5.1, so `latest` pointed at 0.5.0 instead of 0.5.1.
