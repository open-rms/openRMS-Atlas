#!/usr/bin/env bash
# Two Winlink imports in a row give the same compat feed bytes (HoursSinceStatus aside, which
# ticks with the clock): channels sharing a frequency keep their order (data.ts ORDER BY).
set -uo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh
CODES=$(psql "$DB" -Atc "SELECT string_agg(code, ',') FROM service_code WHERE visibility='public'")
feed() { curl -s "$B/gateway/status.json?ServiceCodes=$CODES&HistoryHours=336" | jq -c '.Gateways[]|del(.HoursSinceStatus)'; }
sorted() { feed | jq -c '.GatewayChannels|=sort_by(tostring)' | md5sum | cut -c1-12; }
say "channel order across imports"
pnpm -s cli import-winlink --force >/dev/null 2>&1; sleep 31 # past the 30 s directory cache
A=$(feed | md5sum | cut -c1-12); AS=$(sorted)
pnpm -s cli import-winlink --force >/dev/null 2>&1; sleep 31
check "second import: identical feed bytes" "$A" "$(feed | md5sum | cut -c1-12)"
check "same rows and channels (order aside)" "$AS" "$(sorted)"
check "the feed is not empty" true "$([ "$(feed | wc -l)" -gt 100 ] && echo true)"
finish
