#!/usr/bin/env bash
# Builds dist/shipmap-demo-<version>-<arch>.zip, a zipped "Shipmap Demo.app",
# for the Mac it runs on. Needs Rust and Apple's command line tools.
#
#   SHIPMAP_ENDPOINT=https://updates.example.com SHIPMAP_APP_ID=<id> \
#   SHIPMAP_PUBLIC_KEY=<key> bash package/macos.sh 0.2.0
#
# SHIPMAP_FRESHNESS_KEY, for signed channel heads (ADR 0021), is optional.
set -euo pipefail

version=${1:?usage: macos.sh <version>}
: "${SHIPMAP_ENDPOINT:?}" "${SHIPMAP_APP_ID:?}" "${SHIPMAP_PUBLIC_KEY:?}"
identifier=dev.shipmap.demo
root=$(cd "$(dirname "$0")/.." && pwd)
arch=$(uname -m | sed 's/^arm64$/aarch64/')
app="$root/target/macos/Shipmap Demo.app"
zip="$root/dist/shipmap-demo-$version-$arch.zip"

export DEMO_VERSION=$version
cargo build --release --locked --manifest-path "$root/Cargo.toml" --target-dir "$root/target"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$root/dist"
cp "$root/target/release/shipmap-demo" "$app/Contents/MacOS/shipmap-demo"
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>shipmap-demo</string>
  <key>CFBundleIdentifier</key><string>$identifier</string>
  <key>CFBundleName</key><string>Shipmap Demo</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$version</string>
  <key>CFBundleVersion</key><string>$version</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# The updater accepts a new bundle only if it satisfies the installed one's
# designated requirement (ADR 0013). An ad-hoc signature's own requirement is
# the hash of that one build, which no update could satisfy, so the bundle
# names its identifier instead. That proves nothing about who built it: fine
# for this demo, never for a real app. Those are signed with a Developer ID
# (CODESIGN_IDENTITY).
sign=(--force --identifier "$identifier")
if [ -n "${CODESIGN_IDENTITY:-}" ]; then
  codesign "${sign[@]}" --sign "$CODESIGN_IDENTITY" --options runtime --timestamp "$app"
else
  codesign "${sign[@]}" --sign - --requirements "=designated => identifier \"$identifier\"" "$app"
fi
codesign --verify --deep --strict "$app"

rm -f "$zip"
ditto -c -k --keepParent "$app" "$zip"
echo "$zip"
