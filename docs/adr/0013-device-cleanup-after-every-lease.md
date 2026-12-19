# ADR-0013: Device cleanup after every lease

Status: accepted, 2026-11-22; iOS app data, settings and reinstall from the app library added
2026-11-25; cleanup made mandatory 2026-12-18 (see the last addendum)

## Context

When an ownership lease ends, `LeaseService` moves the device `LEASED → CLEANUP → AVAILABLE` in the
same transaction. Nothing touches the phone, so the next session, possibly of another user, gets
the previous session's installed apps, their data, whatever screen was left open and any port
forwards Appium created (SCH-007, SEC-009, CFG-020). A device whose cleanup fails is never
quarantined (SCH-015), because there is no cleanup to fail.

Leases end in five places, all in `LeaseService`: `release` (a session ends), the expiry sweep, the
expiry inside `acquire`/`reserve`, and `endOutsideOrgTx` (the Node changed organisation). The
expiry paths matter most here: a client that vanishes never calls `end()`. Every one of them
already runs `freeDeviceTx`.

Nodes in the field do not know a new command. The Rust Node fails to parse an unknown
`command_type` and ignores it, so the Hub would only see `not_acknowledged`.

## Decision

### Where cleanup starts: the database, not the session service

- `freeDeviceTx` starts a **cleanup round** for every ended ownership lease whose device belongs to a
  Node that advertised `device.cleanup`: it stamps `Device.cleanup_id` with a new id and leaves the
  device in `CLEANUP`. `cleanup_id` being set means "this device holds data from a session that has
  not been wiped yet", whatever its lifecycle state.
- A release that follows a failed, abandoned or withdrawn grant (`release(..., { cleanup: false })`)
  skips cleanup: the client never received the lease, so no session touched the device. A grant is
  withdrawn when its request is cancelled, or its claim returned to the queue, while it was served.
- ~~A device whose Node did not advertise `device.cleanup` keeps today's instant
  `CLEANUP → AVAILABLE`, with a warning in the log.~~ Superseded 2026-12-18: every ended ownership
  lease starts a round, and a device nothing can clean is quarantined (last addendum).
- `DeviceCleanupService` (Hub) finishes rounds. Every 2 s, and at once when a session ends, it
  claims devices in `CLEANUP` whose `cleanup_not_before` has passed (`FOR UPDATE SKIP LOCKED`, so
  several Hub processes share the work), sets `cleanup_not_before` to the command timeout plus 30 s
  (a claim of a Hub that died is retried after that), and sends `device.cleanup` to the owning Node.

### The command (protocol v1, additive)

- `node.hello` gains optional `supported_commands: string[]`, persisted as
  `nodes.supported_commands`. Absent means the original six commands. Plain strings, not an enum,
  so an older Hub accepts a newer Node's list.
- New `command_type` **`device.cleanup`**, params `lease_id`, `reason`. Its `fencing_token` is the
  newest token any lease of the device has carried. Node rules: refused when the token is older than
  the newest seen (`stale_fencing_token`) or the device is not attached and ready
  (`unknown_device`); otherwise it records the token as newest and clears the device's current
  lease, so a `lease.end` that never arrived cannot leave input or Appium authorised.
- `command_id` is `cleanup:<cleanup_id>`: every re-send within one round replays the Node's stored
  result instead of cleaning twice; a new round has a new id.
- Result `ok` with `{ steps: [{ step, status: "done" | "skipped", detail? }], uninstalled[],
cleared[] }`, or `error` with `device_unreachable`, `cleanup_failed`, `cleanup_timeout` or
  `cleanup_tool_missing`.

### Outcomes on the Hub

| Gateway outcome                                        | Device                                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `ok`                                                   | `CLEANUP_SUCCEEDED` → `AVAILABLE` (→ `RESERVED` if a reservation is still live) |
| `failed` (Node ran it and reported an error)           | `CLEANUP_FAILED` → `QUARANTINED`, reason `cleanup failed: …`                    |
| `timeout` (accepted, no result in time)                | `CLEANUP_FAILED` → `QUARANTINED`                                                |
| `failed` with `device_unreachable`                     | as the next row, with a new `cleanup_id` each time (2026-12-19)                 |
| `rejected`, `not_acknowledged`                         | stays `CLEANUP`; retried after 10 s; the 3rd such answer in a row quarantines   |
| `node_offline`, `node_disconnected`                    | stays pending; retried; the Node going away makes the device `DISCONNECTED`     |
| Node does not advertise `device.cleanup`               | `CLEANUP_FAILED` → `QUARANTINED` (amended 2026-12-18; was `CLEANUP_SUCCEEDED`)  |
| Device has no Node                                     | `CLEANUP_FAILED` → `QUARANTINED` (amended 2026-12-18; was `CLEANUP_SUCCEEDED`)  |
| Node revoked or its row missing (any connection state) | `CLEANUP_FAILED` → `QUARANTINED`, reason names the cause (2026-12-18)           |

