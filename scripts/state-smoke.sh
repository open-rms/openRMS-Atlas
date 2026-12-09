#!/usr/bin/env bash
# Sysop-declared state (PUT/DELETE /me/gateways/{id}/state): who may set and clear it, validation,
# the 30/h key limit, the audit log, expiry with no job, and the compat feed (a declared gateway
# leaves it only if it is an openRMS listing or its owner is verified; every other row is unchanged,
# PUBLIC and unlisted codes alike).
# Feed hashes leave out HoursSinceStatus, which ticks for some row nearly every minute; a row
# crossing the 48 h window edge mid-run can still fail a hash check spuriously. Channels are
# compared sorted: an import may reorder channels that share a frequency (pre-existing).
set -uo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh
# A Winlink listing that is in the default 48 h feed window, under a base callsign nobody has claimed.
WLA=$(psql "$DB" -Atc "SELECT callsign FROM (SELECT DISTINCT ON (base_callsign) callsign, base_callsign FROM gateway WHERE source='winlink' AND removed_at IS NULL AND callsign LIKE '%-%' AND owner_sub IS NULL AND owner_club_id IS NULL AND winlink_last_status > now() - interval '24 hours' ORDER BY base_callsign, callsign) x WHERE base_callsign NOT IN (SELECT base_callsign FROM gateway WHERE source='openrms') OFFSET 20 LIMIT 1")
WLABASE=${WLA%%-*}
UNL=STATESMK
forget N0STA STW STO STC STM STS
psql "$DB" -qc "DELETE FROM gateway WHERE source='openrms' AND base_callsign IN ('N0STA','N0STC','N0STD'); DELETE FROM account_club WHERE id='club-stc'" >/dev/null
CLUB='[{"id":"club-stc","callsign":"N0STC","role":"owner","verified":false}]'
as N0STA N0STA; as STW "$WLABASE"; as STO N0STO; as STS N0STS '{"role":"moderator"}'
as STC N0STD "{\"clubs\":$CLUB}"; as STM N0STM '{"clubs":[{"id":"club-stc","callsign":"N0STC","role":"member","verified":false}]}'
# Keys are looked up in the account cache, which a sign-in fills.
for a in N0STA STW STO STC STM STS; do curl -s -o /dev/null -H @$T/$a $B/api/v1/me; done
k() { printf 'Authorization: Bearer %s' "$1"; }
WLAID=$(psql "$DB" -Atc "SELECT id FROM gateway WHERE source='winlink' AND callsign='$WLA'")
GW=$(curl -s -H @$T/N0STA "${J[@]}" -X POST $B/api/v1/me/gateways -d "{\"callsign\":\"N0STA-10\",\"gridsquare\":\"DN16\",\"channels\":[{\"frequencyKhz\":7103.5,\"modem\":\"vara-hf\",\"variant\":\"2300\",\"extraServiceCodes\":[\"$UNL\"]}]}" | jq -r .id)
CG=$(curl -s -H @$T/STC "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0STC-10","gridsquare":"DN16","channels":[{"frequencyKhz":7104.5,"modem":"vara-hf"}]}' | jq -r .id)
W=$(key N0STA gateways:write); WW=$(key STW gateways:write); WO=$(key STO gateways:write); WM=$(key STM gateways:write)
R=$(key N0STA gateways:read); HB=$(key N0STA heartbeat); HW=$(key STW heartbeat)
st() { curl -s -H "$(k "$1")" "${J[@]}" -X PUT $B/api/v1/me/gateways/$2/state -d "$3"; }
stc() { code -H "$(k "$1")" "${J[@]}" -X PUT $B/api/v1/me/gateways/$2/state -d "$3"; }
del() { code -H "$(k "$1")" -X DELETE $B/api/v1/me/gateways/$2/state; }
inc() { curl -s "$B/gateway/status.json?ServiceCodes=$1" | jq --arg c "$2" '[.Gateways[]|select(.Callsign==$c)]|length'; }
# md5 of the feed without the given callsign and this script's own N0ST* listings (their heartbeats move them).
others() { curl -s "$B/gateway/status.json?ServiceCodes=$1" | jq -c --arg c "${2:-}" '.Gateways|map(select(.Callsign!=$c and (.Callsign|startswith("N0ST")|not))|del(.HoursSinceStatus)|.GatewayChannels|=sort_by(tostring))' | md5sum | cut -c1-12; }
# md5 of one gateway's feed row (HoursSinceStatus left out, channels sorted, as in others).
row() { curl -s "$B/gateway/status.json?ServiceCodes=$1" | jq -c --arg c "$2" '.Gateways[]|select(.Callsign==$c)|del(.HoursSinceStatus)|.GatewayChannels|=sort_by(tostring)' | md5sum | cut -c1-12; }
at() { date -u -d "$1" +%Y-%m-%dT%H:%M:%SZ; }

