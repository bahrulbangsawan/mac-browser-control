#!/bin/bash
# Smoke test for mac-browser-control. Run after Safari/macOS updates (guide F5).
# Opens its own window on example.com, exercises the main commands, closes the window.
set -u
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/safari"
OUT="$(mktemp -d)"; pass=0; fail=0
t() { local name="$1"; shift; if out="$("$@" 2>&1)"; then echo "ok   $name"; pass=$((pass+1)); else echo "FAIL $name: $(echo "$out" | head -c 300)"; fail=$((fail+1)); fi; }
t setup "$S" setup --compact
W=$("$S" open https://example.com --new-window --size 1280x800 --compact | sed -E 's/.*"windowId":([0-9]+).*/\1/')
[[ "$W" =~ ^[0-9]+$ ]] || { echo "FAIL open: could not open a window"; exit 1; }
t open-own-window test -n "$W"
t expect-host "$S" extract --window "$W" --expect-host example.com --compact
t js-async "$S" js --window "$W" --code 'await new Promise(r=>setTimeout(r,200)); return args.x*2' --args '{"x":21}' --compact
t extract-links "$S" extract --window "$W" --mode links,headings --compact
t endpoints "$S" endpoints --window "$W" --compact
t net-hook "$S" net-hook --window "$W" --compact
t fetch-get "$S" fetch https://example.com/ --window "$W" --max-chars 200 --compact
t refuse-post bash -c "! '$S' fetch https://example.com/ --method POST --window $W --compact >/dev/null"
t shot-viewport "$S" screenshot --window "$W" --out "$OUT/v.png" --compact
t shot-fullpage "$S" screenshot --window "$W" --mode fullpage --out "$OUT/f.png" --compact
t close-own "$S" close --window "$W" --compact
echo "passed $pass, failed $fail  (images in $OUT)"
[[ $fail -eq 0 ]]
