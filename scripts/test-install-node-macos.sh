#!/usr/bin/env bash
# Exercises scripts/install-node.sh on macOS without registering anything with launchd and
# without touching the real home directory: install -> files and modes -> the wrapper loads the
# config -> second run is a no-op -> upgrade -> uninstall -> purge.
#
#   scripts/test-install-node-macos.sh
#
# Safe on a developer's Mac: HOME is a temporary directory, the launchd label is unique to this
# run, and --no-start / --no-deps keep launchctl bootstrap and Homebrew out of it. What it cannot
# check is launchd itself starting the agent at login (docs/node-install.md, "Testing").
set -euo pipefail
[ "$(uname -s)" = Darwin ] || {
  echo "macOS only; on Linux use scripts/test-install-node.sh" >&2
  exit 2
}
root="$(cd "$(dirname "$0")/.." && pwd)"
installer="$root/scripts/install-node.sh"
work="$(mktemp -d "${TMPDIR:-/tmp}/xenon-install-macos.XXXXXX")"
work="$(cd "$work" && pwd -P)"
trap 'rm -rf "$work"' EXIT
home="$work/home"
label="dev.xenon.node.test-$$"
mkdir -p "$home"

pass() { printf 'ok   %s\n' "$*"; }
fail() {
  printf 'FAIL %s\n' "$*" >&2
  exit 1
}
mode() { stat -f %Lp "$1"; }
run() { HOME="$home" bash "$installer" --label "$label" --no-deps --no-start "$@" 2>&1 </dev/null; }

# A stand-in Node that prints which settings it was started with, never their values.
mkdir -p "$work/build/XenonCapture.app/Contents/MacOS"
cat >"$work/build/xenon-node" <<'NODE'
#!/bin/sh
echo "fake xenon-node started"
env | sed -n 's/^\(XENON_[A-Z_]*\)=.*/\1/p' | sort
# Not secrets: Appium needs these, so the values are checked.
env | grep -E '^(ANDROID_HOME|ANDROID_SDK_ROOT|JAVA_HOME)=' | sort
NODE
chmod 755 "$work/build/xenon-node"
# Stand-in agent APKs in Gradle's output layout (the installer only copies them).
mkdir -p "$work/build/apk/debug" "$work/build/apk/androidTest/debug"
echo app >"$work/build/apk/debug/agent-debug.apk"
echo test >"$work/build/apk/androidTest/debug/agent-debug-androidTest.apk"
token="xtok-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')-leakcheck"
(umask 077 && printf '%s\n' "$token" >"$work/token")
# An existing credential, as a Node that already enrolled would have.
mkdir -p "$home/.xenon"
echo '{"credential":"pre-seeded"}' >"$home/.xenon/node-lab-01.json"
echo cert >"$home/.xenon/node-lab-01.cert.pem"
echo key >"$home/.xenon/node-lab-01.key.pem"
# A Node that ran also keeps other JSON under its name; they are not credentials of other Nodes.
echo '{}' >"$home/.xenon/node-lab-01.cleanup.json"
echo '{}' >"$home/.xenon/node-lab-01.cleanup.settings.json"
state_sum="$(shasum -a 256 "$home/.xenon/node-lab-01.json")"

x="$home/.xenon"
plist="$home/Library/LaunchAgents/$label.plist"
config="$x/node.env"

# The installer's shell has the SDK and JDK; --env gives ANDROID_SDK_ROOT and overrides JAVA_HOME.
unset ANDROID_HOME ANDROID_SDK_ROOT JAVA_HOME # CI runners export their own
export ANDROID_HOME="$work/sdk dir" JAVA_HOME="$work/jdk-shell"

out="$(run --binary "$work/build/xenon-node" --capture-app "$work/build/XenonCapture.app" \
  --android-agent "$work/build/apk" \
  --hub-url http://127.0.0.1:9 --enrollment-token-file "$work/token" --env RUST_LOG=info \
  --env ANDROID_SDK_ROOT="$work/sdk-root" --env JAVA_HOME="$work/jdk-env")" ||
  {
    printf '%s\n' "$out"
    fail "install"
  }
printf '%s\n' "$out" | sed 's/^/     | /'
case "$out" in *"$token"*) fail "token printed by the installer" ;; esac
pass "install"

for f in "$x/bin/xenon-node" "$x/bin/xenon-node-service" "$config" "$plist" "$x/XenonCapture.app"; do
  [ -e "$f" ] || fail "missing $f"
done
[ "$(mode "$config")" = 600 ] || fail "config is $(mode "$config"), not 600"
[ "$(mode "$x")" = 700 ] || fail "$x is $(mode "$x"), not 700"
[ "$(mode "$x/bin/xenon-node-service")" = 700 ] || fail "wrapper not 700"
[ "$(mode "$x/bin/xenon-node")" = 755 ] || fail "binary not 755"
[ "$(mode "$plist")" = 644 ] || fail "plist not 644"
for apk in agent-debug.apk agent-debug-androidTest.apk; do
  [ "$(mode "$x/android-agent/$apk")" = 644 ] || fail "$apk missing or not 644"
