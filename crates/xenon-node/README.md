# xenon-node

The Rust Node agent (docs/adr/0001). It connects outbound to a Xenon Hub over protocol v1
(`proto/node-v1`, docs/adr/0003), reports the Android devices `adb` can see, sends heartbeats, and
answers lease commands with fencing.

## Run

```bash
cargo build --release
XENON_HUB_URL=http://hub-host:4723 \
XENON_ENROLLMENT_TOKEN=<an organisation's xne_… token, or the Hub's shared XENON_NODE_TOKEN, if set> \
XENON_NODE_NAME=mac-lab-01 \
  ./target/release/xenon-node
```

The Hub always serves `/ws/nodes`; when it has its mutual-TLS Node listener set, only there.
Against that listener use `XENON_HUB_URL=https://hub-host:<XENON_NODE_TLS_PORT>`: the Node
makes its own key and self-signed certificate beside its state file on first start and presents it
on every channel; the Hub pins it at enrollment (docs/adr/0016). `XENON_HUB_CA_FILE` adds a private
CA for the Hub's server certificate.

To install it as a service (systemd or launchd), use `scripts/install-node.sh`. See
`docs/node-install.md`.

On first contact the Node presents the enrollment token and receives its own credential, stored in
`~/.xenon/node-<name>.json` (mode 0600, or `XENON_NODE_STATE`). Later starts use that credential
and need no enrollment token. If the Hub rejects the stored credential and an enrollment token is
set, the Node enrolls again; a single-use organisation token works only once, so a refused one
stops the Node with a message to issue a new token.

## What it does today

- Discovery: `adb track-devices`; a device is reported ready once adb can use it and its model
  and Android version have been read.
- Leases: a command is refused when its fencing token is older than the newest seen for that
  device, its deadline has passed, or (for a grant) the device is not attached. A repeated
  `command_id` is answered from memory, not run twice. The newest token per device is written to
  the state file before the command is acknowledged, so a restart cannot accept a superseded lease.
- A grant checks the device is reachable (`adb get-state`); if not, it fails with
  `device_unreachable`, which counts toward quarantine on the Hub.
- Reconnects to the Hub forever with jittered backoff.

- Streams: on `stream.open` the Node starts scrcpy-server (embedded, see `vendor/README.md`) on
  the device and opens an outbound media channel to the Hub at `/ws/nodes/media/<stream_id>`,
  authenticated with its credential. It sends H.264 frames and applies input the Hub forwards, but
  only when the input carries the fencing token of the device's current lease. Streams stop on
  `stream.close`, when the Hub connection drops, and on Ctrl-C or SIGTERM, which also removes their
  adb port forwards.

## Cleanup after every lease (ADR-0013)

On `device.cleanup`, which the Hub sends after each session's lease ends, the Node stops the
device's Appium sessions, uninstalls the apps installed since the device's baseline (the third-party
apps present at its first grant, refreshed after each cleanup and kept in
`~/.xenon/node-<name>.cleanup.json`), then:

- Android: `pm clear` on every other third-party app, `KEYCODE_HOME`, removes the device's adb
  forwards except a live stream's scrcpy forward, and `adb reverse --remove-all`.
- iOS: uninstall through `ideviceinstaller` (`brew install ideviceinstaller`, or set
  `XENON_IDEVICEINSTALLER`). Development-signed apps that stay have their data cleared: the Node
  stops each through the input runner (a stream's, or one it starts for the cleanup from
  `XENON_IOS_INPUT_XCTESTRUN`) and empties its data container until it stays empty. Without an input
  runner configured that step is skipped. An app the phone keeps closed (an ad-hoc or enterprise
  build, or a development-signed one when there is no input runner) is cleared by reinstalling it:
  if the Hub's app library holds the build with exactly the installed version and build number, the
  Node downloads and verifies it, uninstalls the app and installs the build again. An app it could
  not put back is recorded in `~/.xenon/node-<name>.cleanup.reinstall.json` and put back at the next
  cleanup. App Store and TestFlight apps keep their data, and every app keeps its keychain items:
  an iPhone does not let a Mac at them. Five
  accessibility switches (AssistiveTouch, Invert Colours, Mono Audio, VoiceOver, Zoom) are put back
  to what they were at the grant; no other iOS setting can be. Home through the input runner when
  one is running.

It then lists the apps again and fails if one it removed is still there. Any failure, a missing
`ideviceinstaller`, an input runner that will not start when an iPhone has app data to clear, or
an app that was uninstalled for a reinstall and would not install again included, makes the Hub
quarantine the device. `dev.xenon.*`, `io.appium.*`,
WebDriverAgent and `*.xctrunner` are never touched; add more with `XENON_CLEANUP_KEEP`
(comma-separated ids, `prefix*` allowed).