Every completion is compare-and-set on `cleanup_id`, so a late answer from an earlier round
changes nothing. A device only reaches `AVAILABLE` from a round on a definite `ok`.

### No way back to the pool around cleanup

> Amended by XEN-101 (`docs/spec/device-lifecycle.md`): `DISCONNECTED` and `RECOVERING` are now a
> connection state, not lifecycle states. An unplugged device stays in `CLEANUP` (no command is sent
> until it is `CONNECTED` again, and its return starts a new round); `CLEANUP_REQUIRED` is
> `AVAILABLE → CLEANUP`, applied when leaving maintenance or quarantine. The text below describes the
> original design.

A device can leave `CLEANUP` before its round finishes: it is unplugged (`DISCONNECTED`), its Node
dies, an operator quarantines it, or it was already disconnected when the lease ended. It then
comes back through `RECOVERING`. New event **`CLEANUP_REQUIRED`: `RECOVERING → CLEANUP`**: where
`READY` would make a recovering device `AVAILABLE` (`DeviceRegistry` on a ready report,
`DeviceAdminService` on leaving maintenance or quarantine), a device with `cleanup_id` set goes to
`CLEANUP` instead and a new round starts. Unquarantining a device that failed cleanup therefore
retries cleanup rather than returning it dirty. As a backstop, `acquire` and `reserve` never pick a
device with `cleanup_id` set.

### What the Rust Node does

Each step has its own timeout (30 s; 60 s per uninstall) and the whole command stops at its
deadline with `cleanup_timeout`. Before anything else the Node stops any Appium session it runs for
the device, and tells a session still starting there to give up: it stops its own Appium and
never goes live (the cleanup does not wait for it, since that start may itself be waiting for the
device lock the cleanup holds). Live viewer streams are left alone: viewing needs no lease.

**Baseline.** The third-party apps on a device when the Node first grants it, refreshed after each
successful cleanup, persisted beside the Node state (`<state>.cleanup.json`). Apps outside the
baseline were installed during a session.

**Android** (adb):

1. `get-state` must be `device`, else `device_unreachable`.
2. `pm list packages -3`; uninstall every package not in the baseline (`adb uninstall`, output must
   say `Success`).
3. `pm clear` every remaining third-party package (output must say `Success`): app data cleared.
4. `input keyevent KEYCODE_HOME`.
5. Remove the device's `adb forward`s except the scrcpy forwards the Node holds open (a viewer
   stream, a recording or an audio capture: `localabstract:scrcpy_<scid>` in the Node's live set),
   and `adb reverse --remove-all`. A scrcpy forward the Node does not hold is stale and removed;
   one whose removal fails because its own stream's guard removed it first does not fail the round.
   The live set is the cleaning Node's own, so a scrcpy forward another process holds on the same
   adb server (a second Node, a person's `scrcpy --force-adb-forward`) is removed as well, as any
   other tool's forwards and reverses already were.
6. List packages again: an app that should be gone and is not fails the cleanup.

**iOS** (libimobiledevice and the phone's own lockdown services; never `xcrun devicectl`,
ADR-0006):

1. List user apps with `ideviceinstaller`; uninstall every app not in the baseline, then list
   again to verify. A missing `ideviceinstaller` is `cleanup_tool_missing`, which quarantines: a Node
   that cannot clean an iPhone must not hand it out again. The first listing, if it does not
   finish in 30 s or fails because the phone is not there ("No device found", lockdown or the
   installation proxy not answering), is tried once more after 5 s (amended 2026-12-04): on one
   run the phone took a new USB device id when a screen capture started and stopped, and an
   `ideviceinstaller` connected just then never returned. That listing takes at most 65 s; the
   one that verifies gets a single try, so the round stays inside the Hub's 180 s. The flag forms (`-l`, `-U`) are used
   only when `ideviceinstaller` answers the subcommand with usage text (usage, an unrecognized or
   invalid option: a version before 1.1.2), never after a timeout or another failure.
2. Data of baseline apps (amended 2026-11-25; see "iOS app data" below): cleared for
   development-signed apps, by stopping the app through the input runner and emptying its data
   container. Every other app keeps its data, and the step says how many. An app the phone keeps
   closed is reinstalled from the Hub's app library when the library holds its exact build (see
   "iOS reinstall from the app library" below).
3. Settings (amended 2026-11-25; see "iOS settings" below): five accessibility switches, read at
   the grant, are put back.
4. Home screen through the device's input runner when a stream is running one or step 2 started
   one; otherwise `skipped`. Uninstalling the foreground app already returns to the home screen.

#### iOS app data