done
pass "files in place: config 0600, ~/.xenon 0700, wrapper 0700, agent APKs 0644"

plutil -lint "$plist" >/dev/null || fail "plutil rejects the plist"
[ "$(plutil -extract Label raw "$plist")" = "$label" ] || fail "plist label"
[ "$(plutil -extract KeepAlive.SuccessfulExit raw "$plist")" = false ] || fail "plist does not restart on failure"
[ "$(plutil -extract RunAtLoad raw "$plist")" = true ] || fail "plist does not run at load"
[ "$(plutil -extract ProgramArguments.0 raw "$plist")" = "$x/bin/xenon-node-service" ] || fail "plist does not start the wrapper"
pass "plist valid, starts the wrapper, restarts on failure"

grep -qF "XENON_ENROLLMENT_TOKEN='$token'" "$config" || fail "token not in config"
grep -qx "XENON_NODE_NAME='lab-01'" "$config" || fail "existing credential's name not adopted"
grep -qx "XENON_IOS_CAPTURE_APP='$x/XenonCapture.app'" "$config" || fail "capture app not configured"
grep -qx "XENON_ANDROID_AGENT='$x/android-agent'" "$config" || fail "android agent not configured"
if grep -rlF "$token" "$plist" "$x/bin" "$x/XenonCapture.app" >/dev/null; then fail "token outside the config"; fi
[ "$(shasum -a 256 "$home/.xenon/node-lab-01.json")" = "$state_sum" ] || fail "install changed the credential"
pass "token only in the config, existing identity adopted, credential untouched"

# What launchd would run: the wrapper loads the config, exports it, and logs to a file.
HOME="$home" "$x/bin/xenon-node-service" || fail "wrapper failed"
log="$x/logs/node.log"
grep -q "fake xenon-node started" "$log" || fail "wrapper did not start the Node"
for key in XENON_HUB_URL XENON_NODE_NAME XENON_NODE_STATE XENON_ENROLLMENT_TOKEN XENON_IOS_CAPTURE_APP XENON_ANDROID_AGENT; do
  grep -qx "$key" "$log" || fail "Node started without $key"
done
if grep -qF "$token" "$log"; then fail "token in the log"; fi
grep -qx "ANDROID_HOME=$work/sdk dir" "$log" || fail "ANDROID_HOME from the installer's shell not exported to the Node"
grep -qx "ANDROID_SDK_ROOT=$work/sdk-root" "$log" || fail "--env ANDROID_SDK_ROOT not exported to the Node"
grep -qx "JAVA_HOME=$work/jdk-env" "$log" || fail "--env JAVA_HOME does not win over the shell's"
pass "wrapper starts the Node with the config exported, token not logged"

cp "$config" "$work/config.1"
out="$(run --binary "$work/build/xenon-node" --capture-app "$work/build/XenonCapture.app" \
  --android-agent "$work/build/apk" --hub-url http://127.0.0.1:9)" ||
  {
    printf '%s\n' "$out"
    fail "second install"
  }
cmp -s "$config" "$work/config.1" || {
  diff "$work/config.1" "$config" | sed "s/$token/<token>/g" >&2
  fail "second install changed the config"
}
pass "running it twice changes nothing"

out="$(run --upgrade --binary "$work/build/xenon-node" --env XENON_APPIUM_ARGS='--use-plugins x')" ||
  {
    printf '%s\n' "$out"
    fail "upgrade"
  }
grep -qF "XENON_ENROLLMENT_TOKEN='$token'" "$config" || fail "upgrade dropped the token"
grep -qx "XENON_HUB_URL='http://127.0.0.1:9'" "$config" || fail "upgrade dropped the Hub URL"
grep -qx "RUST_LOG='info'" "$config" || fail "upgrade dropped an earlier --env"
grep -qx "XENON_APPIUM_ARGS='--use-plugins x'" "$config" || fail "upgrade did not add the new --env"
[ "$(grep -c '^XENON_HUB_URL=' "$config")" = 1 ] || fail "duplicate keys after upgrade"
[ -d "$x/XenonCapture.app" ] || fail "upgrade removed the capture helper"
[ -f "$x/android-agent/agent-debug.apk" ] || fail "upgrade removed the agent APKs"
[ "$(grep -c "^XENON_ANDROID_AGENT='$x/android-agent'\$" "$config")" = 1 ] || fail "upgrade lost or duplicated XENON_ANDROID_AGENT"
pass "upgrade keeps the config, adds new settings, keeps the helper and the agent"

