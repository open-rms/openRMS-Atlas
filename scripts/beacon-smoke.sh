#!/usr/bin/env bash
# Gateway software such as openrms-beacon: heartbeats on own and claimed Winlink listings (live,
# mode, detected, warnings), the shared 120/h key limit, that the compat feed never changes, and
# channel sync (PUT /me/gateways/{id}/channels).
set -uo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh
# Two Winlink listings under different base callsigns: one to claim, one left unclaimed (later
# claimed by a club). Both last reported over 3 h ago, so a heartbeat-made "online" would show.
# The feed hash includes HoursSinceStatus: a run that straddles the hour can fail spuriously.
read -r WLA WLU <<<"$(psql "$DB" -Atc "SELECT string_agg(callsign, ' ') FROM (SELECT DISTINCT ON (base_callsign) callsign FROM gateway WHERE source='winlink' AND removed_at IS NULL AND callsign LIKE '%-%' AND owner_sub IS NULL AND owner_club_id IS NULL AND winlink_last_status < now() - interval '3 hours' ORDER BY base_callsign, callsign OFFSET 10 LIMIT 2) x")"
WLABASE=${WLA%%-*}; WLUBASE=${WLU%%-*}
forget N0BCN BCW BCO BCM
psql "$DB" -qc "DELETE FROM account_club WHERE id='club-bcw'" >/dev/null
psql "$DB" -qc "DELETE FROM gateway WHERE source='openrms' AND base_callsign IN ('N0BCN','$WLABASE')" >/dev/null
as N0BCN N0BCN; as BCW "$WLABASE"
k() { printf 'Authorization: Bearer %s' "$1"; }
hb() { curl -s -H "$(k "$1")" "${J[@]}" -X POST $B/api/v1/gateways/$2/heartbeat -d "${3:-{\}}"; }
WLAID=$(psql "$DB" -Atc "SELECT id FROM gateway WHERE source='winlink' AND callsign='$WLA'")
WLUID=$(psql "$DB" -Atc "SELECT id FROM gateway WHERE source='winlink' AND callsign='$WLU'")
WLAF=$(psql "$DB" -Atc "SELECT frequency_hz FROM channel WHERE gateway_id='$WLAID' ORDER BY frequency_hz LIMIT 1")
CODES=$(psql "$DB" -Atc "SELECT string_agg(DISTINCT service_code, ',') FROM channel WHERE gateway_id='$WLAID'")
feed() { curl -s "$B/gateway/status.json?extensions=1&HistoryHours=720&ServiceCodes=$CODES" | jq -c --arg c "$WLA" '.Gateways[]|select(.Callsign==$c)'; }
GW=$(curl -s -H @$T/N0BCN "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0BCN-10","gridsquare":"DN16","channels":[{"frequencyKhz":7103.5,"modem":"vara-hf","variant":"2300"}]}' | jq -r .id)
H=$(key N0BCN heartbeat); HW=$(key BCW heartbeat)

say "openRMS listing: heartbeat as before, plus live fields and warnings"
check "old-style empty heartbeat: ok, no warnings" "true/0" "$(hb $H $GW | jq -r '"\(.ok)/\(.warnings|length)"')"
check "status online" online "$(curl -s $B/api/v1/gateways/$GW | jq -r .status)"
check "dial 1.5 kHz below the channel: no warning" 0 "$(hb $H $GW '{"currentFrequencyHz":7102000,"currentModem":"vara-hf","mode":"PKTUSB","busy":false,"detected":[{"modem":"vara-hf","confirmed":true},{"modem":"ardop","confirmed":false}]}' | jq '.warnings|length')"
check "live stored" "7102000/vara-hf/PKTUSB/false/vara-hf:true,ardop:false" "$(curl -s $B/api/v1/gateways/$GW | jq -r '.live|"\(.currentFrequencyHz)/\(.currentModem)/\(.mode)/\(.busy)/\([.detected[]|"\(.modem):\(.confirmed)"]|join(","))"')"
check "off-channel frequency and modem: warnings, still 200" "frequency_unlisted,modem_unlisted/200" "$(hb $H $GW '{"currentFrequencyHz":14105000,"currentModem":"ardop"}' | jq -r '.warnings|join(",")')/$(code -H "$(k $H)" "${J[@]}" -X POST $B/api/v1/gateways/$GW/heartbeat -d '{}')"
check "an unknown detected modem: 400" 400 "$(code -H "$(k $H)" "${J[@]}" -X POST $B/api/v1/gateways/$GW/heartbeat -d '{"detected":[{"modem":"nope","confirmed":true}]}')"
check "the next heartbeat replaces live whole" "null/[]" "$(curl -s $B/api/v1/gateways/$GW | jq -c '[.live.mode, .live.detected]' | jq -r '"\(.[0])/\(.[1]|tojson)"')"

