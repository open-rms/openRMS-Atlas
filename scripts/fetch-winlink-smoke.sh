#!/usr/bin/env bash
# Offline check for fetch-winlink-via-pat.sh: a stub `pat` stands in for the real one, so nothing
# reaches Winlink or Pat. A fresh snapshot is reused only when it was fetched with the same codes.
set -euo pipefail
cd "$(dirname "$0")/.."
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
mkdir "$T/bin"
cat > "$T/bin/pat" <<'STUB'
#!/usr/bin/env bash
code=$(node -e 'console.log(require(process.argv[1]).service_codes[0])' "$XDG_CONFIG_HOME/pat/config.json")
echo "$code" >> "$PAT_STUB_LOG"
printf '{"Gateways":[{"Callsign":"N0GW-%s","GatewayChannels":[{"Frequency":1,"SupportedModes":"VARA","ServiceCode":"%s"}]}]}' "$code" "$code" \
  > "$XDG_DATA_HOME/pat/rmslist-$code.json"
STUB
chmod +x "$T/bin/pat"
export PATH="$T/bin:$PATH" PAT_STUB_LOG="$T/log"
OUT="$T/snap.json"; fail=0
run() { : > "$T/log"; WINLINK_SERVICE_CODES=$1 scripts/fetch-winlink-via-pat.sh "$OUT" >/dev/null; }
check() { if [ "$(paste -sd, "$T/log")" = "$2" ]; then echo "ok   $1"; else echo "FAIL $1: got '$(paste -sd, "$T/log")', want '$2'"; fail=1; fi; }
run PUBLIC,MERCURY;        check "first run downloads"            PUBLIC,MERCURY
run PUBLIC,MERCURY;        check "same codes, fresh: no download" ""
run PUBLIC,MERCURY,AETHER; check "new code list downloads again"  PUBLIC,MERCURY,AETHER
grep -q N0GW-AETHER "$OUT" && echo "ok   snapshot has the new code" || { echo "FAIL snapshot lacks AETHER"; fail=1; }
run PUBLIC,MERCURY,AETHER; check "unchanged again: no download"   ""
exit $fail