say "nothing declared: the feed is unchanged"
check "own listing: declared null" null "$(curl -s $B/api/v1/gateways/$GW | jq -c .declared)"
check "Winlink row in the PUBLIC feed" 1 "$(inc PUBLIC $WLA)"
check "own listing in the $UNL (unlisted) feed" 1 "$(inc $UNL N0STA-10)"
PUB0=$(others PUBLIC)
PUBO=$(others PUBLIC $WLA); UNLO=$(others $UNL N0STA-10)

say "owner declares (key with gateways:write)"
P=$(st $W $GW "{\"state\":\"maintenance\",\"note\":\"PA replacement\",\"until\":\"$(at '+2 days')\"}")
check "PUT: 200 body" "maintenance/PA replacement/owner/true" "$(echo "$P" | jq -r '.declared|"\(.state)/\(.note)/\(.by)/\(.at != null)"')"
check "until stored as sent" "$(at '+2 days' | sed 's/Z$//')" "$(echo "$P" | jq -r '.declared.until' | cut -c1-19)"
check "public /gateways/{id} carries it" maintenance "$(curl -s $B/api/v1/gateways/$GW | jq -r .declared.state)"
check "derived status untouched" listed "$(curl -s $B/api/v1/gateways/$GW | jq -r .status)"
check "list and /me/gateways carry it" "maintenance/maintenance" "$(curl -s "$B/api/v1/gateways?q=N0STA" | jq -r '.gateways[0].declared.state')/$(curl -s -H "$(k $R)" $B/api/v1/me/gateways | jq -r --arg id "$GW" '.gateways[]|select(.id==$id)|.declared.state')"
check "dumps: json and csv" "maintenance/maintenance" "$(curl -s "$B/api/v1/dumps/latest.json?serviceCode=$UNL" | jq -r '.gateways[]|select(.callsign=="N0STA-10")|.declared.state')/$(curl -s "$B/api/v1/dumps/latest.csv?serviceCode=$UNL" | grep '^N0STA-10,' | awk -F, '{print $(NF-1)}')"
check "out of the $UNL feed" 0 "$(inc $UNL N0STA-10)"
check "the rest of the $UNL feed byte-identical" "$UNLO" "$(others $UNL N0STA-10)"
check "heartbeat still accepted, warns declared_state_active" "true/declared_state_active" "$(curl -s -H "$(k $HB)" "${J[@]}" -X POST $B/api/v1/gateways/$GW/heartbeat -d '{}' | jq -r '"\(.ok)/\(.warnings|join(","))"')"
check "online by heartbeat, still declared, still out of the feed" "online/maintenance/0" "$(curl -s $B/api/v1/gateways/$GW | jq -r '"\(.status)/\(.declared.state)"')/$(inc $UNL N0STA-10)"
check "default until: 72 h" "$(at '+72 hours' | cut -c1-15)" "$(st $W $GW '{"state":"offline"}' | jq -r .declared.until | cut -c1-15)"
check "audit: set, with state and until, no note" "gateway.state.set/offline/false" "$(psql "$DB" -Atc "SELECT action || '/' || (detail::jsonb->>'state') || '/' || (detail LIKE '%PA replacement%') FROM audit_log WHERE target='$GW' ORDER BY id DESC LIMIT 1")"
check "owner clears: 200, declared null" "200/null" "$(del $W $GW)/$(curl -s $B/api/v1/gateways/$GW | jq -c .declared)"
check "audit: clear" gateway.state.clear "$(psql "$DB" -Atc "SELECT action FROM audit_log WHERE target='$GW' ORDER BY id DESC LIMIT 1")"
check "clear again: still 200" 200 "$(del $W $GW)"
check "back in the $UNL feed" 1 "$(inc $UNL N0STA-10)"