say "claimed Winlink listing ($WLA)"
check "unclaimed: its callsign holder's key gets 404" 404 "$(code -H "$(k $HW)" "${J[@]}" -X POST $B/api/v1/gateways/$WLAID/heartbeat -d '{}')"
BEFORE=$(feed | md5sum | cut -c1-12); CHBEFORE=$(curl -s $B/api/v1/gateways/$WLAID | jq -c '[.channels[]|[.frequencyHz,.modem,.serviceCode]]')
check "claim" 200 "$(code -H @$T/BCW -X POST $B/api/v1/me/gateways/$WLAID/claim)"
check "claimer's key: 200, frequency on the listed channel" "true/0" "$(hb $HW $WLAID "{\"currentFrequencyHz\":$((WLAF - 1500)),\"mode\":\"PKTUSB\",\"software\":\"openrms-beacon 0.1\"}" | jq -r '"\(.ok)/\(.warnings|length)"')"
RW=$(key BCW gateways:read); RN=$(key N0BCN gateways:read)
MINE=$(curl -s -H "$(k $RW)" $B/api/v1/me/gateways)
check "/me/gateways (read key): claimed Winlink row, source winlink, channels read-only" "winlink/true" "$(echo "$MINE" | jq -r --arg id "$WLAID" '.gateways[]|select(.id==$id)|"\(.source)/\(.channelsReadOnly)"')"
check "that id takes the claimer's heartbeat" 200 "$(code -H "$(k $HW)" "${J[@]}" -X POST $B/api/v1/gateways/$(echo "$MINE" | jq -r --arg c "$WLA" '.gateways[]|select(.callsign==$c)|.id')/heartbeat -d "{\"currentFrequencyHz\":$((WLAF - 1500)),\"mode\":\"PKTUSB\"}")"
check "another account's /me/gateways doesn't list it" "0" "$(curl -s -H "$(k $RN)" $B/api/v1/me/gateways | jq --arg id "$WLAID" '[.gateways[]|select(.id==$id)]|length')"
check "openRMS rows unchanged: first, source openrms, channels editable" "N0BCN-10/openrms/false" "$(curl -s -H "$(k $RN)" $B/api/v1/me/gateways | jq -r '.gateways[0]|"\(.callsign)/\(.source)/\(.channelsReadOnly)"')"
check "sign-in sees the same list" "$(echo "$MINE" | jq -c '[.gateways[].id]')" "$(curl -s -H @$T/BCW $B/api/v1/me/gateways | jq -c '[.gateways[].id]')"
check "another user's key: 404" 404 "$(code -H "$(k $H)" "${J[@]}" -X POST $B/api/v1/gateways/$WLAID/heartbeat -d '{}')"
check "claimer's key on an unclaimed listing: 404" 404 "$(code -H "$(k $HW)" "${J[@]}" -X POST $B/api/v1/gateways/$WLUID/heartbeat -d '{}')"
R=$(curl -s $B/api/v1/gateways/$WLAID)
check "live, software and lastHeartbeatAt recorded" "PKTUSB/openrms-beacon 0.1/true" "$(echo "$R" | jq -r '"\(.live.mode)/\(.software)/\(.lastHeartbeatAt != null)"')"
check "status still Winlink-derived" "$(psql "$DB" -Atc "SELECT CASE WHEN winlink_last_status > now() - interval '3 hours' THEN 'online' WHEN winlink_last_status > now() - interval '48 hours' THEN 'stale' ELSE 'offline' END FROM gateway WHERE id='$WLAID'")" "$(echo "$R" | jq -r .status)"
check "compat feed row byte-identical after claim + heartbeat" "$BEFORE" "$(feed | md5sum | cut -c1-12)"
pnpm -s cli import-winlink >/dev/null 2>&1
check "after an hourly import: live, software, lastHeartbeatAt kept" "PKTUSB/openrms-beacon 0.1/$(echo "$R" | jq -r .lastHeartbeatAt)" "$(curl -s $B/api/v1/gateways/$WLAID | jq -r '"\(.live.mode)/\(.software)/\(.lastHeartbeatAt)"')"
check "after an import: feed row still identical" "$BEFORE" "$(feed | md5sum | cut -c1-12)"
check "after an import: heartbeat still matches the channel" 0 "$(hb $HW $WLAID "{\"currentFrequencyHz\":$((WLAF - 1500)),\"mode\":\"PKTUSB\"}" | jq '.warnings|length')"
check "feed carries no live data" 0 "$(feed | grep -c 'PKTUSB\|openrms-beacon\|currentFrequency')"
check "API channels unchanged (Winlink's)" "$CHBEFORE" "$(echo "$R" | jq -c '[.channels[]|[.frequencyHz,.modem,.serviceCode]]')"

