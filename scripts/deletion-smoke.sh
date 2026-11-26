#!/usr/bin/env bash
# Account deletion (identity.md §4c): on user.deleted Atlas deletes what was the account's,
# pseudonymises the staff trail and keeps the public record.
set -uo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh
WLGW=$(psql "$DB" -Atc "SELECT callsign FROM gateway WHERE source='winlink' AND removed_at IS NULL AND owner_sub IS NULL AND callsign LIKE '%-%' ORDER BY callsign DESC LIMIT 1")
WLBASE=${WLGW%%-*}
clean() { forget N0DEL; psql "$DB" -qc "DELETE FROM gateway WHERE source='openrms' AND base_callsign IN ('N0DEL','N0DLC'); DELETE FROM account_club WHERE id='club-n0dlc'; DELETE FROM callsign_optout WHERE callsign='N0DEL'; DELETE FROM audit_log WHERE action LIKE 'smoke.del%'; DELETE FROM revoked_key WHERE jti LIKE 'smoke-del-%'" >/dev/null; }
clean
# N0DEL, a member of club N0DLC, who also holds the Winlink callsign's claim (as the smoke's stand-in)
as N0DEL N0DEL '{"clubs":[{"id":"club-n0dlc","callsign":"N0DLC","role":"owner","verified":true}]}'
P=$(curl -s -H @$T/N0DEL "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0DEL-10","gridsquare":"DN16","channels":[{"frequencyKhz":7101.5,"modem":"mercury"}]}' | jq -r .id)
C=$(curl -s -H @$T/N0DEL "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0DLC-10","gridsquare":"DN16","channels":[{"frequencyKhz":3590,"modem":"ardop","variant":"2000"}]}' | jq -r .id)
WLID=$(psql "$DB" -Atc "SELECT id FROM gateway WHERE source='winlink' AND callsign='$WLGW'")
psql "$DB" -qc "UPDATE gateway SET owner_sub='sub-N0DEL', claimed_at=now(), owner_comments='generator', software='LinBPQ' WHERE id='$WLID'" >/dev/null
W=$(curl -s -H @$T/N0DEL "${J[@]}" -X POST $B/api/v1/me/watchers -d '{"name":"del-sdr","gridsquare":"DN16ab"}' | jq -r .id)
K=$(wkey N0DEL $W)
NOW=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
echo "{\"type\":\"status\",\"id\":\"01JDEL$(date +%s%N)\",\"ts\":\"$NOW\"}" | curl -s -o /dev/null -H "x-api-key: $K" --data-binary @- $B/api/v1/watch/ingest
curl -s -o /dev/null -H @$T/N0DEL "${J[@]}" -X POST $B/api/v1/gateways/$C/report -d '{"reason":"smoke"}'
psql "$DB" -qc "INSERT INTO audit_log (actor_sub, action, target, detail) VALUES
  ('sub-N0DEL','smoke.del.actor','x','{\"callsign\":\"N0DEL\",\"note\":\"by sub-N0DEL\"}'),
  ('sub-STAFF','smoke.del.target','sub-N0DEL','{\"name\":\"Del Person\",\"role\":\"moderator\"}');
  INSERT INTO callsign_optout (callsign, reason, created_by_sub) VALUES ('N0DEL','asked','sub-N0DEL');
  INSERT INTO revoked_key (jti, sub, exp, revoked_at, source) VALUES ('smoke-del-1','sub-N0DEL', now() + interval '1 day', now(), 'webhook')" >/dev/null
check "set up: 2 listings, 1 watcher with events" "2/1/1" "$(psql "$DB" -Atc "SELECT (SELECT count(*) FROM gateway WHERE source='openrms' AND base_callsign IN ('N0DEL','N0DLC'))||'/'||(SELECT count(*) FROM watcher WHERE id='$W')||'/'||(SELECT count(*)>0 FROM watch_event WHERE watcher_id='$W')::int")"