What a paired Mac can do to an app's data on a phone that is not jailbroken, measured on an iPhone
17 Pro Max (iOS 27.2.1, free developer team) on 2026-11-25:

- The phone's `house_arrest` service opens an app's data container to the Mac only for
  **development-signed** apps (entitlement `get-task-allow`, which `ideviceinstaller list --xml`
  reports). For an App Store app it answers `InstallationLookupFailed`, for the whole container and
  for `Documents` alone. So only development-signed baseline apps can be cleared in place. An App
  Store app cannot; TestFlight, ad-hoc and enterprise builds are expected to be refused the same
  way, since they lack the entitlement, but none was tried, and the Node leaves them alone either
  way. Removing their data means uninstalling them, and the Node has nothing to reinstall them
  from.
- Emptying the container removes the app's files (`Documents`, `Library`, `tmp`). The phone keeps
  the directories `Documents`, `Library`, `Library/Caches`, `Library/Preferences`, `tmp` and two
  system entries, and refuses to remove some of them; the Node empties them and then checks that no
  file is left.
- **The app has to be stopped first.** With the app still running (in the background), a wipe
  removed its files but the app came back with its preferences (`UserDefaults`) and everything it
  held in memory. Nothing in libimobiledevice stops an app on iOS 17 and later, so the Node stops it
  through the input runner (`/wda/apps/terminate`, then waits until the runner reports it not
  running).
- **One wipe is not enough.** iOS wrote the stopped app's preferences file back 1.1–4.7 s after
  the wipe in 6 of 16 timed tries, and a launch after that saw the old preferences. The Node wipes
  again until every container has stayed empty for 8 s (it gives up, and fails the cleanup, after
  45 s). With that rule, 17 of 17 launches saw no files, no preferences and no memory of the
  session: 9 with the rule applied by hand, 8 after a cleanup by the Node.
- **The keychain is not in the container.** A keychain item the app stored survived the wipe and
  also survived uninstalling and reinstalling the app. Nothing a Mac can do removes it, short of
  erasing the phone. An app that keeps a login token in the keychain stays logged in.
- App-group containers and iCloud data are outside the data container too (not measured: the probe
  app had no app group).

So the Node, for an iPhone:

- reads which apps are development-signed (`ideviceinstaller list --user --xml`). If that cannot
  be read, no app data is cleared and the step is `skipped` with the reason;
- clears baseline apps that are development-signed and not on the keep list, in this order: stop
  each through the input runner, empty each container, repeat the emptying until all stay empty.
  It uses the runner a live stream already runs; if there is none it starts one for the cleanup
  (`XENON_IOS_INPUT_XCTESTRUN`, 5 s on the test phone) and stops it afterwards. A stream that opens
  meanwhile waits for that runner to stop before starting its own: two runners on one phone would
  share a port and end each other's test session. For the same reason a cleanup that arrives
  while a stream's runner is still starting waits and uses it, and one that arrives while it is
  stopping waits until it has gone;
- reports the step `skipped`, with nothing in `cleared[]`, when the Node has no input runner
  configured: the apps cannot be stopped, and a wipe under a running app is not a wipe;
- fails the cleanup (`cleanup_failed`, so the device is quarantined) when a runner is configured
  but does not start, an app does not stop, or a container cannot be emptied or will not stay
  empty.