say "one 120/hour limit per key across both kinds of listing"
RL=$(key BCW heartbeat)
check "first on the openRMS-style path" 404 "$(code -H "$(k $RL)" -X POST $B/api/v1/gateways/$GW/heartbeat)"
for i in $(seq 1 118); do curl -s -o /dev/null -H "$(k $RL)" -X POST $B/api/v1/gateways/$WLAID/heartbeat; done
check "120th (claimed Winlink) still accepted" 200 "$(code -H "$(k $RL)" -X POST $B/api/v1/gateways/$WLAID/heartbeat)"
check "121st in the hour: 429" 429 "$(code -H "$(k $RL)" -X POST $B/api/v1/gateways/$WLAID/heartbeat)"
check "another key is unaffected" 200 "$(code -H "$(k $HW)" -X POST $B/api/v1/gateways/$WLAID/heartbeat)"

say "channel sync (PUT /me/gateways/{id}/channels)"
W=$(key N0BCN gateways:write); WW=$(key BCW gateways:write)
put() { curl -s -H "$(k "$1")" "${J[@]}" -X PUT $B/api/v1/me/gateways/$2/channels -d "$3"; }
pcode() { code -H "$(k "$1")" "${J[@]}" -X PUT $B/api/v1/me/gateways/$2/channels -d "$3"; }
G0=$(curl -s $B/api/v1/gateways/$GW); ID0=$(echo "$G0" | jq -r '.channels[0].id')
C1='{"channels":[{"frequencyKhz":7103.5,"modem":"vara-hf","variant":"2300"}]}'
C2='{"channels":[{"frequencyKhz":7103.5,"modem":"vara-hf","variant":"2300","notes":"dipole"},{"frequencyKhz":145050,"modem":"packet","variant":"1200"}]}'
check "same list: unchanged, same id" "0/0/0/1/$ID0" "$(put $W $GW "$C1" | jq -r '"\(.added)/\(.updated)/\(.removed)/\(.unchanged)/\(.channels[0].id)"')"
check "add one, update one: id kept" "1/1/0/0/$ID0" "$(put $W $GW "$C2" | jq -r '"\(.added)/\(.updated)/\(.removed)/\(.unchanged)/\([.channels[]|select(.frequencyHz==7103500)][0].id)"')"
check "repeat: idempotent" "0/0/0/2" "$(put $W $GW "$C2" | jq -r '"\(.added)/\(.updated)/\(.removed)/\(.unchanged)"')"
check "drop one; notes left out reset to the default (an update)" "0/1/1/0" "$(put $W $GW "$C1" | jq -r '"\(.added)/\(.updated)/\(.removed)/\(.unchanged)"')"
G1=$(curl -s $B/api/v1/gateways/$GW)
check "comments, location, emcomm, confirmedAt untouched" "$(echo "$G0" | jq -c '[.comments,.gridsquare,.latitude,.emcomm,.confirmedAt]')" "$(echo "$G1" | jq -c '[.comments,.gridsquare,.latitude,.emcomm,.confirmedAt]')"
check "the same channel twice: 400" 400 "$(pcode $W $GW '{"channels":[{"frequencyKhz":7103.5,"modem":"vara-hf"},{"frequencyHz":7103500,"modem":"vara-hf"}]}')"
check "65 channels: 400" 400 "$(pcode $W $GW "$(jq -cn '{channels:[range(65)|{frequencyKhz:(7000+.),modem:"ardop"}]}')")"
check "empty list: 400" 400 "$(pcode $W $GW '{"channels":[]}')"
check "heartbeat key (wrong scope): 403" 403 "$(pcode $H $GW "$C1")"
check "someone else's listing: 404" 404 "$(pcode $WW $GW "$C1")"
check "claimed Winlink listing: 409, says why" "409/Winlink's own list" "$(pcode $WW $WLAID "$C1")/$(put $WW $WLAID "$C1" | jq -r .error | grep -o "Winlink's own list")"
check "unclaimed Winlink listing: 404" 404 "$(pcode $WW $WLUID "$C1")"
check "/details takes a gateways:write key" 200 "$(code -H "$(k $WW)" "${J[@]}" -X PUT $B/api/v1/me/gateways/$WLAID/details -d '{"comments":"beacon test"}')"