say "validation"
check "until 30 days ahead: 200" 200 "$(stc $W $GW "{\"state\":\"offline\",\"until\":\"$(at '+30 days -1 minute')\"}")"
check "until 31 days ahead: 400" 400 "$(stc $W $GW "{\"state\":\"offline\",\"until\":\"$(at '+31 days')\"}")"
check "until in the past: 400" 400 "$(stc $W $GW "{\"state\":\"offline\",\"until\":\"$(at '-1 hour')\"}")"
check "unknown state: 400" 400 "$(stc $W $GW '{"state":"open"}')"
check "201-char note: 400" 400 "$(stc $W $GW "$(jq -cn '{state:"offline",note:("x"*201)}')")"
check "multi-line note: 400" 400 "$(stc $W $GW '{"state":"offline","note":"a\nb"}')"
check "extra field: 400" 400 "$(stc $W $GW '{"state":"offline","hidden":true}')"
check "a 400 leaves the earlier state" offline "$(curl -s $B/api/v1/gateways/$GW | jq -r .declared.state)"
del $W $GW >/dev/null

say "who may set it"
check "heartbeat key (wrong scope): 403" 403 "$(stc $HB $GW '{"state":"offline"}')"
check "read key: 403" 403 "$(stc $R $GW '{"state":"offline"}')"
check "another account: 404 (can't hide a rival)" 404 "$(stc $WO $GW '{"state":"offline"}')"
check "another account can't clear: 404" 404 "$(del $WO $GW)"
check "sign-in works too" 200 "$(code -H @$T/N0STA "${J[@]}" -X PUT $B/api/v1/me/gateways/$GW/state -d '{"state":"offline"}')"
check "staff can't set through /me: 404" 404 "$(code -H @$T/STS "${J[@]}" -X PUT $B/api/v1/me/gateways/$CG/state -d '{"state":"offline"}')"
check "a non-staff user can't use the admin clear: 403" 403 "$(code -H @$T/STO -X DELETE $B/api/v1/admin/gateways/$GW/state)"
check "staff clear (admin route): 200" "200/null" "$(code -H @$T/STS -X DELETE $B/api/v1/admin/gateways/$GW/state)/$(curl -s $B/api/v1/gateways/$GW | jq -c .declared)"
check "audit: staff clear by the moderator" "gateway.state.clear/sub-STS" "$(psql "$DB" -Atc "SELECT action || '/' || actor_sub FROM audit_log WHERE target='$GW' ORDER BY id DESC LIMIT 1")"
check "club member on a club listing: 200, by club" "club" "$(st $WM $CG '{"state":"maintenance"}' | jq -r .declared.by)"
check "club.member_removed webhook" 200 "$(hook club.member_removed '{"clubId":"club-stc","sub":"sub-STM"}')"
check "removed member: 404" 404 "$(del $WM $CG)"