`cargo run --example clean_device -- --udid <udid> --platform <android|ios>` runs the same cleanup
on one attached device without a Hub (see the example's header).

## Session recording (ADR-0018)

A `lease.grant` with `recording` makes the Node record the device for the length of the lease, with
a capture of its own (a second scrcpy server, or a second capture helper on iOS, so
`XENON_IOS_CAPTURE_APP` must be set to record an iPhone). Frames go into MP4 files written by
`mp4.rs`, no ffmpeg, in `<state>.recordings/` beside the Node state; a rotation starts a new file. Recording
stops at `lease.end`, before `device.cleanup` touches the device, before a newer grant is answered,
and at the Hub's size and time limits. Finished files are uploaded as `video` artifacts of the
session; a file that cannot be uploaded stays in the spool and is retried at each connection for a
day.

## Artifact uploads (ADR-0012)

`artifacts::Uploads` (from `Agent::uploads()`) stores a file in the Hub's object storage: it sends
`artifact.upload_request` over the control connection, PUTs the file straight to the presigned URL
(streamed, with the exact signed headers and length), then sends `artifact.upload_complete` and
returns the artifact id once the Hub has verified the object. At most 8 run at once; a dropped
connection retries with the same `request_id`. TLS uses the OS trust store (rustls, no OpenSSL).
The signed URL is never logged. Session recordings use it (above); screenshots will (XEN-113). `cargo run --example upload_artifact` uploads one file through a running Hub; the Hub's
`artifacts.pg.spec.ts` runs it end to end.

## Appium sessions (ADR-0008)

On `automation.start` the Node starts Appium (`XENON_APPIUM`, default `appium`, plus
`XENON_APPIUM_ARGS`) on a free local port for that session, then opens an outbound tunnel to the
Hub and answers the WebDriver requests the Hub forwards. Only `/session...` and `/status` are
reachable through it. Appium stops when the Hub ends the session or the connection drops.

A session that names an app-library build in its capabilities (ADR-0060) arrives with an `app`
block on `automation.start`, sent only to a Node listing `automation.app` (in `node.hello` and on
each device that can take one: a simulator only with `XENON_SIMULATOR_APP_INSTALL=1`). Before
Appium starts, the Node downloads the build from the signed URL with the app library's checks (no
redirects, size and SHA-256, the URL never logged) and the same refusals as `app.install`, within
270 s, into `<state>.apps/session-apps/` (0700; each file 0600, named from a hash of the command
id). On a simulator it unpacks the zip itself and answers the `.app`. The start answers the local
path in `app.path`, which the Hub gives Appium as `appium:app`; a failed fetch answers its code
(`download_failed`, `platform_mismatch`, `protected_app`, ...) and starts no Appium. The file stays
until the session stops, and goes with a failed or cancelled start; the directory is emptied at Node
start.

