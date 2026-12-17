#!/usr/bin/env bash
# Builds the WebDriverAgent that iOS WebDriver sessions use (ADR-0008, XEN-051): the WDA bundled
# with the installed Appium XCUITest driver, under its own bundle id so it runs beside the Xenon
# input runner (dev.xenon.InputAgent, ADR-0007). Prints the .xctestrun path for
# XENON_IOS_WDA_XCTESTRUN. The Node starts it per session with `xcodebuild test-without-building`;
# Appium only connects to it.
#
#   native/ios-wda/build.sh
#
# Settings (environment):
#   XENON_WDA_SOURCE        WebDriverAgent checkout. Default: the one inside the installed
#                           appium-xcuitest-driver, which matches what that driver expects.
#   XENON_WDA_BUNDLE_ID     default com.xenon.WebDriverAgentRunner. Must be registrable by your
#                           team and differ from the input runner's.
#   XENON_DEVELOPMENT_TEAM  Apple team id; default: whatever the project is set to.
#   XENON_IOS_DEPLOYMENT_TARGET default 15.0, the lowest Xcode 27.3 builds for (WebDriverAgent's
#                           project says 13.0, which it refuses); older phones need an older Xcode.
#   XENON_IOS_DESTINATION   default generic/platform=iOS. Use id=<udid> if signing needs a
#                           registered device.
#   XENON_BUILD_DIR         where to build, default native/ios-wda/build.
#
# A personal (free) team's profiles expire after 7 days, and a plain rebuild reuses the cached
# profile: native/ios-renew-runner.sh renews it, and the Node can run that by itself (ADR-0022).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
default_source="${APPIUM_HOME:-$HOME/.appium}/node_modules/appium-xcuitest-driver/node_modules/appium-webdriveragent"
source_dir="${XENON_WDA_SOURCE:-$default_source}"
bundle_id="${XENON_WDA_BUNDLE_ID:-com.xenon.WebDriverAgentRunner}"
destination="${XENON_IOS_DESTINATION:-generic/platform=iOS}"
work="${XENON_BUILD_DIR:-$here/build}"

if [ ! -d "$source_dir/WebDriverAgent.xcodeproj" ]; then
  echo "error: no WebDriverAgent.xcodeproj in $source_dir (install the xcuitest driver or set XENON_WDA_SOURCE)" >&2
  exit 1
fi
if [ "$bundle_id" = "dev.xenon.InputAgent" ]; then
  echo "error: the input runner already uses $bundle_id; WebDriver sessions need a bundle id of their own" >&2
  exit 1
fi

# Build from a copy: the checkout (and Appium's install) is never modified.
rm -rf "$work/src" "$work/derived"
mkdir -p "$work/src"
rsync -a --exclude .git --exclude build --exclude node_modules --exclude DerivedData "$source_dir/" "$work/src/"
project="$work/src/WebDriverAgent.xcodeproj/project.pbxproj"
sed -E -i '' "s/PRODUCT_BUNDLE_IDENTIFIER = [A-Za-z0-9.-]*WebDriverAgentRunner;/PRODUCT_BUNDLE_IDENTIFIER = ${bundle_id};/" "$project"
grep -q "PRODUCT_BUNDLE_IDENTIFIER = ${bundle_id};" "$project" || { echo "error: could not set the bundle id" >&2; exit 1; }

team_args=()
if [ -n "${XENON_DEVELOPMENT_TEAM:-}" ]; then
  team_args=(DEVELOPMENT_TEAM="$XENON_DEVELOPMENT_TEAM" CODE_SIGN_STYLE=Automatic)
fi

xcodebuild build-for-testing \
  -project "$work/src/WebDriverAgent.xcodeproj" \
  -scheme WebDriverAgentRunner \
  -destination "$destination" \
  -derivedDataPath "$work/derived" \
  -allowProvisioningUpdates \
  IPHONEOS_DEPLOYMENT_TARGET="${XENON_IOS_DEPLOYMENT_TARGET:-15.0}" \
  ${team_args[@]+"${team_args[@]}"} \
  > "$work/build.log" 2>&1 || { tail -30 "$work/build.log" >&2; echo "error: build failed, see $work/build.log" >&2; exit 1; }

xctestrun="$(ls -t "$work"/derived/Build/Products/*.xctestrun | head -1)"
echo "$xctestrun"
