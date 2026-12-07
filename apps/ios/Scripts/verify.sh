#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
# The String Catalogs hold every key the code localizes, in every language (ADR-0123). The unit suite runs the same
# check on every pull request; here it saves a Mac build when a key is missing.
if command -v node >/dev/null 2>&1; then node Scripts/check-strings.mjs; fi
python3 Scripts/ui-shard.py --verify "${IOS_UI_SHARDS:-2}"
swift test
# Build the app, share extension and UI test bundle once for this Mac's simulator architecture so verify-ui.sh can run
# test-without-building instead of compiling twice or building both arm64 and x86_64.
arch=$(uname -m)
rm -f .build-native/Build/Products/Sotto_iphonesimulator*.xctestrun
xcodebuild -project Sotto.xcodeproj -scheme Sotto -configuration Debug -sdk iphonesimulator \
    -destination 'generic/platform=iOS Simulator' -derivedDataPath .build-native \
    ARCHS="$arch" ONLY_ACTIVE_ARCH=YES CODE_SIGNING_ALLOWED=NO build-for-testing
