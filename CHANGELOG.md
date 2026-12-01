# Changelog

## Unreleased

- **Breaking:** `@xyteai/mcp` resolves only `.` and the subpaths listed in its `package.json` `exports`; deep imports into `dist/` no longer resolve.
- `XYTE_MCP_ALLOW_WRITES`: the hosted server is read-only unless it is set to `1`. Over stdio, writes stay permitted by default and `XYTE_MCP_READ_ONLY=1` still wins.
- Catalog: "Signed-in user access" notes on endpoints whose results depend on the signed-in user.
- Hosted server: registered OAuth clients' secrets are stored as SHA-256 hashes; schema migration 5 hashes the existing ones (one-way). Older builds (during the release window or after a rollback past schema 5) skip the client-secret check, and plain secrets an older build writes stay at rest; see "Schema version 5" in `packages/remote/OPERATIONS.md`.
- The repository now also holds a hosted server (Streamable HTTP, OAuth 2.1 sign-in through the hub). It is not part of the npm package.

## 0.5.3

- Catalog regenerated from the hub release of 2026-11-26 (DEV-8305, DEV-7341, DEV-8208):
  - Partner Get Devices / Get Device Info: `created_at` and `claimed_at` on every device.
  - Organization API: new Move Device to Edge (`POST /core/v1/organization/edges/devices/:device_id/move`).
  - Organization Get Devices / Get Device / Claim Device: `merged_effective_status_updated_at`.

## 0.5.2

- Spaces: the `room_status` filter is available (catalog regenerated from hub, PR #65, DEV-8207).
- Restores the npm `latest` tag to the newest release. 0.5.0 was published after 0.5.1, so `latest` pointed at 0.5.0 instead of 0.5.1.
