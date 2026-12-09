# Changelog

Notable changes to the Atlas API and feeds. The contract lives in openRMS-Spec `atlas/`.

## Unreleased

### Added (gateway software, e.g. openrms-beacon)
- Heartbeats on claimed Winlink listings, from the claimer's (or its club's) key. Only `live`,
  `software` and `lastHeartbeatAt` change; `status` and `lastSeenAt` stay Winlink-derived, and the
  compat feed is unchanged. Unclaimed or someone else's listing: 404. Releasing a claim (or the
  account/club going away) clears `live` and `lastHeartbeatAt` with the other claim details.
- Heartbeat fields `mode` (rig mode, e.g. `PKTUSB`) and `detected` (`[{modem, confirmed}]`, up to 16),
  stored in `live`. The response adds `warnings`: `frequency_unlisted` (more than 3 kHz from every
  channel), `modem_unlisted`. Warnings never fail a heartbeat.
- `PUT /api/v1/me/gateways/{id}/channels` (sign-in or `gateways:write` key): sync a listing's channels.
  Matches on (frequency, modem, variant) and keeps channel ids; adds, updates or removes only what
  differs; each channel is sent whole (a field left out takes its default). Nothing else on the
  gateway changes and `confirmedAt` is not set. Idempotent. Up to 64. A claimed Winlink listing gets
  409: Winlink owns its channels.
- `GET /api/v1/me/gateways` also lists the caller's (or its clubs') claimed Winlink listings, after
  its openRMS listings, so a `gateways:read` key can find the id to heartbeat. Each item gains
  `channelsReadOnly` (true for `source: winlink`).
- Sysop-declared state: `PUT /api/v1/me/gateways/{id}/state` with `{state: maintenance|offline, note?, until?}`
  and `DELETE` to clear (sign-in or `gateways:write` key; owner or club members; openRMS and claimed
  Winlink listings). `until` defaults to 72 h, at most 30 days; the state ends by itself when it
  passes. 30 changes per hour per key. Audited (state and until, never the note). Staff can clear one
  (`DELETE /api/v1/admin/gateways/{id}/state`), never set one. Migration `0010_declared_state`.

### Contract notes for API clients
- `GET /api/v1/me/gateways`: may now include `source: winlink` rows. A client that writes every
  row back with PUT must skip those (`channelsReadOnly: true`); PUT would answer 404.
- Heartbeat response: new `warnings` array (additive).
- `/api/v1/gateways`: Winlink rows may now carry a non-empty `live` and a `lastHeartbeatAt` (before,
  always `{}` and null). Treat both as optional, as the Spec types them.
- Winlink-compatible feed (Pat, Winlink Express readers): no change. `scripts/beacon-smoke.sh` checks
  a claimed, heartbeating row is byte-identical in the feed.
- One 120/hour heartbeat limit per key, whichever kind of listing it heartbeats.
- Gateways gain `declared` (`{state, note, until, at, by}` or null) in /gateways, /me/gateways and
  the JSON/GeoJSON dumps; the CSV dump gains `declared_state` and `declared_until` as its last two
  columns. Heartbeat `warnings` may include `declared_state_active`.
- Winlink-compatible feed: a gateway with an active declared state is left out until it is cleared
  or expires, if it is an openRMS listing or a claimed Winlink listing with a verified owner (or
  club). An unverified claim can't remove a Winlink row. Every other row is unchanged: a unit test
  checks byte-identical output, and `scripts/state-smoke.sh` compares PUBLIC and unlisted-code feeds
  without `HoursSinceStatus` and with channels sorted.

### Changed (behavior)
- Winlink import: the service code names the modem. Channels under `MERCURY`, `XARA`, `DATA2G`, `AETHER`,
  `MODEM73`, `IONHF` or `VARDEFM` are stored as that modem whatever their `SupportedModes` says
  (e.g. `ARDOP 1000` under `AETHER` is Aether HF, `ARDOP 2000` under `DATA2G` is Data2G; both were
  stored as ARDOP). The compat feed still passes Winlink's own strings through unchanged.

### Added
- modem73 and ION HF channels now appear in the compat feed: `Packet 2400` under `MODEM73` (Mode 9003)
  and `VARA` under `IONHF` (Mode 9004). New modem `vardefm` (VardeFM, VHF/UHF FM; variants NARROW, WIDE):
  `VARA` under `VARDEFM` (Mode 9009). These are the strings and codes Pat v1.1.0 expects.
- Service codes `MODEM73`, `IONHF` and `VARDEFM` seeded public (migration 0009) and added to the default
  `WINLINK_SERVICE_CODES` (now `PUBLIC,MERCURY,XARA,DATA2G,AETHER,MODEM73,IONHF,VARDEFM,EMCOMM`).

