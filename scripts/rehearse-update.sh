#!/bin/bash
# Runs the packaged app's own update helper on a build machine: once with a good
# new version and once with one that will not start. The sign-in is a made-up value.
set -euo pipefail
zip=$(cd "$(dirname "$1")" && pwd)/$(basename "$1")
root=$(mktemp -d)
bundle="$root/NOSHTOCK.app"
work="$HOME/Library/Application Support/app.noshtock.desk/update"
sign_in='{"kalshi.key_id":"rehearsal-only"}'
mkdir -p "$work"
ditto -x -k "$zip" "$root"
exe=$(ls "$bundle/Contents/MacOS/"*)
version=$("$exe" --app-version)
plan() { echo "{\"from\":\"0.1.0\",\"to\":\"$version\",\"ok\":true,\"why\":\"\"}" > "$work/pending.json"; }
quit_app() { pkill -f "$root" || true; sleep 3; }
finish() { printf '%s' "$sign_in" | "$exe" --finish-update 999999 "$bundle" "$work"; }

echo "The old version saves a sign-in"
printf '%s' "$sign_in" | "$exe" --adopt-sign-ins

echo "A good update, with different code so macOS treats it as another program"
rm -rf "$work/staged"; mkdir -p "$work/staged"
ditto "$bundle" "$work/staged/NOSHTOCK.app"
codesign --force --deep --sign - "$work/staged/NOSHTOCK.app"
old_hash=$(shasum -a 256 "$exe" | cut -d' ' -f1)
plan
finish || { cat "$work/failed.json"; exit 1; }
[[ $(shasum -a 256 "$exe" | cut -d' ' -f1) != "$old_hash" ]]
[[ $(cat "$work/loaded.json") == "\"$version\"" ]]
[[ -d "$work/previous.app" && ! -e "$work/failed.json" ]]
echo "The new version opened and read the sign-in without asking"

echo "A Claude chat asks the open app what it is doing"
server=dist-connect/stage/server.cjs
link="$HOME/Library/Application Support/app.noshtock.desk/chat-link.json"
for _ in $(seq 30); do [[ -e "$link" ]] && break; sleep 1; done
[[ $(stat -f %Lp "$link") == 600 ]]
chat() { (printf '%s\n' "$1"; sleep 25) | node "$server" | head -1; }
status=$(chat '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"noshtock_status","arguments":{}}}')
echo "$status"
grep -q 'autopilotOn' <<< "$status"
paused=$(chat '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"noshtock_pause_buying","arguments":{"hours":1}}}')
echo "$paused"
grep -q 'buyingPausedUntil' <<< "$paused"
quit_app

echo "A version that will not start"
good_hash=$(shasum -a 256 "$exe" | cut -d' ' -f1)
rm -rf "$work/staged"; mkdir -p "$work/staged"
ditto "$bundle" "$work/staged/NOSHTOCK.app"
printf '#!/bin/sh\nexit 1\n' > "$work/staged/NOSHTOCK.app/Contents/MacOS/$(basename "$exe")"
plan
if finish; then echo "a broken version was accepted"; exit 1; fi
[[ $(shasum -a 256 "$exe" | cut -d' ' -f1) == "$good_hash" ]]
grep -q "$version" "$work/failed-versions.json"
for _ in $(seq 60); do pgrep -f "$bundle" >/dev/null && break; sleep 1; done
pgrep -f "$bundle" >/dev/null
echo "The old version came back and opened"
quit_app

echo "A frozen window: the app ends itself and opens again"
rm -f "$link"
NOSHTOCK_REHEARSE_FREEZE=1 "$exe" >/dev/null 2>&1 &
first=$!
for _ in $(seq 30); do [[ -e "$link" ]] && break; sleep 1; done
chat '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"noshtock_status","arguments":{}}}' | grep -q autopilotOn
pkill -STOP -f WebKit.WebContent
echo "The window is frozen"
for _ in $(seq 150); do kill -0 "$first" 2>/dev/null || break; sleep 1; done
if kill -0 "$first" 2>/dev/null; then echo "the frozen app never ended"; exit 1; fi
for _ in $(seq 40); do pgrep -f "$bundle/Contents/MacOS" >/dev/null && break; sleep 1; done
pgrep -f "$bundle/Contents/MacOS"
sleep 15
chat '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"noshtock_status","arguments":{}}}' | grep -q autopilotOn
echo "It came back and answers"
quit_app
pkill -KILL -f WebKit.WebContent || true

echo "A locked keychain: the check fails in time instead of waiting for a person"
"$exe" --try-sign-ins
keychain="$root/rehearsal.keychain"
before=$(security default-keychain | tr -d ' "')
security create-keychain -p rehearsal "$keychain"
security default-keychain -s "$keychain"
security lock-keychain "$keychain"
if perl -e 'alarm 20; exec @ARGV' "$exe" --try-sign-ins; then locked=missed; else locked=noticed; fi
security default-keychain -s "$before"
security delete-keychain "$keychain"
[[ $locked == noticed ]]
echo "Noticed"