The container and lockdown are reached with the `idevice` crate (pure Rust over usbmuxd, built with
the `ring` provider like the rest of the Node), not a new external tool: the Homebrew
libimobiledevice has no `afcclient`, and a Python tool on every Node is a worse dependency.
Listing a container, wiping it and writing a lockdown value while the capture helper streamed the
phone did not interrupt the stream (ADR-0006's failure).

#### iOS settings

The Mac reads and writes iOS settings only through lockdown, and few are there. Checked on the same
phone:

- `com.apple.Accessibility` holds seven switches. Five follow the Settings app and take a write:
  **AssistiveTouch, Invert Colours, Mono Audio, VoiceOver, Zoom**. AssistiveTouch was checked both
  ways: turned on in Settings it read `1` over lockdown, and written over lockdown the button
  appeared on and left the screen. The other four were written, read back and restored. The Node
  records these five at each grant and puts back the ones that differ at cleanup, then reads them
  again; one that does not take fails the cleanup, as on Android. They need no runner.
- `ClosedCaptioningEnabledByiTunes` and `SpeakAutoCorrectionsEnabledByiTunes` are readable but a
  write is ignored, so they are not covered.
- Language and locale are readable (`com.apple.international`). Writing them was not tried: it
  is expected to restart the home screen, and this was a personal phone. Not covered.
- Dark or light appearance: the input runner can set it but reports the current one only as
  `automatic`, so there is nothing to record and put back. Not covered.
- Wi-Fi, Bluetooth, airplane mode, text size, wallpaper, notification settings, accounts and
  everything else in the Settings app are not reachable from the Mac. Not covered.
- Orientation (measured 2026-12-06, iPhone 14 Plus, iOS 27.2.1): an orientation set through an
  XCTest runner survives the runner stopping, and Home keeps a Plus model's home screen
  landscape, so Home does not put the phone back. Every real iPhone's cleanup therefore presses
  Home (WebDriverAgent judges rotation by the app in front, so a landscape-only app left there
  would refuse to turn) and then turns it to portrait through the input runner, starting one if
  none is running, and reads it back: a phone that stays landscape fails the cleanup; a read that
  cannot be made is noted, not failed. With no input runner configured the step is skipped. A
  runner that cannot start (an expired free-team profile, say) skips both the home and the
  orientation step with the reason and a warning, and does not fail the cleanup; the cost is the
  runner start on every real-iPhone cleanup, and a phone left as the session had it when the
  runner cannot start. iPads are not touched: the capability is iPhone only. Android is unchanged: `accelerometer_rotation` and `user_rotation`
  were already recorded at the grant and restored. Run on a Galaxy S9+ and an API 33 emulator
  (rotated, released, back to portrait with auto-rotate on) and on an iPhone 14 Plus (Safari
  opens in portrait after a session that left it landscape). That an Appium rotation survives
  the same way is inferred from the shared WebDriverAgent call, not run on its own.

Xenon's own helpers are never touched: `dev.xenon.*`, `io.appium.*`, WebDriverAgent and
`*.xctrunner`, plus `XENON_CLEANUP_KEEP` (comma-separated package or bundle ids) for anything an
operator wants kept.

#### iOS reinstall from the app library

Uninstalling an app removes its data container, so installing the same build again clears the app
(not its keychain items, as measured above). This is the only way to the apps `house_arrest`
refuses, and to development-signed ones on a Node with no input runner. Until now cleanup never
removed an app that belongs on the device; this step does, so the rules are about never ending a
cleanup one app short.

- **Who is reinstalled.** Baseline apps that are not on the keep list and that the cleanup could
  not wipe in place: apps that are not development-signed, and development-signed ones when the
  Node has no input runner to stop them with. Never an App Store install (signer
  `Apple iPhone OS Application Signing`, read from the 108 store apps on the test phone; TestFlight
  installs are expected to carry the same signer, not measured): a library build must not replace one. A wipe in place
  wins whenever it is possible: it is cheaper and removes nothing.
- **Which build.** The Node asks the Hub for one app at a time, with the bundle id,
  `CFBundleShortVersionString` and `CFBundleVersion` the phone reports
  (`app.reinstall_request`, `docs/spec/node-protocol.md`). The Hub (`apps/CleanupReinstall.ts`)
  names a build only if it is in the **device's** organisation, has exactly that id, version and
  build number, and can be installed on that device now (profile not expired, device listed); and
  only while the device is in `CLEANUP` for the round the request names. Otherwise the answer is
  `none` and the app keeps its data. Same version and build number is taken to mean the same build:
  the library is the operator's statement of what belongs on the phone.
- **Why the Node asks**, rather than the Hub listing builds in `device.cleanup`: only the Node knows
  what is installed, and a signed download lasts 60 s and is a bearer secret, so it is minted for
  one build at the moment it is needed. A Hub that does not know the request closes the Node's
  connection, so the Node asks only when the cleanup command carries `reinstall: true`.
- **Order.** Download, check size and SHA-256, record the app in `<state>.cleanup.reinstall.json`,
  uninstall, install (a second try if the first fails), remove the record. Nothing is uninstalled
  before its build is on the Node and verified. A build that cannot be fetched, or one the Hub does
  not have, is not a failure: the app is untouched and the step says so.
- **Time.** The whole cleanup has `XENON_CLEANUP_TIMEOUT_MS` (180 s). No app is uninstalled with
  less than 100 s of it left (30 s for this uninstall, a minute for the install, 10 s for the steps
  after), and a download may only use what is left above that.
- **Failure.** An app that was uninstalled and would not install again fails the cleanup
  (`cleanup_failed`, quarantine). Its record stays, across a Node restart, and the next cleanup of
  that device puts it back before anything else, or fails again saying which app the device is
  owed. An operator who installs it by hand settles the record.
  The put-back runs under a new command id: a device leaving quarantine starts a new cleanup
  round (`DeviceAdminService`), so the Node does not replay the failed round's stored result.
- **Files.** Each cleanup downloads a build to its own file (named from the command, device and
  app), so two iPhones on one Node reinstalling the same build cannot take each other's file.
- **Audit.** The offer is not an audit event of its own. It is the Hub acting in a cleanup round
  it started, on no user's behalf: the Hub logs the build and device, and the round's result is in
  the device history. A build can only be fetched by the Node that owns a device in `CLEANUP`, for
  that device's organisation.
- **Cost.** The build is downloaded at every cleanup; the Node keeps no cache. `XENON_CLEANUP_KEEP`
  takes an app out of this, and `XENON_CLEANUP_REINSTALL=0` on the Hub turns it off.

### Timeouts

Hub command timeout `XENON_CLEANUP_TIMEOUT_MS` (default 180 s): an iOS uninstall of a large app can
take a minute. The Node ends its own work at the command deadline so the Hub normally gets a
definite `cleanup_timeout` rather than a silent `timeout`.

## Consequences

- No device returns to the pool from a session on a cleanup-capable Node without a successful
  cleanup, including after expiry, unplug, Node crash, Hub restart or quarantine.
- A Node that cannot clean (adb gone, `ideviceinstaller` missing, device wedged) quarantines its
  devices after one session. That is the intended safe failure; the reason names the step.
- An iPhone with a development-signed app in its baseline is quarantined at its next cleanup when
  the input runner cannot start: the phone is locked, or the runner's provisioning profile has
  expired. On a free developer team that profile expires every seven days. Keeping the runner
  signed, or keeping such apps on `XENON_CLEANUP_KEEP`, avoids it.
- Clearing iOS app data adds time to a cleanup: about 12 s with a stream's runner running, 16 s
  when the cleanup starts one (8 s of that is the wait for the containers to stay empty).
- Cleanup adds seconds between sessions on the same device; queued requests are served once it
  ends (`DeviceCleanupService` triggers a dispatch).
- Android reset covers third-party apps only (`pm list packages -3`): data of system apps (the
  browser, for one), accounts a session added and shared storage (`/sdcard`) survive. Wiping those
  is a follow-up, with CFG-020.
- iOS reset is partial, and part of that cannot be fixed on a phone that is not jailbroken or
  supervised: App Store, TestFlight, ad-hoc and enterprise apps in the baseline keep their data,
  every app keeps its keychain items, and so do app groups and iCloud. Ad-hoc and enterprise builds
  are cleared only when the app library holds the exact build that is installed. Erasing the phone
  between sessions was not looked into: as far as we know it needs a supervised phone (MDM) and a
  new trust pairing afterwards. Not planned.
- A reinstall can leave an iPhone one app short: uninstalled, and the install refused twice. The
  device is then quarantined with the app named, and the Node puts the app back at the next cleanup
  that can.
- Device settings changed by a session: on Android the Node reads an allowlist of settings at
  each grant (`cleanup::ANDROID_SETTINGS`: animation scales, stay-awake, don't-keep-activities,
  screen timeout, rotation, font scale, show touches, pointer location, keyboards), keeps it beside
  the Node state, and cleanup puts back whatever differs, then reads them again; a setting that
  does not take fails the cleanup like any other step. The locale, Wi-Fi, airplane mode and dark
  mode are not covered (writing the setting does not apply them). On iOS five accessibility
  switches are put back and nothing else can be ("iOS settings" above). CFG-020 stays partial.
  Verified on the Galaxy S9+ (2026-11-24): four settings changed during a lease were back after its
  cleanup.
- Settings a session sets through `device.configure` (ADR-0024) are recorded at the grant and put
  back too: on Android the time zone, clock, automatic time switches, locale, density and night
  mode, and a mock location is stopped; on iOS the language and region (the language last, after
  the home step, since writing it restarts every app) and a simulated location is cleared.
- Old Nodes are not secure-reset until upgraded. The Hub logs it on every release.

## Real-device run (2026-11-22)

Hub and Rust Node from `main` (6ac9470) on one Mac, sessions through `POST /xenon/api/v1/sessions`.
Devices: Samsung SM-G965F (Android 10), Pixel 9 Pro XL (Android 17), iPhone18,2 (iOS 27.2.1,
`ideviceinstaller` 1.1.1-40). The phones carry real apps, so every app already on them was listed
in `XENON_CLEANUP_KEEP` except one debuggable demo app; cleanup acted on that app only.

Android, every round `CLEANUP → AVAILABLE` in 1–3 s. On both phones:

- Data of a baseline app is wiped: a marker file written into the app's data directory during the
  session is gone afterwards (`cleared=1`).
- An app installed during the session is uninstalled and verified gone (`uninstalled=1`).
- The launcher is in front afterwards; an `adb forward` and an `adb reverse` made during the session
  are removed.

On one phone each:

- Samsung: a lease that expires (the client never ends it) is cleaned too. The demo app, by then
  outside the baseline, was uninstalled, the forward removed and the launcher in front.
- Pixel: a viewer stream running through a cleanup keeps its scrcpy forward and stays open.
  (Until 2026-12-05 every `localabstract:scrcpy*` forward was kept, so a stale one, left when its
  guard died with the Node, survived every cleanup.)

iOS:

- Listing apps and recording a baseline work (111 user apps). A round with nothing to remove
  succeeds in about 1 s (`uninstalled=0`, `cleared=0` in the Node and Hub logs; the per-step
  statuses were not captured).
- An app installed during the session (a development-signed sample) is uninstalled and verified
  gone (`uninstalled=1`), about 1 s from the session's end to `AVAILABLE`. The iPhone is signed with
  a free developer team, which allows three such apps on a device; a first attempt was refused
  (`0xe8008021`) until one of the three was removed. A farm on a free team hits the same limit when a
  session installs a development build.
- `ideviceinstaller` does **not** block while the capture helper streams the screen (0.3 s to list
  apps), and a cleanup round during a 60 fps viewer stream succeeds without interrupting it. The
  concern that viewing an iPhone would time cleanup out and quarantine it did not materialise on
  this device and iOS version. Starting or stopping the capture is another matter (found
  2026-12-04, iPhone18,2, iOS 27.2.1, one recorded session): usbmuxd gave the phone a new device
  id at the capture's start and again at its stop, and refused the old ones, and a
  cleanup's `ideviceinstaller` that started 30 ms after a recording stopped lost its connection
  and hung until the 30 s step timeout; by hand moments later the listing took 0.3 s.
- An install across those re-enumerations fails too ("Mux error", ADR-0006). Cleanup after a
  recorded session therefore waits until the phone has settled after the capture's end, up to 15 s
  (`ios_usb.rs`), and so does the grant's baseline after the capture the grant launched.

Found during the run:

- `adb reverse --remove-all` also removes reverse tunnels that are not Xenon's. On the Samsung it
  dropped a `localabstract:scrcpy_… → tcp:27183` reverse that some other tool had left (probably
  stale: no scrcpy was running on the Mac). The Node's own streams use a forward and are
  unaffected; a tool that relies on a reverse tunnel to a farm device would lose it at each cleanup.
- An app installed outside a session after the baseline was recorded (an operator adding one by
  hand) is removed by the next cleanup. Today the only ways to keep it are `XENON_CLEANUP_KEEP` or
  deleting the device's entry from `<state>.cleanup.json` while the Node is stopped.

## Real-device run, iOS app data and settings (2026-11-25)

iPhone18,2 (iOS 27.2.1), free developer team, `ideviceinstaller` HEAD-5bdc4dc, branch
`rb/xen-110-ios-cleanup`. No Hub: Docker did not answer on the test Mac, so the Node's cleanup ran
through `cargo run --example clean_device` (the real `Cleaner`, `Streams::cleanup_runners`, input
runner and phone; no `/ws/nodes`, no lease, no `CLEANUP → AVAILABLE`). The phone carries 108
personal apps, all on `XENON_CLEANUP_KEEP`; cleanup acted on one development-signed probe app
(`spikes/ios-cleanup/`) that writes a marker into `Documents`, `Library/Application Support`,
`Library/Caches`, `tmp`, `UserDefaults`, the keychain and its own memory, and reports what it finds
at each launch.

Each round: record the baseline and settings as a grant does; launch the app (it writes its
markers) and leave it running; turn AssistiveTouch on and Mono Audio off; run the cleanup; launch
the app again and read what it sees.

- No runner running, `XENON_IOS_INPUT_XCTESTRUN` set (3 rounds, the first before the wait for
  containers to stay empty existed): the cleanup started a runner (ready in 4.6 s), stopped the app,
  cleared it, pressed Home and stopped the runner; 16 s with the wait. The next launch saw none of
  the markers except the keychain item. Both settings were back.
- A runner already running (5 rounds; in the last it was started the way a stream starts one and
  found through the stream manager): 12 s, same result in the last four. The first, before the wait
  existed, passed its own check and still leaked the preferences to the next launch; that is where
  the 8 s rule comes from.
- The stream's runner let go 0.3 s before the cleanup, as when a session's stream closes while the
  Hub sends `device.cleanup` (2 rounds): the cleanup waited for that runner to stop, started its
  own 5 s later, and cleared the app. Same result.
- No runner configured (1 round): `clear_app_data` `skipped` with the reason, `cleared` empty, the
  app's data untouched, settings still put back, `home` skipped.
- An app whose id starts with `dev.xenon.` was not cleared (the keep rule), though it is
  development-signed like the runners.
- Afterwards the probe app was uninstalled and the phone's 111 apps and seven switches were as
  before.

Not covered by this run:

- The Hub: the result's way back, `cleared[]` in the Hub's log, the device reaching `AVAILABLE`,
  or `QUARANTINED` after a failure. Unchanged code, covered by `device-cleanup.pg.spec.ts`.
- A real stream. The runner rounds started and dropped the runner through the stream manager
  without a capture or a media channel; a stream opening while a cleanup's runner is up, and a
  cleanup arriving while a stream's runner is still starting, have never run on a device.
- A cleanup through the Node while the capture helper streams. The same three device services were
  used during a live capture by hand, without the Node.
- A failing round on the phone: runner that will not start, app that will not stop, container
  that will not empty. Unit tests only.
- An App Store app outside the keep list (counted and left alone): unit tests only, for the sake
  of the phone's owner.
- More than one app to clear, an app with thousands of files, an iPad, an iOS version other than
  27.2.1, a paid team, a TestFlight, ad-hoc or enterprise build.
- A Linux build of the Node with the new `idevice` dependency (CI builds one; none was built here).
- VoiceOver, Invert Colours and Zoom changed through the Settings app rather than over lockdown.

## Real-device run, reinstall and the Hub round trip (2026-11-25)

Same iPhone, branch `rb/xen-110-ios-reinstall`. This time through a real Hub: `main`'s Hub with
this change on Postgres 16 and MinIO, the release Rust Node enrolled into it, sessions through
`POST /xenon/api/v1/sessions` and ended with `DELETE`. The probe app (version 1.4, build 14) was
installed by hand as part of the baseline and its IPA uploaded to the app library; the 108 personal
apps were on `XENON_CLEANUP_KEEP`.

- The Hub read `1.4` / `14` from the uploaded IPA and `ideviceinstaller` reported `1.4` / `14` for
  the installed app, so the request matched.
- Node without an input runner (3 rounds, the last after the download file and time limits were
  changed): the app, left running with its markers written, could
  not be wiped in place; the Node asked, the Hub offered the build, the Node downloaded it,
  uninstalled and installed. `CLEANUP → AVAILABLE` in 3.2–3.3 s, the device history reads
  `0 app(s) removed, 1 cleared`, the same version is installed afterwards, and the next launch saw
  none of the markers except the keychain item.
- Node with `XENON_IOS_INPUT_XCTESTRUN` (1 round): no request was sent; the app was stopped and
  wiped in place, `CLEANUP → AVAILABLE` in 16.7 s, same result. This is also the first run of the
  in-place wipe through a Hub.
- Afterwards the probe app was uninstalled; the phone has its 111 apps again.

Not covered by this run:

- An ad-hoc or enterprise build, which is what this step is for: a free team cannot make one. The
  probe was development-signed and reached the reinstall only because the Node had no runner.
- A failed install after the uninstall, and the next cleanup putting the app back: unit tests
  against a fake `ideviceinstaller` only.
- A large build (the probe is 59 kB), the 100 s rule against a real slow download, two apps to
  reinstall, an expired or foreign provisioning profile on a real build (Postgres test only).
- A Hub restart or a lost connection between the request and the install.

## Not verified

- iOS Home through the input runner on its own (it ran as part of the 2026-11-25 rounds).
- A cleanup without the keep-list, wiping every third-party app's data.
- Failure paths on a real device: a failing step quarantining it, an unplug in the middle of a
  round, a Node that dies mid-cleanup. `device-cleanup.pg.spec.ts` covers failure and unplug against
  `FakeNode`; nothing was unplugged or made to fail in this run.
- Stopping a running Appium session as the first cleanup step.

## Addendum, 2026-11-27: the session's app is stopped

Found running a suite written for the Xenon plugin: cleanup pressed Home but left the session's
app running behind it, and a later session with `noReset` then found it "already running" and
did not bring it to the front. Now:

- the Hub names an Android session's `appium:appPackage` in `automation.start` (`app_package`,
  a plain package name only), and the Node force-stops that app when the Appium session ends;
