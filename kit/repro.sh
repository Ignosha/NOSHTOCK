#!/bin/bash
# Installs a released version on a build machine and watches it update itself.
set -uo pipefail
mode=$1; from=$2
root=$HOME/Applications; mkdir -p "$root"
curl -fsSL -o /tmp/a.zip "https://github.com/Ignosha/NOSHTOCK/releases/download/v$from/NOSHTOCK-update.zip"
ditto -x -k /tmp/a.zip "$root"; bundle="$root/NOSHTOCK.app"; exe=$(ls "$bundle/Contents/MacOS/"*)
sw_vers -productVersion; "$exe" --app-version
security create-keychain -p pw t.keychain; security unlock-keychain -p pw t.keychain; security set-keychain-settings t.keychain
security list-keychains -s t.keychain; security default-keychain -s t.keychain
printf '%s' '{"kalshi.key_id":"rehearsal-only","robinhood.mcp.tokens":"{}"}' | "$exe" --adopt-sign-ins; echo "saved: $?"
D="$HOME/Library/Application Support/app.noshtock.desk"
ask() { (printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"noshtock_status","arguments":{}}}'; sleep 62) | node server.cjs | head -1 | cut -c1-220; }
[ "$mode" = locked ] && security lock-keychain t.keychain
open -n "$bundle"; sleep 25
echo "at start: $(ask)"
[ "$mode" = lock-later ] && security lock-keychain t.keychain && echo "keychain locked now"
for i in $(seq 9); do
  sleep 20; echo "$(date +%T) running: $(pgrep -fl 'NOSHTOCK.app/Contents/MacOS' | tr '\n' ';') installed $("$exe" --app-version) files: $(ls "$D/update" | tr '\n' ' ')"
  echo "   $(ask)"
done
pid=$(pgrep -f 'NOSHTOCK.app/Contents/MacOS' | head -1); [ -n "$pid" ] && sample "$pid" 2 -file /tmp/s.txt >/dev/null 2>&1 && sed -n '/Thread_.*main/,/Thread_/p' /tmp/s.txt | head -45
pgrep -fl "SecurityAgent|coreautha" ; tail -5 "$D/ledger.jsonl" | cut -c1-300
