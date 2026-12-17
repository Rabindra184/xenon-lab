#!/usr/bin/env bash
# Builds the Xenon iOS input runner (docs/adr/0007): a WebDriverAgent build with its own bundle id,
# so it runs beside Appium's WebDriverAgent, and whose sessionless /wda/tap, /wda/swipe, ...
# routes synthesize touches directly. Prints the .xctestrun path for XENON_IOS_INPUT_XCTESTRUN.
#
#   XENON_WDA_SOURCE=/path/to/WebDriverAgent-fork native/ios-input-runner/build.sh
#
# Settings (environment):
#   XENON_WDA_SOURCE              WebDriverAgent checkout with the direct-synthesis routes
#                                 (FBGadsCommands.m / XCUIDevice+Gads.m). Required.
#   XENON_INPUT_RUNNER_BUNDLE_ID  default dev.xenon.InputAgent. Must be registrable by your team.
#   XENON_DEVELOPMENT_TEAM        Apple team id; default: whatever the project is set to.
#   XENON_IOS_DEPLOYMENT_TARGET   default 15.0, the lowest Xcode 27.3 builds for (WebDriverAgent's
#                                 project says 13.0, which it refuses).
#   XENON_IOS_DESTINATION         default generic/platform=iOS. Use id=<udid> if signing needs a
#                                 registered device.
#   XENON_BUILD_DIR               where to build, default native/ios-input-runner/build.
#
# Xcode registers the App IDs and profiles on first build (-allowProvisioningUpdates). A personal
# (free) team's profiles expire after 7 days, and a plain rebuild reuses the cached profile:
# native/ios-renew-runner.sh renews it, and the Node can run that by itself (ADR-0022).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source_dir="${XENON_WDA_SOURCE:?set XENON_WDA_SOURCE to a WebDriverAgent checkout with the direct-synthesis routes}"
bundle_id="${XENON_INPUT_RUNNER_BUNDLE_ID:-dev.xenon.InputAgent}"
destination="${XENON_IOS_DESTINATION:-generic/platform=iOS}"
work="${XENON_BUILD_DIR:-$here/build}"

if [ ! -f "$source_dir/WebDriverAgentLib/Commands/FBGadsCommands.m" ]; then
  echo "error: $source_dir lacks the direct-synthesis routes (WebDriverAgentLib/Commands/FBGadsCommands.m)" >&2
  exit 1
fi

# Build from a copy: the checkout is never modified.
rm -rf "$work/src" "$work/derived"
mkdir -p "$work/src"
rsync -a --exclude .git --exclude build --exclude node_modules --exclude DerivedData "$source_dir/" "$work/src/"
project="$work/src/WebDriverAgent.xcodeproj/project.pbxproj"
# Every runner bundle id in the project becomes ours (the .xctrunner suffix follows from it).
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