# Appium's driver list, as a stand-in appium prints it (colored, as Appium 3 does even with
# NO_COLOR): XCUITest drivers 10.9.0 to 10.13.0 fail every Safari session, so they are named.
mkdir -p "$work/fakebin"
fake_appium() {
  cat >"$work/fakebin/appium" <<APPIUM
#!/bin/sh
printf '\033[32m✔\033[39m Listing installed drivers\n'
printf -- '- \033[33muiautomator2\033[39m@\033[33m6.4.1\033[39m \033[32m[installed (npm)]\033[39m\n'
printf -- '- \033[33mxcuitest\033[39m@\033[33m$1\033[39m \033[32m[installed (npm)]\033[39m\n'
APPIUM
  chmod 755 "$work/fakebin/appium"
}
appium_run() { PATH="$work/fakebin:$PATH" run --upgrade --binary "$work/build/xenon-node"; }
for bad in 10.9.0 10.13.0; do
  fake_appium "$bad"
  out="$(appium_run)" || fail "upgrade with XCUITest driver $bad"
  printf '%s\n' "$out" | grep -q "XCUITest driver is $bad; from 10.9.0 until 10.13.1 Safari sessions" ||
    fail "no warning for XCUITest driver $bad"
done
for ok in 9.10.5 10.8.4 10.13.1 10.43.1 12.22.8; do
  fake_appium "$ok"
  out="$(appium_run)" || fail "upgrade with XCUITest driver $ok"
  case "$out" in *"Safari sessions"*) fail "warned about XCUITest driver $ok" ;; esac
done
pass "warns about an XCUITest driver that fails Safari sessions, and only then"

# An operator's own agent directory is a setting like any other: kept until they change it.
run --upgrade --binary "$work/build/xenon-node" --env XENON_ANDROID_AGENT=/opt/own-agent >/dev/null || fail "upgrade with own agent"
[ "$(grep -c '^XENON_ANDROID_AGENT=' "$config")" = 1 ] || fail "two XENON_ANDROID_AGENT lines"
grep -qx "XENON_ANDROID_AGENT='/opt/own-agent'" "$config" || fail "--env XENON_ANDROID_AGENT not applied"
out="$(run --upgrade --binary "$work/build/xenon-node" --android-agent "$work/build/apk")" || fail "upgrade after own agent"
grep -qx "XENON_ANDROID_AGENT='/opt/own-agent'" "$config" || fail "upgrade replaced the operator's XENON_ANDROID_AGENT"
printf '%s\n' "$out" | grep -q "keeping XENON_ANDROID_AGENT='/opt/own-agent'" || fail "no note that the operator's agent is kept"
run --upgrade --binary "$work/build/xenon-node" --env XENON_ANDROID_AGENT="$x/android-agent" >/dev/null || fail "switch back to the installed agent"
run --upgrade --binary "$work/build/xenon-node" >/dev/null || fail "upgrade after switching back"
[ "$(grep -c "^XENON_ANDROID_AGENT='$x/android-agent'\$" "$config")" = 1 ] || fail "switching back to the installed agent did not stick"
if run --upgrade --binary "$work/build/xenon-node" --android-agent "$work/build/XenonCapture.app" >/dev/null; then
  fail "accepted an --android-agent directory without the APKs"
fi
pass "an operator's XENON_ANDROID_AGENT wins and is kept; a directory without both APKs is refused"

# A certificate that is in no keychain: signing fails, which must not fail the install.
nocert="0000000000000000000000000000000000000000"
out="$(run --upgrade --binary "$work/build/xenon-node" --capture-app "$work/build/XenonCapture.app" \
  --codesign-identity "$nocert")" ||
  {
    printf '%s\n' "$out"
    fail "upgrade with a certificate that cannot sign"
  }
printf '%s\n' "$out" | grep -q "could not sign the capture helper" || fail "no warning when signing fails"
[ -d "$x/XenonCapture.app" ] || fail "a failed signing lost the capture helper"
grep -qx "XENON_CODESIGN_IDENTITY='$nocert'" "$config" || fail "signing identity not remembered"
run --upgrade --binary "$work/build/xenon-node" >/dev/null || fail "upgrade after a signing identity was set"
grep -qx "XENON_CODESIGN_IDENTITY='$nocert'" "$config" || fail "upgrade dropped the signing identity"
run --upgrade --binary "$work/build/xenon-node" --codesign-identity - >/dev/null || fail "upgrade back to ad hoc"
grep -q '^XENON_CODESIGN_IDENTITY=' "$config" && fail "'-' did not clear the signing identity"
pass "a helper that cannot be signed still installs; the identity is remembered until '-'"