- cleanup also stops the app in front before pressing Home, unless it is a home screen, the
  system UI or the farm's own helpers.

Stopping an app clears nothing: `XENON_CLEANUP_KEEP` decides data, as before.

## Addendum, 2026-11-27: the session's iOS app is stopped too

The same suite on an iPhone: a test ended on its app's first screen, and the next test with
`noReset` found the app where the last one left it. Appium's session reply does not name the
bundle id of an app installed from a path, so:

- the Hub names an iOS session's `appium:bundleId` in `app_package` when it is a bundle id;
- when the session ends the Node terminates that app through the session's WebDriverAgent,
  before Appium stops. With no bundle id it terminates the app in front instead, unless that is
  the home screen or one of the farm's helpers (`dev.xenon.`, WebDriverAgent, `*.xctrunner`);
- the app in front is read through WebDriverAgent's session (`/session/:id/wda/activeAppInfo`):
  the sessionless route always answers the home screen. A test's quit deletes that session, so
  the Node reads it just before passing the quit on, and at the end otherwise;
- after a quit there is no WebDriverAgent session left, so the Node opens one on no app for the
  terminate and deletes it again.

Checked on an iPhone with the plugin suite: each session's end stopped the app, and the next
`noReset` session started it fresh.

An app the test sent to the background without naming its bundle id is not stopped.

