#!/bin/sh
# Creates only disposable simulators and keeps results/screenshots beside the native build.
# Name a phone, small or large, to run only that one; CI gives each phone two shards. With no name, both run in turn.
# Optional second argument: a shard spec such as 1/2 to run one duration-balanced slice of SottoUITests.
set -eu
phone=${1:-both}
shard=${2:-}
case "$phone" in
    small | large | both) ;;
    *)
        echo "verify-ui.sh: there is no phone called $phone. Name small or large, or nothing for both." >&2
        exit 2
        ;;
esac
cd "$(dirname "$0")/.."
mkdir -p .build-ui
run_dir=$(mktemp -d .build-ui/run-XXXXXX)

# Resolve the shard filter before creating or booting any simulator so an invalid shard fails fast.
test_args_file="$run_dir/test-args.txt"
if [ -n "$shard" ]; then
    python3 Scripts/ui-shard.py "$shard" --phone "$phone" > "$test_args_file"
else
    python3 Scripts/ui-shard.py --skip-args > "$test_args_file"
fi

# Build incrementally once for this Mac's simulator architecture before running test-without-building on each phone.
# CI's shard jobs pass SOTTO_UI_PREBUILT=1 after unpacking ios-build's products so they skip recompilation cleanly
# without letting a standalone local run silently reuse stale binaries or Duo capture products.
arch=$(uname -m)
find_xctestrun() {
    for candidate in \
        ".build-native/Build/Products"/Sotto_iphonesimulator*-"$arch".xctestrun \
        ".build-native/Build/Products"/Sotto_iphonesimulator*.xctestrun
    do
        if [ -f "$candidate" ]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}
if [ "${SOTTO_UI_PREBUILT:-0}" = "1" ]; then
    xctestrun=$(find_xctestrun || true)
    if [ -z "$xctestrun" ]; then
        echo "verify-ui.sh: SOTTO_UI_PREBUILT=1 was set, but no Sotto_iphonesimulator*.xctestrun was found under .build-native/Build/Products." >&2
        exit 1
    fi
else
    rm -f .build-native/Build/Products/Sotto_iphonesimulator*.xctestrun
    xcodebuild -project Sotto.xcodeproj -scheme Sotto -configuration Debug -sdk iphonesimulator \
        -destination 'generic/platform=iOS Simulator' -derivedDataPath .build-native \
        ARCHS="$arch" ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build-for-testing
    xctestrun=$(find_xctestrun)
fi

xcrun simctl list runtimes --json > .build-ui/runtimes.json
xcrun simctl list devicetypes --json > .build-ui/devicetypes.json
xcrun simctl help ui > "$run_dir/simctl-ui-help.txt" 2>&1
python3 - "$phone" <<'PY' > .build-ui/devices.tsv
import json
import sys
from pathlib import Path
runtimes = json.loads(Path('.build-ui/runtimes.json').read_text())['runtimes']
runtime = max((r for r in runtimes if r.get('isAvailable') and r['identifier'].startswith('com.apple.CoreSimulator.SimRuntime.iOS-')),
              key=lambda r: tuple(map(int, r['version'].split('.'))))
types = json.loads(Path('.build-ui/devicetypes.json').read_text())['devicetypes']
# Both are compatible with the iOS 26 runtime. SE exercises the 375-point width;
# Pro Max exercises a large phone without prescribing a screenshot pixel scale.
for slug, name in [('small', 'iPhone SE (3rd generation)'), ('large', 'iPhone 16 Pro Max')]:
    if sys.argv[1] not in (slug, 'both'):
        continue
    device = next(d for d in types if d['name'] == name)
    print(slug, device['identifier'], runtime['identifier'], sep='\t')