iOS sessions (XEN-051) run on a WebDriverAgent the Node starts itself, not Appium: set
`XENON_IOS_WDA_XCTESTRUN` to the xctestrun printed by `native/ios-wda/build.sh` (Appium's bundled
WebDriverAgent under the bundle id `com.xenon.WebDriverAgentRunner`, separate from the input
runner's). Per session the Node runs `xcodebuild test-without-building` and an `iproxy` forward
(`XENON_IPROXY`, default `iproxy`) on free ports, and passes the runner's URL to Appium as the
default capability `appium:webDriverAgentUrl`. Without the variable iOS sessions are refused:
Appium's own WebDriverAgent launch spawns `xcodebuild` detached, beyond the reach of the process
watchdog, and on iOS 27 a runner launched by bundle id does not start (ADR-0006).

iOS simulators (ADR-0039) are offered only when `XENON_IOS_SIMULATORS` names them: `all`, or
simulator names and udids separated by commas. Everything on a simulator goes through
`xcrun simctl`. Its Appium sessions let XCUITest build WebDriverAgent, once per simulator, under
`~/Library/Developer/Xcode/DerivedData/XenonWDA-<udid>`, so the first session takes a minute or
more. Its screen shows only while a session runs on it. `device.configure` sets its locale,
appearance and location; a locale change restarts its home screen (5 to 10 s) and is refused while
an Appium session runs on it. A grant records its appearance and locale in the settings file beside
the Node state, and cleanup puts them back.

To check cleanup on a simulator of your own (it is booted, apps are installed and removed, its
locale and appearance are changed and put back):

```bash
XENON_TEST_SIMULATOR=<udid> XENON_TEST_SIMULATOR_APPS=<kept.app>,<added.app> \
  cargo test -p xenon-node simulator_live -- --ignored --nocapture
```

## Tracing (ADR-0040)

Off by default. With `OTEL_EXPORTER_OTLP_ENDPOINT` set (e.g. `http://collector:4318`), the Node
exports OpenTelemetry spans over OTLP HTTP/protobuf to that collector, and nowhere else. It covers
an Appium session's start (Appium, WebDriverAgent), each WebDriver command, the session's end,
cleanups and artifact uploads.

The spans join the Hub's traces through the `trace` the Hub sends with `automation.start` and each
tunnel request, so a test's trace runs from its client through the Hub to the device's Node.

The standard variables apply:

- `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS`;
- `OTEL_SERVICE_NAME`, default `xenon-node`, and `OTEL_RESOURCE_ATTRIBUTES`;
- `OTEL_TRACES_SAMPLER` (parent-based by default) and `OTEL_SDK_DISABLED`.

The protocol is always http/protobuf. Spans never carry credentials, signed URLs, bodies or
command parameters. At shutdown the Node waits at most 3 s for the last batch. A collector that
cannot be reached loses spans silently: the SDK's own logs are off, so check the collector side.

## Private-network tunnels (ADR-0025)

An Appium session with `xenon:networkTunnel` reaches hosts on the tester's own network through the
`xenon-tunnel` client (`packages/tunnel`). On the Android phone the Node:

- sets `http_proxy` to `127.0.0.1:18765` (`XENON_NET_PROXY_DEVICE_PORT`), behind `adb reverse`;
- forwards the session's `xenon:networkPorts` the same way;
- relays every connection over `/ws/nodes/net/<id>`, never dialling a target itself.

What it changed is kept in `<state>.net.json` and put back at session end, at every Android
`automation.start` and at Node start. To check a phone by hand:

```bash
cargo run --example net_tunnel -- --serial <serial> --channel <ws url> --state <dir>/node.json --hosts <host:port,...>
```

`--channel` must be a relay in front of `xenon-tunnel`. Not on iOS.

## Network capture on iPhones (ADR-0034)

A real iPhone is captured per session (`xenon:networkCapture`) through a proxy on the Mac mini that
the phone is set up to use once. Off unless `XENON_IOS_CAPTURE_BIND` is set.

| Variable                     | Meaning                                                                                                                      |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `XENON_IOS_CAPTURE_BIND`     | The Mac mini's LAN address the PAC server and the phone ports listen on                                                      |
| `XENON_IOS_CAPTURE_ALLOW`    | Addresses or CIDRs of the phones' network, comma separated; required                                                         |
| `XENON_IOS_CAPTURE_PORTS`    | One port per phone, `19100-19199` by default                                                                                 |
| `XENON_IOS_CAPTURE_PAC_PORT` | The PAC server's port, 19099 by default, outside the range above                                                             |
| `XENON_IOS_CAPTURE_PRIVATE`  | On with `_BIND`: private hosts proxied and captured; `0`/`false`/`off`/`no` send them direct; an unknown word stops the Node |

Per phone, once. Start the Node first (it creates its capture CA), then run, as the Node's user and
with the Node's environment (the state path and the variables above; a launchd service's
environment is not your shell's):

```bash
xenon-node ios-capture-setup --udid <udid> [--out <dir>]
```

It prints the phone's port and PAC URL and writes `<udid>-capture-ca.mobileconfig`. It works while
the Node runs. The PAC URL ends in a secret made for that phone (`/ios/<udid>/<token>.pac`): keep
it to the phone, since anyone on the phones' network with it could take the phone's port. Setting
the phone up again makes a new one. On the phone:

1. Join the Wi-Fi network the Mac mini is on (the PAC URL uses its Bonjour `.local` name).
2. Settings > Wi-Fi > (i) > Configure Proxy > Automatic, with the printed PAC URL. Tap Save and
   check the network's page then reads Configure Proxy: Automatic (leaving without Save keeps Off).
3. Install the profile (AirDrop it to the phone, then Settings > General > VPN & Device
   Management) and turn on full trust for it in Settings > General > About > Certificate Trust
   Settings.
4. Turn cellular data off (it bypasses the proxy), and Auto-Join on for that Wi-Fi.

Turn the phone's Wi-Fi off and on: once it has fetched its PAC the Node offers it for capture. Run
setup again after the Node's capture CA changes (a Node revoke, a new state file; the Node's log
says so), for phones set up before the CA's certificate was kept in `<state>.capture-ca.pem`, and
when a phone moves to another Node. A phone that neither fetched its PAC nor used its port for 30
days is forgotten.