say "user.deleted"
check "webhook applied" 200 "$(hook user.deleted '{"sub":"sub-N0DEL"}')"
check "own listing deleted (with channels)" "0/0" "$(psql "$DB" -Atc "SELECT (SELECT count(*) FROM gateway WHERE id='$P')||'/'||(SELECT count(*) FROM channel WHERE gateway_id='$P')")"
check "club listing kept, member link cleared" "1/" "$(psql "$DB" -Atc "SELECT count(*)||'/'||coalesce(max(owner_sub),'') FROM gateway WHERE id='$C'")"
check "Winlink listing kept, claim and owner details cleared" "1///" "$(psql "$DB" -Atc "SELECT count(*)||'/'||coalesce(max(owner_sub),'')||'/'||coalesce(max(owner_comments),'')||'/'||coalesce(max(software),'') FROM gateway WHERE id='$WLID'")"
check "watcher, its events and key binding deleted" "0/0/0" "$(psql "$DB" -Atc "SELECT (SELECT count(*) FROM watcher WHERE id='$W')||'/'||(SELECT count(*) FROM watch_event WHERE watcher_id='$W')||'/'||(SELECT count(*) FROM watcher_key WHERE owner_sub='sub-N0DEL')")"
check "audit: actor pseudonymised, callsign dropped from detail" "deleted:/null/by deleted:" "$(psql "$DB" -Atc "SELECT left(actor_sub,8)||'/'||coalesce(detail::jsonb->>'callsign','null')||'/'||left(detail::jsonb->>'note',11) FROM audit_log WHERE action='smoke.del.actor'")"
check "audit: target pseudonymised, name dropped, rest kept" "deleted:/null/moderator" "$(psql "$DB" -Atc "SELECT left(target,8)||'/'||coalesce(detail::jsonb->>'name','null')||'/'||(detail::jsonb->>'role') FROM audit_log WHERE action='smoke.del.target'")"
check "same pseudonym across the deletion" 1 "$(psql "$DB" -Atc "SELECT count(DISTINCT x) FROM (SELECT actor_sub x FROM audit_log WHERE action='smoke.del.actor' UNION ALL SELECT target FROM audit_log WHERE action='smoke.del.target' UNION ALL SELECT created_by_sub FROM callsign_optout WHERE callsign='N0DEL' UNION ALL SELECT sub FROM revoked_key WHERE jti='smoke-del-1') s")"
check "report kept without its reporter" "1/0" "$(psql "$DB" -Atc "SELECT count(*)||'/'||count(reporter_sub) FROM abuse_report WHERE gateway_id='$C'")"
check "callsign opt-out kept" 1 "$(psql "$DB" -Atc "SELECT count(*) FROM callsign_optout WHERE callsign='N0DEL'")"
check "denylist row kept (still refuses the key), sub pseudonymised" "1/0" "$(psql "$DB" -Atc "SELECT count(*)||'/'||count(*) FILTER (WHERE sub='sub-N0DEL') FROM revoked_key WHERE jti='smoke-del-1'")"
check "the raw sub survives only in the tombstone" "0/1" "$(psql "$DB" -Atc "SELECT (SELECT count(*) FROM account_cache WHERE sub='sub-N0DEL')+(SELECT count(*) FROM audit_log WHERE actor_sub='sub-N0DEL' OR target='sub-N0DEL' OR detail LIKE '%sub-N0DEL%')+(SELECT count(*) FROM gateway WHERE owner_sub='sub-N0DEL')+(SELECT count(*) FROM account_club_member WHERE sub='sub-N0DEL')||'/'||(SELECT count(*) FROM account_tombstone WHERE sub='sub-N0DEL')")"
check "the event again: still 200 (idempotent)" 200 "$(hook user.deleted '{"sub":"sub-N0DEL"}')"
check "a token from before the deletion recreates nothing" 0 "$(curl -s -o /dev/null -H @$T/N0DEL $B/api/v1/me; psql "$DB" -Atc "SELECT count(*) FROM account_cache WHERE sub='sub-N0DEL'")"

psql "$DB" -qc "DELETE FROM abuse_report WHERE gateway_id='$C'" >/dev/null
clean
finish
