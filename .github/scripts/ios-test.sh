#!/usr/bin/env bash
# Run from the Tauri example or its staged preview. Both use the same bundle ID.
set -euo pipefail

sdk=$(xcrun --sdk iphonesimulator --show-sdk-version)
template=$(xcrun simctl list devices available -j | python3 -c '
import json, sys
devices = json.load(sys.stdin)["devices"]
preferred = "iOS-" + sys.argv[1].replace(".", "-")
for runtime in sorted(devices, key=lambda r: (r.endswith(preferred), r), reverse=True):
    if ".iOS-" in runtime:
        for device in devices[runtime]:
            if device["name"].startswith("iPhone"):
                print(runtime, device["name"], file=sys.stderr)
                print(device["udid"])
                sys.exit()
sys.exit("No iPhone simulator installed")' "$sdk")

# Keep app data and the temporary WebView entry point local to each run.
original=$(mktemp)
cp index.html "$original"
udid=$(xcrun simctl clone "$template" "NookDB-$$")
cleanup() {
  local status=$?
  cp "$original" index.html
  if (( status != 0 )); then
    xcrun simctl spawn "$udid" log show --last 3m --style compact \
      --predicate 'process CONTAINS[c] "nookdb"' | tail -80 || true
    ls -l ~/Library/Logs/DiagnosticReports | tail -15 || true
  fi
  xcrun simctl shutdown "$udid" || true
  xcrun simctl delete "$udid"
  exit "$status"
}
trap cleanup EXIT
xcrun simctl boot "$udid"

install_app() {
  local app=(src-tauri/gen/apple/build/*.xcarchive/Products/Applications/*.app)
  xcrun simctl install "$udid" "${app[0]}"
}

echo "::group::Build and launch the React app"
npm run tauri -- ios init --ci
npm run tauri -- ios build --debug --target aarch64-sim --no-sign --archive-only --ci
xcrun simctl bootstatus "$udid"
install_app
bundle=dev.nookdb.example.todo
xcrun simctl launch "$udid" "$bundle"
data=$(xcrun simctl get_app_container "$udid" "$bundle" data)
for i in {1..60}; do
  if find "$data" -name todos.db -size +0c | grep -q .; then
    echo "React app opened todos.db"
    break
  fi
  if (( i == 60 )); then
    echo "React app failed to open todos.db" >&2
    exit 1
  fi
  sleep 1
done
xcrun simctl terminate "$udid" "$bundle"
echo "::endgroup::"

echo "::group::Verify WebView persistence and interrupted transactions"
sed -i '' 's|/src/main.tsx|/src/ios-test.ts|' index.html
npm run tauri -- ios build --debug --target aarch64-sim --no-sign --archive-only --features simulator-test --ci
install_app
python3 ios-test.py "$udid"
echo "::endgroup::"

echo "::group::Build the unsigned device archive"
cp "$original" index.html
npm run tauri -- ios build --debug --target aarch64 --no-sign --archive-only --ci
app=(src-tauri/gen/apple/build/*.xcarchive/Products/Applications/*.app)
test "$(plutil -extract DTPlatformName raw "${app[0]}/Info.plist")" = iphoneos
echo "Unsigned iPhoneOS archive verified"
echo "::endgroup::"