Traffic of a phone with no capturing session passes through untouched, never decrypted, recorded
or logged; Apple's services, loopback and link-local addresses and the Mac mini (its `.local` name,
`_BIND`, its interface addresses and its `hostname`) go direct. With `XENON_IOS_CAPTURE_PRIVATE=0`
only private address literals, plain names and `*.local` go direct: a public-looking name that
resolves to a private address is still proxied, and refused. An idle connection with no traffic
for 10 minutes is closed, at most 256 are kept open per phone, and the Node raises its open-files
limit at start. The
PAC ends `; DIRECT` so the phone should stay online with the Node down; how fast iOS falls back is
still to be measured on a real iPhone. Not built: simulators, HTTP/2 to the phone, QUIC, cellular.

## Network capture on real Android phones (ADR-0034)

An emulator gets the Node's capture CA in its system store for each capturing session. A real
Android phone has no root, so its CA is a user certificate that a person installs once. Start the
Node first (it makes `<state>.capture-ca.pem`), then run, as the Node's user and with the Node's
environment (the state path; `XENON_ADB` names adb):

```bash
xenon-node android-capture-setup --serial <serial>
```

It refuses an emulator serial, needs `adb get-state` to say `device`, pushes the CA to
`/sdcard/Download/xenon-capture-ca.crt`, opens the phone's security settings and records the phone
in `<state>.android-capture.json` (0600). On the phone:

1. Settings > Security (Samsung: Biometrics and security > Other security settings).
2. Install from device storage (or Encryption & credentials > Install a certificate).
3. CA certificate (accept the warning).
4. Pick `Download/xenon-capture-ca.crt`; the phone may ask for the screen lock first.

A capturing session on that phone then starts with `capture {ca: not_installed, reason: user_ca}`
(a Hub older than this one gets `real_device`). `user_ca` means set up, not checked: the Node
cannot read the user store, so open Chrome through a capturing session and look for its HTTPS in
the live view and the HAR. Run setup again after the Node's capture CA changes.

Chrome trusts a user CA. An app does only when its debug build says so: add this as
`res/xml/network_security_config.xml` and name it with `android:networkSecurityConfig` on
`<application>`; release builds stay unchanged.

```xml
<network-security-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
</network-security-config>
```

Other apps refuse our certificate and are passed through untouched from then on.

## iOS (macOS hosts)

- Discovery: USB iPhones through usbmuxd (`idevice_id`, `ideviceinfo`; `brew install
libimobiledevice`). A device that has not trusted the Mac is listed but not ready.
- Video: set `XENON_IOS_CAPTURE_APP` to `XenonCapture.app` (build it with
  `native/ios-capture/build-app.sh`). The first stream on a Mac shows a camera prompt that someone at
  the Mac must allow. The build signs the helper with your Apple Development certificate when the
  keychain has one, so the permission survives rebuilds; signed ad hoc, macOS asks again after
  each (ADR-0022). iPhones on one Mac need unique names.
- Held capture: for every lease of a real iPhone the Node holds a small screen capture open from the
  grant until the end of the cleanup's work (`src/ios_hold.rs`), because only a phone's first
  capture to open and last to close re-enumerate it on usbmuxd (ADR-0006); a viewer or a recording
  during the lease, or a viewer that closes during the cleanup, then never cuts the work under it. It costs a settle of a few seconds at the grant and about 10 s at cleanup, and
  an encoder running through the lease. `XENON_IOS_HOLD_CAPTURE=0` turns it off.
- Waking: when a lease is granted, an iPhone whose screen is off (a dimmed always-on display too)
  is woken with two Home presses through CoreDevice, before the lease's held capture opens, which
  also unlocks one with no passcode. Only that capture wakes: viewing or recording presses nothing,
  so a screen that goes off later stays off. Needs Developer Mode; `XENON_IOS_WAKE=0` or
  `XENON_IOS_HOLD_CAPTURE=0` turns it off. Set Auto-Lock to Never on lab phones.
