#!/usr/bin/env bash
# End-to-end: custom service codes and their visibility. An unlisted code is never enumerated
# (list, detail, stats, code list, dumps, compat feed) and matches only an exact request.
# Each run looks up 4 distinct non-public codes, which count toward the per-IP hourly limit
# (UNLISTED_CODES_PER_HOUR); raise it in .env if you rerun this many times in an hour.
set -uo pipefail
cd "$(dirname "$0")/.."
. scripts/lib.sh
cleanup() { forget N0SCA; psql "$DB" -qc "DELETE FROM service_code WHERE code LIKE 'ZZ%'; DELETE FROM service_code_search WHERE code LIKE 'ZZ%'" >/dev/null; }
cleanup
as N0SCA N0SCA; as N0SCS N0SCS '{"role":"admin"}'; as N0SCM N0SCM '{"role":"moderator"}'

say "sysops add custom codes"
check "invalid code refused" 400 "$(code -H @$T/N0SCA "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0SCA-10","gridsquare":"DN16","channels":[{"frequencyKhz":3590,"modem":"ardop","serviceCode":"MY-GRP"}]}')"
G1=$(curl -s -H @$T/N0SCA "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0SCA-10","gridsquare":"DN16ra","latitude":46.73,"longitude":-117.0,"channels":[{"frequencyKhz":3590,"modem":"ardop","variant":"2000","extraServiceCodes":["zzgrp1"]}]}' | jq -r .id)
G2=$(curl -s -H @$T/N0SCA "${J[@]}" -X POST $B/api/v1/me/gateways -d '{"callsign":"N0SCA-11","gridsquare":"DN16","channels":[{"frequencyKhz":7101.5,"modem":"ardop","variant":"500","serviceCode":"ZZGRP1"}]}' | jq -r .id)
check "both gateways created" true "$([ ${#G1} = 36 ] && [ ${#G2} = 36 ] && echo true)"
check "new code registered as unlisted" unlisted "$(psql "$DB" -Atc "SELECT visibility FROM service_code WHERE code='ZZGRP1'")"
check "owner sees the stored codes" "PUBLIC/ZZGRP1" "$(curl -s -H @$T/N0SCA $B/api/v1/me/gateways | jq -r '.gateways[]|select(.callsign=="N0SCA-10")|.channels[0]|"\(.serviceCode)/\(.extraServiceCodes|join(","))"')"

say "unlisted: never enumerated"
check "list: unlisted-only gateway hidden" 0 "$(curl -s "$B/api/v1/gateways?q=N0SCA-11" | jq .total)"
check "list: mixed channel shows public code only" "PUBLIC" "$(curl -s "$B/api/v1/gateways?q=N0SCA-10" | jq -r '.gateways[0].channels[0].serviceCodes|join(",")')"
check "detail: unlisted-only gateway 404" 404 "$(code $B/api/v1/gateways/N0SCA-11)"
check "stats: not counted" null "$(curl -s $B/api/v1/stats | jq .byServiceCode.ZZGRP1)"
check "service-codes: not listed" 0 "$(curl -s $B/api/v1/service-codes | jq '[.serviceCodes[]|select(.code=="ZZGRP1")]|length')"
curl -s $B/api/v1/dumps/latest.csv > $T/dump.csv
check "CSV dump: gateway there, code absent" "1/0" "$(grep -c '^N0SCA-10,' $T/dump.csv)/$(grep -c ZZGRP1 $T/dump.csv)"
check "compat default: absent" 0 "$(curl -s "$B/gateway/status.json?source=openrms" | grep -c ZZGRP1)"