PY
device_id=''
cleanup() {
    if [ -n "$device_id" ]; then
        xcrun simctl shutdown "$device_id" >/dev/null 2>&1 || true
        xcrun simctl delete "$device_id" >/dev/null 2>&1 || true
    fi
}
trap cleanup EXIT HUP INT TERM
while IFS="$(printf '\t')" read -r size device_type runtime; do
    device_id=$(xcrun simctl create "Sotto Focus $size" "$device_type" "$runtime")
    xcrun simctl boot "$device_id"
    xcrun simctl bootstatus "$device_id" -b
    # Large-device screenshots also exercise the operating system's reduced-motion setting.
    expect_reduce_motion=0
    if [ "$size" = large ]; then
        expect_reduce_motion=1
        xcrun simctl spawn "$device_id" defaults write com.apple.Accessibility ReduceMotionEnabled -bool YES </dev/null
        if ! xcrun simctl spawn "$device_id" defaults read com.apple.Accessibility ReduceMotionEnabled </dev/null > "$run_dir/large-reduce-motion.txt" \
            || ! grep -Eq '^[[:space:]]*1[[:space:]]*$' "$run_dir/large-reduce-motion.txt"
        then
            echo "verify-ui.sh: Reduce Motion did not stick on the large simulator." >&2
            exit 1
        fi
        # Restart only SpringBoard so it reloads the accessibility preference without a second full simulator boot;
        # fall back to rebooting the simulator if kickstart fails.
        if xcrun simctl spawn "$device_id" launchctl kickstart -k system/com.apple.SpringBoard </dev/null; then
            # Wait for the old SpringBoard to exit and the restarted SpringBoard UI service to answer before setting
            # content_size or status_bar overrides.
            sleep 2
            sb_wait=0
            while [ "$sb_wait" -lt 15 ]; do
                if xcrun simctl ui "$device_id" appearance </dev/null >/dev/null 2>&1; then
                    break
                fi
                sleep 1
                sb_wait=$((sb_wait + 1))
            done
            xcrun simctl bootstatus "$device_id" -b </dev/null
        else
            echo "verify-ui.sh: could not restart SpringBoard directly; falling back to rebooting the large simulator." >&2
            xcrun simctl shutdown "$device_id" </dev/null
            xcrun simctl boot "$device_id" </dev/null
            xcrun simctl bootstatus "$device_id" -b </dev/null
        fi
        xcrun simctl ui "$device_id" content_size accessibility-large </dev/null
        xcrun simctl ui "$device_id" content_size </dev/null > "$run_dir/large-content-size.txt"
        grep -qi 'accessibility-large' "$run_dir/large-content-size.txt"
    fi
    xcrun simctl status_bar "$device_id" override --time '9:41' --dataNetwork wifi --wifiMode active --wifiBars 3 --batteryState charged --batteryLevel 100
    # Warm the freshly booted simulator: its first launch of the app can outlast XCTest's launch deadline and fail
    # whichever journey runs first. Install and launch the app verify.sh built once, with the fixture, then quit it.
    app=.build-native/Build/Products/Debug-iphonesimulator/Sotto.app
    if [ -d "$app" ]; then
        xcrun simctl install "$device_id" "$app" || echo "Warm-up: installing the app on the $size simulator failed; the journeys install it again."
        xcrun simctl launch "$device_id" com.millzach.sotto.ios --ui-fixture >/dev/null || echo "Warm-up: launching the app on the $size simulator failed."
        # The first launch's own work; the journeys' launches wait for the app on their own.
        sleep 8
        xcrun simctl terminate "$device_id" com.millzach.sotto.ios >/dev/null 2>&1 || true
    fi
    result="$run_dir/$size.xcresult"
    status=0
    set --
    while IFS= read -r arg; do
        if [ -n "$arg" ]; then
            set -- "$@" "$arg"
        fi
    done < "$test_args_file"
    TEST_RUNNER_SOTTO_EXPECT_REDUCE_MOTION="$expect_reduce_motion" \
        xcodebuild test-without-building -xctestrun "$xctestrun" \
        -destination "platform=iOS Simulator,id=$device_id" \
        -resultBundlePath "$result" -parallel-testing-enabled NO "$@" </dev/null || status=$?
    if [ -d "$result" ]; then
        xcrun xcresulttool export attachments --path "$result" --output-path "$run_dir/$size-attachments"
        xcrun xcresulttool get test-results summary --path "$result" > "$run_dir/$size-summary.json"
        # Each journey's time, readable without a Mac. A journey's result never rests on this report.
        xcrun xcresulttool get test-results tests --path "$result" > "$run_dir/$size-tests.json" || echo "Could not write the $size phone's journey times."
    fi
    cleanup
    device_id=''
    [ "$status" -eq 0 ] || exit "$status"
done < .build-ui/devices.tsv