say "release clears the heartbeat data"
check "release" 200 "$(code -H @$T/BCW -X POST $B/api/v1/me/gateways/$WLAID/release)"
check "live, software, lastHeartbeatAt cleared" "{}/null/null" "$(curl -s $B/api/v1/gateways/$WLAID | jq -c '[.live, .software, .lastHeartbeatAt]' | jq -r '"\(.[0]|tojson)/\(.[1])/\(.[2])"')"
check "heartbeat after release: 404" 404 "$(code -H "$(k $HW)" -X POST $B/api/v1/gateways/$WLAID/heartbeat)"
check "compat feed row still identical" "$BEFORE" "$(feed | md5sum | cut -c1-12)"

say "club claim ($WLU): any member's key, not a removed member's"
CL="[{\"id\":\"club-bcw\",\"callsign\":\"$WLUBASE\",\"role\":\"owner\",\"verified\":false}]"
as BCO N0BCO "{\"clubs\":$CL}"; as BCM N0BCM "{\"clubs\":[{\"id\":\"club-bcw\",\"callsign\":\"$WLUBASE\",\"role\":\"member\",\"verified\":false}]}"
curl -s -o /dev/null -H @$T/BCM $B/api/v1/me
check "club owner claims it for the club" 200 "$(code -H @$T/BCO -X POST $B/api/v1/me/gateways/$WLUID/claim)"
HM=$(key BCM heartbeat)
check "a member's key (not the claimer): 200" 200 "$(code -H "$(k $HM)" -X POST $B/api/v1/gateways/$WLUID/heartbeat)"
check "club.member_removed webhook" 200 "$(hook club.member_removed '{"clubId":"club-bcw","sub":"sub-BCM"}')"
check "the removed member's key: 404" 404 "$(code -H "$(k $HM)" -X POST $B/api/v1/gateways/$WLUID/heartbeat)"
check "club.deleted clears the claim and live" "false/{}" "$(hook club.deleted '{"id":"club-bcw"}' >/dev/null; curl -s $B/api/v1/gateways/$WLUID | jq -c '[.claimed, .live]' | jq -r '"\(.[0])/\(.[1]|tojson)"')"

forget N0BCN BCW BCO BCM
psql "$DB" -qc "DELETE FROM account_club WHERE id='club-bcw'" >/dev/null
finish