say "unlisted: exact request only"
check "list ?serviceCode=zzgrp1 finds both" "N0SCA-10,N0SCA-11" "$(curl -s "$B/api/v1/gateways?serviceCode=zzgrp1" | jq -r '[.gateways[].callsign]|join(",")')"
check "answer is not cached publicly" "private, no-store" "$(curl -s -D - -o /dev/null "$B/api/v1/gateways?serviceCode=ZZGRP1" | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')"
check "detail with ?serviceCode" 200 "$(code "$B/api/v1/gateways/N0SCA-11?serviceCode=ZZGRP1")"
check "compat ServiceCodes=ZZGRP1" "ARDOP 2000|ZZGRP1,ARDOP 500|ZZGRP1" "$(curl -s -X POST $B/gateway/status.json --data 'ServiceCodes=ZZGRP1&source=openrms' | jq -r '[.Gateways[].GatewayChannels[]|"\(.SupportedModes)|\(.ServiceCode)"]|sort|join(",")')"
check "compat alias serviceCode=ZZGRP1" 2 "$(curl -s "$B/gateway/status.json?serviceCode=ZZGRP1&source=openrms" | jq '[.Gateways[].GatewayChannels[]]|length')"
check "list alias ?serviceCodes=ZZGRP1 (repeatable)" "N0SCA-10,N0SCA-11" "$(curl -s "$B/api/v1/gateways?serviceCodes=PUBLIC&serviceCodes=ZZGRP1&source=openrms" | jq -r '[.gateways[]|select(.callsign|startswith("N0SCA"))|.callsign]|sort|join(",")')"

say "dumps: filter by service code and source"
check "JSON dump ?serviceCode=ZZGRP1: only those, with their visible codes" "N0SCA-10:PUBLIC ZZGRP1,N0SCA-11:ZZGRP1" "$(curl -s "$B/api/v1/dumps/latest.json?serviceCode=ZZGRP1" | jq -r '[.gateways[]|"\(.callsign):\([.channels[].serviceCodes[]]|unique|join(" "))"]|sort|join(",")')"
check "...not cached publicly" "private, no-store" "$(curl -s -D - -o /dev/null "$B/api/v1/dumps/latest.csv?serviceCodes=ZZGRP1" | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')"
check "CSV dump ?serviceCodes=ZZGRP1: 2 rows" 2 "$(curl -s "$B/api/v1/dumps/latest.csv?serviceCodes=ZZGRP1" | grep -c ZZGRP1)"
check "GeoJSON dump ?source=openrms: positioned N0SCA-10 in, nothing else" "true/0" "$(curl -s "$B/api/v1/dumps/latest.geojson?source=openrms" | jq -r '"\(any(.features[]; .properties.callsign=="N0SCA-10"))/\([.features[]|select(.properties.source!="openrms")]|length)"')"
check "...?source=winlink leaves it out" false "$(curl -s "$B/api/v1/dumps/latest.geojson?source=winlink" | jq -r 'any(.features[]; .properties.callsign=="N0SCA-10")')"
check "...?serviceCode=ZZGRP1 finds it at its position" "-117,46.73" "$(curl -s "$B/api/v1/dumps/latest.geojson?serviceCode=ZZGRP1" | jq -r '.features[]|select(.properties.callsign=="N0SCA-10")|.geometry.coordinates|map(tostring)|join(",")')"
check "...and source=winlink: winlink only" "true/0" "$(curl -s "$B/api/v1/dumps/latest.geojson?source=winlink" | jq -r '"\(.features|length>0)/\([.features[]|select(.properties.source!="winlink")]|length)"')"
check "public-only filter stays publicly cacheable" "public, max-age=300" "$(curl -s -D - -o /dev/null "$B/api/v1/dumps/latest.json?serviceCode=PUBLIC" | tr -d '\r' | awk -F': ' 'tolower($1)=="cache-control"{print $2}')"
check "unfiltered dump unchanged: unlisted code absent" 0 "$(curl -s $B/api/v1/dumps/latest.json | grep -c ZZGRP1)"
check "dump: more than 5 non-public codes: 400" 400 "$(code "$B/api/v1/dumps/latest.json?serviceCode=ZZA,ZZB,ZZC,ZZD,ZZE,ZZF")"
psql "$DB" -qc "INSERT INTO service_code (code) VALUES ('ZZGRP2')" >/dev/null
check "more than 5 non-public codes in one request: 400" 400 "$(code "$B/api/v1/gateways?serviceCode=ZZA,ZZB,ZZC,ZZD,ZZE,ZZF")"
check "same in the compat feed" 400 "$(code -X POST $B/gateway/status.json --data 'ServiceCodes=ZZA,ZZB,ZZC,ZZD,ZZE,ZZF')"
check "unknown code and empty unlisted code answer alike" true "$([ "$(curl -s "$B/api/v1/gateways?serviceCode=ZZGRP2")" = "$(curl -s "$B/api/v1/gateways?serviceCode=ZZNOPE")" ] && echo true)"