say "claimed Winlink listing ($WLA)"
check "unclaimed: its callsign holder gets 404" 404 "$(stc $WW $WLAID '{"state":"offline"}')"
check "claim" 200 "$(code -H @$T/STW -X POST $B/api/v1/me/gateways/$WLAID/claim)"
ROW0=$(row PUBLIC $WLA)
check "unverified claimer declares: 200, badge data set" "200/offline" "$(stc $WW $WLAID '{"state":"offline"}')/$(curl -s $B/api/v1/gateways/$WLAID | jq -r .declared.state)"
check "unverified claim can't remove a Winlink row: still in the feed, row unchanged" "1/$ROW0" "$(inc PUBLIC $WLA)/$(row PUBLIC $WLA)"
check "its heartbeat still warns" declared_state_active "$(curl -s -H "$(k $HW)" -X POST $B/api/v1/gateways/$WLAID/heartbeat | jq -r '.warnings|join(",")')"
as STW "$WLABASE" '{"callsign_verified":true}'; curl -s -o /dev/null -H @$T/STW $B/api/v1/me
check "verified claimer declares: 200" 200 "$(stc $WW $WLAID "{\"state\":\"offline\",\"note\":\"antenna down\",\"until\":\"$(at '+1 day')\"}")"
check "out of the PUBLIC feed" 0 "$(inc PUBLIC $WLA)"
check "clearing restores the row unchanged" "200/1/$ROW0" "$(del $WW $WLAID)/$(inc PUBLIC $WLA)/$(row PUBLIC $WLA)"
check "declare again" 200 "$(stc $WW $WLAID "{\"state\":\"offline\",\"note\":\"antenna down\",\"until\":\"$(at '+1 day')\"}")"
check "every other PUBLIC row byte-identical" "$PUBO" "$(others PUBLIC $WLA)"
check "channels and status still Winlink's" "$(psql "$DB" -Atc "SELECT count(*) FROM channel WHERE gateway_id='$WLAID'")/true" "$(curl -s $B/api/v1/gateways/$WLAID | jq -r '"\(.channels|length)/\(.status != null)"')"
check "claimer's heartbeat warns" declared_state_active "$(curl -s -H "$(k $HW)" -X POST $B/api/v1/gateways/$WLAID/heartbeat | jq -r '.warnings|join(",")')"
pnpm -s cli import-winlink >/dev/null 2>&1
check "survives an hourly import" "offline/antenna down/0" "$(curl -s $B/api/v1/gateways/$WLAID | jq -r '"\(.declared.state)/\(.declared.note)"')/$(inc PUBLIC $WLA)"
check "release clears it" "200/null" "$(code -H @$T/STW -X POST $B/api/v1/me/gateways/$WLAID/release)/$(curl -s $B/api/v1/gateways/$WLAID | jq -c .declared)"
check "back in the PUBLIC feed; whole feed as before" "1/$PUB0" "$(inc PUBLIC $WLA)/$(others PUBLIC)"

say "expiry with no job"
check "declare until 4 s from now" 200 "$(stc $W $GW "{\"state\":\"maintenance\",\"until\":\"$(at '+4 seconds')\"}")"
check "out of the feed" 0 "$(inc $UNL N0STA-10)"
sleep 5
check "after until: back in the feed, declared null, no write needed" "1/null" "$(inc $UNL N0STA-10)/$(curl -s $B/api/v1/gateways/$GW | jq -c .declared)"
check "and the heartbeat no longer warns" 0 "$(curl -s -H "$(k $HB)" -X POST $B/api/v1/gateways/$GW/heartbeat | jq '.warnings|length')"

say "30 state changes per hour per key"
RL=$(key N0STA gateways:write)
for i in $(seq 1 29); do curl -s -o /dev/null -H "$(k $RL)" -X DELETE $B/api/v1/me/gateways/$GW/state; done
check "30th accepted" 200 "$(del $RL $GW)"
check "31st: 429" 429 "$(del $RL $GW)"
check "other gateways:write routes on that key unaffected" 200 "$(code -H "$(k $RL)" "${J[@]}" -X PUT $B/api/v1/me/gateways/$GW/channels -d '{"channels":[{"frequencyKhz":7103.5,"modem":"vara-hf","variant":"2300","extraServiceCodes":["STATESMK"]}]}')"

psql "$DB" -qc "DELETE FROM audit_log WHERE target IN ('$GW','$CG','$WLAID') AND action LIKE 'gateway.state.%'" >/dev/null
forget N0STA STW STO STC STM STS
psql "$DB" -qc "DELETE FROM gateway WHERE source='openrms' AND base_callsign IN ('N0STA','N0STC','N0STD'); DELETE FROM account_club WHERE id='club-stc'; DELETE FROM service_code WHERE code='$UNL'" >/dev/null
finish