### Fixed
- Compat feed and API: channels sharing a frequency could come back in a different order after each
  hourly import (seen on about 400 gateways), so the feed's bytes changed with nothing changed. Channels
  are now ordered by frequency, modem, variant, service code and Winlink mode string. Contents are as
  before; `scripts/import-order-smoke.sh` checks two imports give identical feed bytes.
- `scripts/fetch-winlink-via-pat.sh` reused a snapshot under 50 minutes old even when it was fetched with a
  different `WINLINK_SERVICE_CODES`, so newly added codes stayed empty until the next hourly refresh. It now
  records the code list in `OUT.codes` and downloads again when the list changes. Offline check:
  `scripts/fetch-winlink-smoke.sh` (stub Pat).

### Known
- A gateway that lists one frequency twice under a modem code (e.g. `ARDOP 2000` and `VARA` under
  `DATA2G`) now shows two identical channels of that modem. They stay 1:1 with Winlink on purpose;
  each keeps its own string in the compat feed.
- Dumps (`/api/v1/dumps/latest.json`, `.geojson`, `.csv`) take `?serviceCode=` and `?source=openrms|winlink`,
  with the same unlisted-code rules as `/api/v1/gateways` (named only, rate-limited, never cached
  publicly). Unfiltered dumps are unchanged.
- Parameter aliases: `/api/v1/gateways` and `/gateways/{id}` also take `serviceCodes` (repeatable); the compat
  feed also takes `serviceCode`. Pat's `ServiceCodes` is unchanged.
- Modems `aether-hf` (Aether HF, KK4ODA; variants 500, 2300) and `whale` (Whale modem). Aether HF
  channels appear in the compat feed as `VARA` / `VARA 500`, Mode 9007, under service code `AETHER`
  (seeded public; added to the default `WINLINK_SERVICE_CODES`, and Winlink's VARA + `AETHER`
  listings import as Aether HF). Whale (Mode 9008) is listed but kept out of the feed until it has
  a gateway convention.

### Changed (behavior)
- Mercury channels can state a bandwidth (variants 500, 2300, 2750; default 2300). The compat feed
  sends `VARA 500` / `VARA 2750` for owner listings that set one. Winlink imports now record the
  variant too; channels without one stay plain `VARA`.

## 2026-11-26 (account deletion)

### Changed (behavior)
- `user.deleted` (identity.md §4c): the account's own openRMS listings and watchers are deleted
  (with channels, uploaded events and key bindings), not hidden or disabled. Winlink listings stay
  with the claim released and owner-only details cleared; club listings stay with the club.
  Staff audit entries, settings and opt-outs keep a random `deleted:…` pseudonym instead of the
  sub (callsign, name and email removed from audit details); abuse reports lose the reporter;
  denylist rows keep refusing the account's keys under the pseudonym. Callsign opt-outs stay.
- The tombstone is kept `ACCOUNT_TOMBSTONE_DAYS` (default 7), the only place the raw sub survives.

## 2026-11-26 (API keys, follow-up)

### Fixed
- A key or token from an account Atlas hasn't cached yet (e.g. signed up, then linked a watcher
  by device flow without opening the site) no longer gets 403: Atlas looks the account up at
  Accounts (`GET /api/v1/users/{sub}`, scope `accounts.read`), at most once a minute per account.
- `user.deleted` now leaves a tombstone (migration 0007 `account_tombstone`), so a
  token issued before the deletion, or a late `user.updated`, can't recreate the cache row.

### Changed
- A retired `orms_`/`ormsw_` key gets a 401 naming the Accounts keys page instead of "not a JWT".
- Startup logs when the key revocation sync starts and after its first pull.

## 2026-11-26 (API keys from Accounts)

### Changed (breaking)
- API keys are minted by openRMS Accounts (`ormk_…`, identity.md §5) and verified here. Atlas's
  own `orms_` and `ormsw_` keys stop working; production had none.
- `POST /api/v1/gateways/{id}/heartbeat` takes a key with `heartbeat` (Authorization: Bearer or
  x-api-key). Keys limited to some gateways (`gatewayIds`) no longer exist; a key works for every
  gateway its owner can manage.
- `POST /api/v1/watch/link` takes a `watch:ingest` key and binds it to the watcher; it no longer
  returns a key. Ingest needs a linked key (403 `not_linked` otherwise).
- `POST /api/v1/me/keys`, `DELETE /api/v1/me/keys/{id}` and `POST /api/v1/me/watchers/{id}/key`
  return 410 with the Accounts keys page. `GET /api/v1/me/keys` lists the caller's Atlas keys from
  Accounts. `DELETE /api/v1/me/watchers/{id}/key` unlinks keys instead of revoking.

### Added
- Key scopes per route: `gateways:read` (GET /me/gateways), `gateways:write` (create, edit,
  delete listings and details), `heartbeat` (heartbeat, still-on-air confirm), `watch:ingest`.
  Wrong scope: 403 with `WWW-Authenticate: Bearer error="insufficient_scope"`.