say "staff"
check "admin lists every code, with sysop count" "ZZGRP1:2:1" "$(curl -s -H @$T/N0SCS $B/api/v1/admin/service-codes | jq -r '.serviceCodes[]|select(.code=="ZZGRP1")|"\(.code):\(.gateways):\(.owners)"')"
check "moderator can't list codes" 403 "$(code -H @$T/N0SCM $B/api/v1/admin/service-codes)"
check "moderator can't change visibility" 403 "$(code -H @$T/N0SCM "${J[@]}" -X PATCH $B/api/v1/admin/service-codes/ZZGRP1 -d '{"visibility":"public"}')"
check "PUBLIC can't be unlisted" 400 "$(code -H @$T/N0SCS "${J[@]}" -X PATCH $B/api/v1/admin/service-codes/PUBLIC -d '{"visibility":"unlisted"}')"
check "admin promotes ZZGRP1" public "$(curl -s -H @$T/N0SCS "${J[@]}" -X PATCH $B/api/v1/admin/service-codes/zzgrp1 -d '{"visibility":"public","description":"Smoke test group"}' | jq -r .visibility)"
check "now listed with its gateways" "2" "$(curl -s $B/api/v1/service-codes | jq '.serviceCodes[]|select(.code=="ZZGRP1")|.gateways')"
check "now enumerated in stats" 2 "$(curl -s $B/api/v1/stats | jq .byServiceCode.ZZGRP1)"
check "audited" 1 "$(psql "$DB" -Atc "SELECT count(*) FROM audit_log WHERE action='servicecode.update' AND target='ZZGRP1' AND actor_sub='sub-N0SCS'")"

say "search demand (admins only, thresholded, no IPs stored)"
# A fresh code each run: a searcher is counted once per code per day, so a reused code would read 0.
DEM="ZZD$(date +%s | tail -c 9)"
curl -s -o /dev/null "$B/api/v1/gateways?serviceCode=$DEM"; curl -s -o /dev/null -X POST $B/gateway/status.json --data "ServiceCodes=$DEM"
sleep 0.3
check "one searcher counted once, two searches" "1/2" "$(psql "$DB" -Atc "SELECT searchers||'/'||searches FROM service_code_search WHERE code='$DEM'")"
check "no IP or hash stored" "code,day,searchers,searches" "$(psql "$DB" -Atc "SELECT string_agg(column_name, ',' ORDER BY ordinal_position) FROM information_schema.columns WHERE table_name='service_code_search'")"
check "below 3 searcher-days: hidden from admins" 0 "$(curl -s -H @$T/N0SCS $B/api/v1/admin/service-codes/searches | jq --arg c "$DEM" '[.searches[]|select(.code==$c)]|length')"
psql "$DB" -qc "INSERT INTO service_code_search (code, day, searchers, searches) VALUES ('$DEM', (now() AT TIME ZONE 'UTC')::date - 1, 2, 5), ('ZZOLD1', (now() AT TIME ZONE 'UTC')::date - 120, 9, 9)" >/dev/null
check "at 3 searcher-days: shown" "3/7" "$(curl -s -H @$T/N0SCS $B/api/v1/admin/service-codes/searches | jq -r --arg c "$DEM" '.searches[]|select(.code==$c)|"\(.searchers)/\(.searches)"')"
check "older than 90 days: deleted" 0 "$(psql "$DB" -Atc "SELECT count(*) FROM service_code_search WHERE code='ZZOLD1'")"
check "moderator can't see demand" 403 "$(code -H @$T/N0SCM $B/api/v1/admin/service-codes/searches)"
check "admin promotes a searched code nobody lists" public "$(curl -s -H @$T/N0SCS "${J[@]}" -X PATCH $B/api/v1/admin/service-codes/$DEM -d '{"visibility":"public"}' | jq -r .visibility)"
check "promoted code leaves the demand list" 0 "$(curl -s -H @$T/N0SCS $B/api/v1/admin/service-codes/searches | jq --arg c "$DEM" '[.searches[]|select(.code==$c)]|length')"

psql "$DB" -qc "DELETE FROM audit_log WHERE target LIKE 'ZZ%'" >/dev/null
cleanup
finish