## Addendum, 2026-12-18: cleanup is mandatory

A device used to go back to the pool unwiped when its Node did not advertise `device.cleanup`
(an old Node, or one downgraded mid-round), and as "nothing to clean" when it had no Node. Either
way the next tenant, possibly of another team, got the previous session's apps and data. In a
shared pool that is the isolation failure this ADR exists to prevent, and every Rust Node since
this ADR advertises the command, so the compatibility it bought is no longer worth the hole.

- `LeaseService.freeDeviceTx` starts a round for every ended ownership lease (`cleanup` not
  `false`), whatever the Node advertises. It no longer reads the Node's commands at all.
- `DeviceCleanupService` decides, in one place: a device with no Node, or whose connected Node
  does not advertise `device.cleanup`, is a failed cleanup: `CLEANUP_FAILED` → `QUARANTINED`
  with reason `cleanup failed: its Node does not run device.cleanup; upgrade the Node, then
unquarantine`. The round stays open (`cleanup_id` kept), so unquarantining sends the device
  through `CLEANUP` again, and it is only returned once an upgraded Node has cleaned it.
- A grant the client never received (`release(..., { cleanup: false })`) still skips cleanup.
- No setting turns this off. A Hub upgraded ahead of an old Node quarantines that Node's devices
  after their first lease; upgrade Nodes before or with the Hub.