- Automation passcode: an iPhone with a passcode may ask for it on its screen ("Enable UI
  Automation") when WebDriverAgent or the input runner starts. Someone must enter it within a
  minute; the start fails otherwise, and the error says so.
- Input: set `XENON_IOS_INPUT_XCTESTRUN` to the xctestrun of the Xenon input runner (ADR-0007),
  built with `native/ios-input-runner/build.sh`.
  Without it iOS streams are view-only. Host ports from `XENON_IOS_INPUT_PORT_BASE` (default
  8200), two per device; on the phone the input runner always listens on 8200 and WebDriverAgent
  on 8100 (8101, 8102 if that is taken).
- Profiles: on a free Apple team the runners' provisioning profiles last 7 days. The Node logs when
  each ends. Set `XENON_IOS_RENEW_COMMAND` (for example
  `XENON_INPUT_RUNNER_SOURCE=/path/to/fork /path/to/native/ios-renew-runner.sh`) and it renews a profile
  when less than `XENON_IOS_RENEW_BEFORE_HOURS` (default 48) is left, while no iOS runner is in
  use (ADR-0022). Without the command it only warns.

Rotation: scrcpy 5.0.1 announces the new frame size; the Node maps input to it and sends the Hub
`stream.meta` again (checked on the Galaxy S9+, 2026-11-24; see `docs/spec/streaming-design.md`).

- Audio (ADR-0017): when an Android device attaches, the Node probes which capture sources open
  (`voice-call-downlink`, `playback`; Android 11+, `playback` 13+) and reports them as the
  device's `audio` in the inventory. `XENON_AUDIO_PROBE=0` turns the probe off. Probing briefly
  starts scrcpy audio captures (`playback` with `audio_dup`, so the phone stays audible).
  `cargo run --release -p xenon-node --example audio_check -- <serial> [seconds] [out.wav] [marker.wav]`
  probes, records and scores one device by hand.

- Health (ADR-0023): every 60 s (`XENON_HEALTH_INTERVAL_S`, `0` off) the Node reads its host's
  load, memory and free disk and, per ready device, battery, storage, memory and thermal status
  (Android: one `adb shell`; iOS: battery and storage through lockdown, the rest `unsupported`),
  and sends the sample on its next heartbeat.
  `cargo run -p xenon-node --example health_sample` prints one sample of the attached devices.

## Test

```bash
cargo test           # includes the shared protocol fixtures in proto/node-v1/fixtures
cargo clippy --all-targets
```

These are not part of `pnpm test` or the pre-push hook.

## On-phone network shaping (ADR-0049)

`device.network` with `4G`, `3G` or `Edge` shapes a real Android phone's app traffic (Android
10+, over USB) through the agent's VPN, scoped to the session's `app_package`. The Node finds the
agent APKs under `XENON_ANDROID_AGENT` (default: the repository's build output; an installed
Node's points at the APKs its release archive carried, `docs/node-install.md`), advertises
`network.shaping` only for phones whose ABI the APK carries `libxenon_shaper.so` for, installs
the agent at the first shaping command on a device (by digest, 30 s at most; accept a Play
Protect prompt on the phone or preinstall it), and refuses with a reason rather than touch another
VPN. Its record is `<state>.vpn-shaping.json`; cleanup tears down by it, or by the agent's own
status when it was lost. `XENON_ANDROID_VPN_EMULATORS=1` (tests only) shapes emulators through
the VPN too instead of their console. The device-run harness:

```bash
(cd native/android-agent && gradle assembleDebug assembleDebugAndroidTest)   # needs cargo-ndk
XENON_ANDROID_AGENT=native/android-agent/agent/build/outputs/apk \
  cargo run --example vpn_shaping -- --udid <serial> --app <package> --profile 3G [--hold 30]
```

`run-test` force-stops the agent, which ends a shaping VPN: the two never share a device.

## Native tests (no Appium)

`xenon-node run-test <test.yaml> --udid <udid> [--out <dir>]` runs a Xenon test on a device attached
to this host through the native agents (ADR-0010). Build the agents first:

```bash
(cd native/android-agent && gradle assembleDebug assembleDebugAndroidTest)
export XENON_IOS_AGENT_XCTESTRUN=$(XENON_DEVELOPMENT_TEAM=<team> native/ios-agent/build.sh)
./target/release/xenon-node run-test examples/xenon-tests/android-settings-search.yaml --udid <serial>
```

`XENON_ANDROID_AGENT` points at a different APK directory. Results go to
`xenon-results/<test>-<time>/` by default (`timeline.json`, step screenshots, WAV recordings).

Tests with several roles take one `--device <role>=<serial>` per role; their lanes run at once and
meet at `barrier` steps. The call-audio example (one phone plays a phrase into a WebRTC call, the
other must hear it) runs with its fixtures through
`examples/xenon-tests/call-audio/run.sh <caller-serial> <callee-serial>`. Speech checks need
whisper.cpp: `XENON_WHISPER_MODEL` (a ggml model) and `XENON_WHISPER_CLI` (default `whisper-cli`).
Exit codes: 0 passed, 1 failed, 2 unsupported.