- `GET /.well-known/oauth-protected-resource` (RFC 9728) with `openrms_key_scopes`.
- Persisted key denylist (migration 0006 `revoked_key`, `watcher_key`), fed by `key.revoked` and a
  pull every 5 minutes; last use reported to Accounts in batches.

## 2026-11-26 (later)

### Changed (behavior)
- Service codes are visible to admins and superadmins only. Moderators lost `servicecode:view`.
- `PATCH /api/v1/admin/service-codes/{code}` creates the code if it doesn't exist.

### Added
- Search demand: searches for non-public codes are counted per code per day (migration 0005,
  `service_code_search`). No IPs are stored. `GET /api/v1/admin/service-codes/searches` lists codes
  with 3+ searcher-days in 90 days. The admin code list gains `owners`, `lastUsedAt` and `searchers`.

### Fixed
- The request log no longer writes query strings. It logs only method, path, status and time.
  It used to log full URLs, so `?serviceCode=` (including unlisted codes) ended up in the journal.

## 2026-11-26

### Changed (behavior)
- In public output (`/api/v1/gateways`, `/api/v1/gateways/{id}`, dumps), a channel's `serviceCode`
  and `feedServiceCode` are now `serviceCodes[0]`, the first code the request may see.
  `serviceCode` used to be the stored code. Both fields are **deprecated**: use `serviceCodes`.
  Owner endpoints (`/me/gateways`) still return the stored `serviceCode` plus `extraServiceCodes`.
- Channels under **unlisted** service codes are left out of every public output unless the request
  names the code exactly. A gateway whose channels are all unlisted is left out, and its detail
  is 404, unless the request names one of its codes.
- `/api/v1/stats` counts public codes only. `byServiceCode` and every total exclude unlisted listings.
- Compat feed: for Mercury, XARA and Data2G channels, only `PUBLIC` and `EMCOMM` are swapped for
  the mode's code. Custom group codes stay as typed (before, every code was swapped).
- Sysop service codes must be 1–16 letters or digits. Before, `-`, `_` and up to 32 characters
  were allowed.
- The Winlink import fetches only configured codes that are public; others are skipped and logged.
- The CSV dump's `service_code` column lists every visible code, space-separated.

### Added
- `service_code` table (migration 0004) with `public` / `unlisted` visibility. PUBLIC, EMCOMM,
  MERCURY, XARA and DATA2G are seeded public; other codes already in use start unlisted.
- `channel.extra_service_codes` (up to 8): `extraServiceCodes` on channel input and owner output.
  The compat feed lists a channel once per requested code it carries.
- `serviceCodes` on every channel in public output.
- `GET /api/v1/service-codes`: public codes with descriptions and gateway counts.
- `?serviceCode=` on `GET /api/v1/gateways/{id}`.
- Staff: `GET /api/v1/admin/service-codes` and `PATCH /api/v1/admin/service-codes/{code}`, with
  rbac `servicecode:view` (moderator and up) and `servicecode:edit` (admin and up). Audited.
- Per-IP limit on distinct non-public codes looked up per hour (`UNLISTED_CODES_PER_HOUR`,
  default 60; `429` + `Retry-After`). Repeating a code is free. At most 5 non-public codes per
  request (`400`). Client IP comes from `TRUSTED_IP_HEADERS`, honoured only from loopback.
  Such answers are sent `Cache-Control: private, no-store`. Repeated misses are logged as counts.

## 2026-11-25

### Changed (behavior)
- `GET /api/v1/gateways?serviceCode=` now matches each channel's `feedServiceCode`, the code
  the Winlink-compatible feed publishes it under. Before this it matched the stored
  `serviceCode`. A sysop-listed Mercury, XARA or Data2G channel stored as `PUBLIC` now matches
  `MERCURY`, `XARA` or `DATA2G`, not `PUBLIC`. Matching is case-insensitive. Only the Site used
  this filter.
- The Winlink import requests service codes `PUBLIC,MERCURY,XARA,DATA2G,EMCOMM` by default
  (`WINLINK_SERVICE_CODES`). It used to request `PUBLIC,MERCURY,EMCOMM`.

### Added
- `feedServiceCode` on every channel in `/api/v1/gateways` and `/api/v1/gateways/{id}`.
- `byServiceCode` (gateways per `feedServiceCode`) in `/api/v1/stats`.
- Modem `xara` (mode code 9006). Its compat rule is VARA strings under the forced service code `XARA`.
- Data2G now appears in the compat feed as `VARA` / `VARA 500` under the forced service code
  `DATA2G` (mode code 9002). Before this it was left out.
- The import maps Winlink VARA listings under `XARA` and `DATA2G` to those modems, the way it
  already mapped `MERCURY`.