- Known limit: a device now comes free when its round finishes, not inside the release. A
  dispatch pass already under way (the one `end()` starts) can have passed a higher-priority
  request while the device was still in `CLEANUP` and grant it to a request further down the
  line. The same could already happen to any device freed mid-pass; a real cleanup takes seconds
  and a pass milliseconds, so it is rare. The `cleaned` dispatch serves the line in order.
- A device in `CLEANUP` whose Node is revoked (ADR-0063), whose `node_id` names no Node, or
  that has none is quarantined by the sweep whatever its connection state, with the round left
  open and a reason that says why (`its Node <name> was revoked; restore it and let it
reconnect, then unquarantine`). Before, revoking a Node made its devices `DISCONNECTED`, which
  is never claimed, so they stayed in `CLEANUP` for good with nothing saying why. A device whose
  Node is only offline still waits in `CLEANUP` and is cleaned when the Node is back; the Node
  being offline is what the lab alert reports. A `device.cleanup` already in flight when the
  Node was revoked can still answer `ok` after the quarantine: the device then stays
  `QUARANTINED` but its round is closed, since the Node did clean it. Restoring the Node does not
  release its devices: an operator unquarantines them once it has reconnected (before, they were
  cleaned on reconnect).
- A phone first seen on a Node while another row of the same udid (another Node) owes a cleanup
  gets a round of its own on the new row (`DeviceRegistry.reconcile`), so it is cleaned before it
  is granted. Before, moving a revoked or unplugged Node's phone to another Node handed it out
  unwiped.

