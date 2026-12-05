#!/bin/sh
# The iPhone typing benchmark (docs/perf/2026-10-31-iphone-benchmarks.md). Usage, on a Mac with Xcode:
#   sh apps/ios/Scripts/bench-typing.sh <report folder>
# Builds the app optimized as bench.sh does and runs the typing journey (`--bench-journey typing`, Sotto/Bench.swift)
# three times, keys typed into a thread's reply box and Watcher's box with nothing arriving, with other threads' list
# pushes and while the conversation streams, then once more sampled with BENCH_TRACE=1. Writes each run's report as app/typing-<n>.json and their medians as typing.md.
set -eu
cd "$(dirname "$0")/.."
mkdir -p "$1"
out=$(cd "$1" && pwd)
rm -rf "$out/app" && mkdir -p "$out/app"

xcrun simctl list runtimes --json > "$out/runtimes.json"
xcrun simctl list devicetypes --json > "$out/devicetypes.json"
device=$(python3 - "$out" <<'PY'
import json, sys
from pathlib import Path
out = Path(sys.argv[1])
runtimes = json.loads((out / 'runtimes.json').read_text())['runtimes']
runtime = max((r for r in runtimes if r.get('isAvailable') and r['identifier'].startswith('com.apple.CoreSimulator.SimRuntime.iOS-')),
              key=lambda r: tuple(map(int, r['version'].split('.'))))
types = json.loads((out / 'devicetypes.json').read_text())['devicetypes']
device = next(d for d in types if d['name'] == 'iPhone 16 Pro Max')
print(device['identifier'], runtime['identifier'], runtime['version'])
PY
)
set -- $device
device_id=$(xcrun simctl create "Sotto Typing Bench" "$1" "$2")
echo "Simulator: iPhone 16 Pro Max, iOS $3 ($device_id)"
cleanup() {
    xcrun simctl shutdown "$device_id" >/dev/null 2>&1 || true
    xcrun simctl delete "$device_id" >/dev/null 2>&1 || true
    case "${keyboard:-}" in
        "") ;;
        unset) defaults delete com.apple.iphonesimulator ConnectHardwareKeyboard >/dev/null 2>&1 || true ;;
        *) defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool "$keyboard" || true ;;
    esac
}
trap cleanup EXIT HUP INT TERM
xcrun simctl boot "$device_id"
xcrun simctl bootstatus "$device_id" -b
# Keys come from the app itself; the software keyboard rises as it does for a finger.
# The Simulator's own setting, put back as it was when the run ends.
keyboard=$(defaults read com.apple.iphonesimulator ConnectHardwareKeyboard 2>/dev/null || echo unset)
defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false || true

optimized="SWIFT_OPTIMIZATION_LEVEL=-O SWIFT_COMPILATION_MODE=wholemodule GCC_OPTIMIZATION_LEVEL=s ENABLE_PREVIEWS=NO ENABLE_DEBUG_DYLIB=NO ENABLE_TESTABILITY=NO"
# shellcheck disable=SC2086
xcodebuild -project Sotto.xcodeproj -scheme Sotto -configuration Debug -sdk iphonesimulator \
    -destination "platform=iOS Simulator,id=$device_id" -derivedDataPath .build-bench \
    $optimized ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build > "$out/build.log" 2>&1 || { tail -60 "$out/build.log"; exit 1; }
app=.build-bench/Build/Products/Debug-iphonesimulator/Sotto.app
xcrun simctl install "$device_id" "$app"
xcrun simctl launch "$device_id" com.millzach.sotto.ios --ui-fixture >/dev/null || true
sleep 8
xcrun simctl terminate "$device_id" com.millzach.sotto.ios >/dev/null 2>&1 || true

status=0
journey() {
    report="$1"; limit="$2"; shift 2
    rm -f "$report"
    xcrun simctl terminate "$device_id" com.millzach.sotto.ios >/dev/null 2>&1 || true
    sleep 2
    SIMCTL_CHILD_SOTTO_BENCH_FILE="$report" xcrun simctl launch "$device_id" com.millzach.sotto.ios \
        --ui-fixture --ui-watcher --reset-ui-preferences --bench-threads 300 --bench-turns 200 --bench-chunks 200 \
        --bench-watcher-turns 60 --bench-journey typing "$@" -AppleLanguages '(en)' -AppleLocale en_US >/dev/null
    outcome=timed-out
    for _ in $(seq 1 "$limit"); do
        if [ -f "$report" ]; then
            if grep -q '"phase":"finished"' "$report"; then outcome=finished; break; fi
            if grep -q '"phase":"failed-' "$report"; then outcome=failed; break; fi
        fi
        sleep 1
    done
}
for run in 1 2 3; do
    journey "$out/app/typing-$run.json" 600
    echo "Typing $run: $outcome"
    [ "$outcome" = finished ] || { status=1; grep -o '"phase":"[^"]*"' "$out/app/typing-$run.json" 2>/dev/null | tail -1 || true; }
done
if [ "${BENCH_TRACE:-}" = 1 ]; then
    samples="$out/trace-samples.json"
    rm -f "$samples"
    journey "$out/app/trace-typing.json" 900 --bench-sample "$samples"
    echo "Sampled typing journey: $outcome"
    [ "$outcome" = finished ] || status=1
    if [ -f "$samples" ]; then
        python3 Scripts/bench-sample.py "$samples" > "$out/trace.md" 2> "$out/trace.log" || echo "The samples were not read (see trace.log)"
    fi
fi
xcrun simctl terminate "$device_id" com.millzach.sotto.ios >/dev/null 2>&1 || true
{ xcodebuild -version; git log -1 --format='%H %s'; } > "$out/source.txt" 2>&1 || true
python3 Scripts/bench-typing-summary.py "$out" > "$out/typing.md" || status=1
cat "$out/typing.md"
exit "$status"