out="$(run --uninstall)" || {
  printf '%s\n' "$out"
  fail "uninstall"
}
for f in "$plist" "$x/bin/xenon-node" "$x/bin/xenon-node-service" "$config" "$x/XenonCapture.app" "$x/android-agent"; do
  [ ! -e "$f" ] || fail "uninstall left $f"
done
[ "$(shasum -a 256 "$home/.xenon/node-lab-01.json")" = "$state_sum" ] || fail "uninstall touched the credential"
[ -f "$home/.xenon/node-lab-01.key.pem" ] || fail "uninstall removed the Node key"
pass "uninstall removes agent, binaries, helper and config; keeps the credential and key"

out="$(run --binary "$work/build/xenon-node" --hub-url http://127.0.0.1:9)" || {
  printf '%s\n' "$out"
  fail "reinstall without a token"
}
grep -q '^XENON_ENROLLMENT_TOKEN=' "$config" && fail "token appeared from nowhere"
grep -q '^XENON_IOS_CAPTURE_APP=' "$config" && fail "capture app configured without one"
grep -q '^XENON_ANDROID_AGENT=' "$config" && fail "android agent configured without one"
pass "reinstall reuses the kept credential without a token"

# What a Node that ran keeps beside its credential, named from it (v0.4.1's purge left these),
# and two other Nodes' credentials in the same folder, one whose name starts with this one's.
echo ca >"$x/node-lab-01.capture-ca.key"
echo '{}' >"$x/node-lab-01.cleanup.json"
echo '{}' >"$x/node-lab-01.cleanup.settings.json"
mkdir -p "$x/node-lab-01.recordings" "$x/node-lab-01.device-logs"
echo part >"$x/node-lab-01.recordings/a.mp4"
: >"$x/node-lab-01.scrcpy-forwards"
echo '{"node_id":"n2","credential":"c2","newest_tokens":{}}' >"$x/node-lab-01.local.json"
echo cert >"$x/node-lab-01.local.cert.pem"
echo ca >"$x/node-lab-01.local.capture-ca.key"
echo '{"node_id":"n3","credential":"c3","newest_tokens":{}}' >"$x/node-lab-02.json"
out="$(run --uninstall --purge --dry-run)" || fail "purge dry run"
case "$out" in *node-lab-01.capture-ca.key*) ;; *) fail "purge dry run does not list the capture CA key" ;; esac
case "$out" in *node-lab-01.recordings*) ;; *) fail "purge dry run does not list the recordings" ;; esac
case "$out" in *node-lab-01.local*) fail "purge dry run lists another Node's files" ;; esac
[ -f "$x/node-lab-01.capture-ca.key" ] || fail "purge dry run deleted something"
run --uninstall --purge >/dev/null || fail "purge"
for f in node-lab-01.json node-lab-01.cert.pem node-lab-01.key.pem node-lab-01.capture-ca.key \
  node-lab-01.cleanup.json node-lab-01.cleanup.settings.json node-lab-01.recordings \
  node-lab-01.device-logs node-lab-01.scrcpy-forwards logs; do
  [ ! -e "$x/$f" ] || fail "purge left $f"
done
for f in node-lab-01.local.json node-lab-01.local.cert.pem node-lab-01.local.capture-ca.key node-lab-02.json; do
  [ -e "$x/$f" ] || fail "purge deleted another Node's $f"
done
rm -f "$x/node-lab-01.local."* "$x/node-lab-02.json"
if run --binary "$work/build/xenon-node" --hub-url http://127.0.0.1:9 >/dev/null; then
  fail "installed with neither credential nor token"
fi
pass "purge deletes everything the Node kept beside its credential, never another Node's; a fresh install then needs a token"

# --prefix keeps a new install apart from the default one: its credential goes under the prefix.
p="$home/elsewhere"
out="$(run --binary "$work/build/xenon-node" --hub-url http://127.0.0.1:9 --enrollment-token-file "$work/token" \
  --prefix "$p" --name lab-09)" || {
  printf '%s\n' "$out"
  fail "install under --prefix"
}
grep -qx "XENON_NODE_STATE='$p/node-lab-09.json'" "$p/node.env" || fail "--prefix credential not under the prefix"
echo '{}' >"$p/node-lab-09.json"
echo ca >"$p/node-lab-09.capture-ca.key"
run --uninstall --purge --prefix "$p" >/dev/null || fail "purge under --prefix"
for f in node-lab-09.json node-lab-09.capture-ca.key node.env bin logs; do
  [ ! -e "$p/$f" ] || fail "purge under --prefix left $f"
done
for f in "$x"/node-lab-09*; do [ ! -e "$f" ] || fail "--prefix install wrote $f outside the prefix"; done
pass "--prefix keeps the credential and its files under the prefix"

if launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then fail "a launchd job $label exists"; fi
pass "nothing registered with launchd"

echo "all macOS install checks passed"