## Addendum, 2026-12-19: a device unplugged during its cleanup

Found by pulling cables (`docs/acceptance/2026-12-19-device-isolation-results.md`): an iPhone
unplugged during its cleanup was quarantined, though "an unplugged device stays in `CLEANUP`" above.
The Hub told an unplug from a failure by the connection state alone, and the Node reported the phone
missing 11 s after the cleanup had failed for want of it. An Android phone escaped only when its
cleanup failed after it was reported missing.

- The Node asks, after any failed or overrun round, whether the device is still there (`adb
get-state`; usbmuxd's list of USB devices, where a phone seen over Wi-Fi does not count) and then
  answers `device_unreachable`, whatever step failed. If that cannot be told, the failure stands.
- The Hub takes `device_unreachable` as nothing known: the device stays in `CLEANUP` and is tried
  again after 10 s, and a third such answer in a row quarantines it, so a phone that is listed but
  never reachable does not wait for good. Being reported missing starts the count afresh.
- Each retry opens a round with a new `cleanup_id`: the Node answers an id it has seen from its
  stored result, so the old one would repeat the failure without cleaning.
- An older Hub with this Node, or the reverse, behaves as before.

The iPhone's input runner, when it answers an empty screen size, is asked again for up to 15 s
instead of failing the cleanup at the first (four cleanups that day, one of them a quarantine; why
the phone answered so is not known). Its last answer is now in the error.

Checked with a fake `adb`, a fake iPhone and `FakeNode` on real Postgres, then on both lab phones with
this Hub and Node: a normal cleanup, and the cable pulled during one
(`docs/acceptance/2026-12-19-device-isolation-results.md`). The input runner started and gave
the screen size in each iPhone cleanup; the log does not say whether it had to be asked again, so only
the fake runner shows that.
