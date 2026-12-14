# Node protocol (v1)

How Hub and Node talk. Source of truth: `proto/node-v1/protocol.schema.json`. TypeScript types are
generated (`packages/core/src/protocol/v1.generated.ts`); Rust types live in `crates/xenon-proto`;
both are tested against `proto/node-v1/fixtures/`. Decision record: ADR-0003.

## Channels

Every channel is a WebSocket the **Node opens** to the Hub.

| Path                         | Purpose                                                          | Auth                                                    |
| ---------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------- |
| `/ws/nodes`                  | control: hello, inventory, heartbeats, commands                  | `node.hello` (enrollment token or node id + credential) |
| `/ws/nodes/media/:streamId`  | one per stream: H.264 frames out, input in                       | headers `x-xenon-node-id`, `x-xenon-node-credential`    |
| `/ws/nodes/tunnel/:tunnelId` | one per automation session: WebDriver requests in, responses out | same headers                                            |
| `/ws/nodes/net/:channelId`   | one per automation session using a private-network tunnel        | same headers                                            |
| `/ws/nodes/logs/:streamId`   | one per live device log (ADR-0029): `logs.batch` frames out      | same headers                                            |

The Hub accepts a media, tunnel, network or log connection only for an id it issued, to the Node
it issued it to.

The network channel (ADR-0025) carries binary relay frames, `[type u8][stream u32 BE][payload]`:
`1 OPEN "host:port"` (Node to Hub only), `2 OPENED`, `3 DATA` (at most 32 KiB; an empty one means
the sender has finished, a half-close), `4 ACK u32` (bytes written onward) and `5 CLOSE [reason]`.
A stream closes once both sides have finished. Each side keeps at most 256 KiB of unacknowledged
DATA per stream, and a channel has at most 256 open streams. The Node only accepts connections
from the phone and relays them; it never dials a target.

With the Hub's Node TLS listener on (ADR-0016), all five channels are served only there, over TLS
with a client certificate, and refused (403) on the main listener. The Hub pins the SHA-256 of the
certificate a Node presented at enrollment and refuses (401) any channel without a certificate,
with an expired one, or with a certificate other than that Node's pin. A pinned Node is held to its
pin on any listener. Nothing changes on the wire: `enrollment_token` is an organisation's single-use
`xne_…` token or, if the Hub sets one, the shared `XENON_NODE_TOKEN`.

## Envelope (control channel)

```json
{ "protocol_version": 1, "seq": 0, "type": "command", "payload": { … } }
```

- `protocol_version`: a receiver refuses other versions with `unsupported_version`.
- `seq`: per connection and direction, from 0, increasing; the Hub drops a frame whose `seq` is not
  above the last one (replays).
- Unknown properties are ignored, so new optional fields are compatible.

## Messages

| Type                       | Direction       | Payload                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| -------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `node.hello`               | N→H, first      | `name`, `agent_version`, `host_platform`, `supported_commands?`, and `enrollment_token` or `node_id` + `credential`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `hub.welcome`              | H→N             | `node_id`, `credential` (only on enrollment), `heartbeat_interval_ms`, `dead_after_ms`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `hub.error`                | H→N, then close | `code`: `unauthorized`, `unsupported_version`, `invalid_message`, `hello_required`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `node.inventory`           | N→H             | `devices[]`: `udid`, `platform`, `os_version`, `model?`, `manufacturer?` (ADR-0020), `name?`, `device_type?`, `ready`, `not_ready_reason?` (a code, only when not ready), `capabilities?` (ADR-0019), `audio?` (ADR-0017) — a **full snapshot**                                                                                                                                                                                                                                                                                                                                                                                                        |
| `node.heartbeat`           | N→H             | `health?` (ADR-0023, below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `command`                  | H→N             | `command_id`, `command_type`, `device_udid`, `fencing_token` (decimal string), `deadline` (RFC 3339), `params`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `command.ack`              | N→H             | `command_id`, `accepted`, `reason?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `command.result`           | N→H             | `command_id`, `status` `ok`/`error`, `result?`, `error?{code,message}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `artifact.upload_request`  | N→H             | `request_id`, `device_udid`, `session_id?`, `kind`, `content_type`, `size_bytes`, `sha256` (hex), `name?`, `media_started_at?` and `sent_at?` (a video's first frame and the send, Node clock, ADR-0037)                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `artifact.upload_complete` | N→H             | `request_id`, `artifact_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `hub.artifact`             | H→N             | `request_id`, `status` `ok`/`error`, `artifact_id?`, `state?` (`pending`/`available`/`failed`), `upload?`, `error?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `app.reinstall_request`    | N→H             | `request_id`, `device_udid`, `command_id` (the `device.cleanup` it is part of), `package_id`, `version?`, `build_number?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `session.metrics`          | N→H             | `session_id`, `device_udid`, `sent_at` (Node clock, epoch ms), `samples[]` (≤ 120: `at`, `device_cpu_pct?`, `device_mem_mb?`, `device_mem_total_mb?`, `app_cpu_pct?`, `app_mem_mb?`, `app_id?`), `final?`; sent only for a session whose `automation.start` carried `metrics` (ADR-0035); no answer                                                                                                                                                                                                                                                                                                                                                    |
| `session.crash`            | N→H             | `session_id`, `kind` (`crash`/`anr`), `process` (≤ 256), `pid?`, `at` (epoch ms, UTC), `summary` (≤ 8192 bytes, cut at a line), `source` (`logcat`/`ios_crash_report`), `artifact?` (crash report file name, ≤ 256); sent only for a session whose `automation.start` carried `evidence.crashes: true` (default false), at most 50 per session; no answer. The Hub believes it only from the device's own Node for a session holding the lease or whose lease ended within 15 minutes (an iPhone's reports follow its uploads); on an iPhone only crash reports of `bug_type` 309 and 109 are sent, `process` being the report's `bundleID` (ADR-0058) |
| `hub.app_reinstall`        | H→N             | `request_id`, `status` `ok`/`none`/`error`, `reason?`, `app?` `{app_id, size_bytes, sha256, download{url, expires_at}}`, `error?`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

`audio` (ADR-0017) is what the Node can capture from the device: `{ capture: [sources], reason? }`.
The Android Node probes it once per attach, in the background, by briefly opening each of its two
capture sources (`voice-call-downlink`, `playback`) with scrcpy; a source counts when scrcpy reports
it open. It then sends a new snapshot with the field filled. Android below 11 reports
`{ capture: [], reason: "android_below_11" }` without probing; `playback` needs Android 13; a probe
that hangs twice says `probe_hung:<source>` instead of reporting the source as missing. Absent:
not probed yet, probing turned off (`XENON_AUDIO_PROBE=0`), or an iOS device. The Hub stores and
shows nothing of it yet.

`health` (ADR-0023) is the Node's newest health sample, sent on one heartbeat after it is taken
(every 60 s by default, `XENON_HEALTH_INTERVAL_S`), so most heartbeats are `{}`:
`{ sampled_at, host?, devices?[] }`. `host`: `cpu_count`, `load_1m`, `memory_total_bytes`,
`memory_available_bytes`, `disk_total_bytes`, `disk_free_bytes` (the volume of the Node's state).
Each device (ready devices only, at most 256): `udid`, `battery?{level_percent, charging?,
powered?, temperature_c?, condition?}`, `storage?{total_bytes, free_bytes}` (the data partition),
`memory?{total_bytes, available_bytes}`, `thermal?` (Android `THERMAL_STATUS_*` as `none` …
`shutdown`), `unsupported?[]` (metrics the Node cannot read on that device at all; iOS:
`memory`, `temperature`, `thermal`), `error?` (nothing could be read). Every metric is optional.
The Hub keeps the newest values and derives a Node's `degraded` state from `host` when read.

## Commands

| `command_type`      | Params                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Fencing                                                |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `lease.grant`       | `lease_id`, `owner_type`, `owner_id`, `expires_at`, `capabilities`, optional `recording` (below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | token must be ≥ newest; becomes newest and current     |
| `lease.end`         | `lease_id`, `reason`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | token must be ≥ newest; clears current if equal        |
| `stream.open`       | `stream_id`, `max_size`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | not fenced (token `"0"`); viewing is not ownership     |
| `stream.close`      | `stream_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | not fenced                                             |
| `automation.start`  | `tunnel_id`, `platform`, optional `network` (ADR-0025; below), `session_id`, `evidence` (ADR-0026), `capture` (ADR-0034), `metrics` (`app_package` on Android, `app_bundle_id` on iOS; ADR-0035), `app_package` (Android package or iOS bundle id, stopped at the end; on iOS without it, the app in front; ADR-0013), `trace` (`traceparent`, `tracestate?`: the Hub's create span, ADR-0040), `network_profile` (Android, only to a Node listing `automation.network_profile`: applied as `device.network` before Appium starts, ADR-0049), `app` (a library build fetched before Appium starts, only to a Node listing `automation.app`; below, ADR-0060)                                                                           | token must equal the device's **current** lease        |
| `automation.stop`   | `tunnel_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | not fenced                                             |
| `device.cleanup`    | `lease_id`, `reason`, `reinstall?` (ADR-0013)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | token must be ≥ newest; becomes newest; clears current |
| `device.screenshot` | `session_id`; answers `artifact_id`, `width`, `height`, `size_bytes`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | token must equal the device's **current** lease        |
| `device.configure`  | any of `locale`, `time_zone`, `appearance`, `font_scale`, `display_density`, `time`, `location` (ADR-0024), `screen_lock` (`{pin}` or null, Android, ADR-0055), `orientation` (`portrait`, `landscape`; capability `device.orientation`; an iPhone with no running input runner is refused `no_runner`); answers `applied` and, when orientation was set, `orientation {requested, current}` (`current` is `portrait`, `landscape` or `unknown`)                                                                                                                                                                                                                                                                                       | token must equal the device's **current** lease        |
| `device.logs.open`  | `stream_id`, optional `min_level`, `process`, `contains` (ADR-0029); answers `stream_id`, `source`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | token must equal the device's **current** lease        |
| `device.logs.close` | `stream_id`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | not fenced                                             |
| `device.clipboard`  | none; answers `text`, `truncated` (at most 64 KiB)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | token must equal the device's **current** lease        |
| `device.network`    | `profile` (`Normal`, `4G`, `3G`, `Edge`, `Offline`); answers `profile`, `app_traffic` (`shaped`, `radios`, `none`), `via?` (`console`, `vpn`), `not_applied?`; a real phone through the agent's VPN for the `automation.start` `app_package` (ADR-0049). With `network.loss`: `loss_ppm` (0–500000, only with `4G`, `3G`, `Edge`), UDP loss each way; answers `loss_ppm` read back from the agent and `loss_not_applied?` when that is not the loss asked (`console`, `ios`, `not_shaped`, `not_confirmed`, or the profile's own reason). Or `airplane` (bool) alone, `network.airplane`: answers `airplane` read back, and `shaping_stopped: true` when it stopped the agent's VPN for it; an older Node: `invalid_params` (ADR-0032) | token must equal the device's **current** lease        |
| `network.capture`   | `action` (`add_mock` with `rule`, `remove_mock` with `id`, `clear_mocks`, `get_mocks`, `get_requests`, `export_har`, `list_since` with `since`, `limit`, `get_entry` with `id`); answers `value` (ADR-0034; `list_since` `{seq, dropped, more, log}`, `get_entry` `{entry}`, null when gone)                                                                                                                                                                                                                                                                                                                                                                                                                                           | token must equal the device's **current** lease        |
| `recording.start`   | `lease_id`, `owner_id`, `recording` (below; ADR-0048); answers `state` (`started`, `already_recording`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | token must equal the device's **current** lease        |
| `recording.stop`    | `lease_id`; answers `state` (`stopped`, `not_recording`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | token must equal the device's **current** lease        |

`automation.start` answers `{ tunnel_id, appium_port, network?, capture?, app? }`
(`AutomationStartResult`). A start goes live only if its lease is still current once Appium and
its tunnel are up (else the Node stops Appium and answers `lease_not_current`) and no
`automation.stop` for its tunnel, `device.cleanup` or disconnect stopped the device meanwhile
(else `automation_failed`). A `tunnel_id` that already has a session or start on the Node is
refused `invalid_params`, and the first session is left running. `network` is there only when the start carried `network_profile`:
`device.network`'s answer for that profile, applied after the Node noted the session's
`app_package` and before Appium started, so the app's first traffic is already shaped (ADR-0049,
amended 2026-12-01). A profile the Node refuses fails the start with `network_profile_failed`
(message `<device.network code>: <message>`) and starts no Appium; a start that fails after
applying it takes it back. The Hub sends it only where the app cannot be installed during the
create (no `appium:app`, no `appium:fullReset`), and asks `device.network` again after the
start when the answer is `not_applied` `app_not_installed`. A stop that ended a session takes
the device before it answers, so the next start's profile waits for the old VPN's teardown.
With `network_loss_ppm` (to a Node that lists `network.loss`) the profile carries that UDP loss,
answered in `network.loss_ppm` / `network.loss_not_applied` as `device.network` answers it.
`capture` is there only when the start carried `capture`: `{ ca: installed | not_installed,
reason? }` says whether the Node put its capture CA in the device's system trust store before
Appium started (ADR-0034 amendment: an Android emulator below API 34 with root reachable without
restarting adbd; `reason` is `real_device`, `user_ca`, `android_14_or_later`, `no_root` or
`install_failed`; the Node answers `user_ca` only to a Hub that sends `capture.user_ca: true` on
`automation.start`, and it means a real phone set up with `xenon-node android-capture-setup` for
this CA, not verified). The capture runs either way; a Hub reads an answer without it (an older Node)
as not installed. An emulator the Node probed able at attach lists the device capability
`network.capture.ca` in its inventory.

`network` on `automation.start` (ADR-0025): `{ channel_id, hosts, ports, proxy }`. The Hub sends it
only to a Node that lists `network.tunnel` in `supported_commands`. On iOS (amendment 2026-12-15)
it takes no `ports` and needs `proxy: true`; otherwise the Node refuses the start
`invalid_params`. `network.tunnel` is also a device capability in `node.inventory`, listed by a
real iPhone exactly when it lists `network.capture` (set up with `xenon-node ios-capture-setup`)
and the Node has `XENON_IOS_CAPTURE_PRIVATE` on: the phone's existing proxy port then carries the
tunnel. The Hub asks for it when choosing an iPhone for a tunnel session; Android devices do not
list it (the Node's command is enough there).

`app` on `automation.start` (ADR-0060): `{ app_id, platform, package_id, size_bytes, sha256,
download { url, expires_at } }`, as `app.install`'s params. The Node fetches the build, checks its
size and SHA-256, keeps it until the session stops and answers its local path in
`AutomationStartResult.app`: `{ path }`. A fetch or check that fails fails the start with
`app.install`'s codes and starts no Appium. The Hub sends it only to a Node that lists
`automation.app` in `supported_commands`; an older Node ignores it. `automation.app` is also a
device capability in `node.inventory`, on each device the Node can do this for (Android, a real
iPhone; a simulator only with the install opt-in, `XENON_SIMULATOR_APP_INSTALL=1`): the Hub asks
for it when choosing a device, so a session naming a library app waits for one that has it.

`recording` on `lease.grant` (ADR-0018): `{ max_size, max_bytes, max_seconds, bit_rate? }`, with
`bit_rate` in bits per second for an Android recording's encoder (250 000 to 20 000 000; a Node
given none uses 2 000 000; an iPhone's recording joins the lease's held capture and ignores it;
an older Node ignores it). Present means
"record this lease and upload the result as a `video` artifact of session `owner_id`". The Hub
sends it only to a Node whose `supported_commands` lists `session.recording` (a capability name,
not a command type); an older Node ignores the parameter. The Node stops recording at `lease.end`,
before it acts on `device.cleanup`, before it answers a newer `lease.grant`, and at either limit.

`recording.start` and `recording.stop` (ADR-0048) record mid-lease. `recording.start` carries
`lease_id`, `owner_id` (the session) and `recording` as on `lease.grant`; it answers
`{ state: "started" }` only once the capture runs, or `{ state: "already_recording" }` when that
lease is being recorded (nothing changes). It is refused `unsupported` for a device the Node cannot
record, and `capture_failed` when the capture does not start (within 25 s). An iPhone's capture
takes seconds to come up; a start answered before then let a stop end the take empty.
`recording.stop` carries `lease_id` and answers `{ state: "stopped" }` or
`{ state: "not_recording" }`; the parts are uploaded as for a recording asked for at the grant.
Both carry the token of the device's **current** lease and never move it; the Hub sends them only to
a Node that lists them in `supported_commands`. Each take started mid-lease has its own upload
`request_id` (`recording:{lease_id}:{segment}:{part}`, the segment being the starting command's id),
so a second take of one lease never reuses the first's. `lease.end`, cleanup and a newer grant still
stop any recording.

## Node rules (every Node implementation must)

1. **Ack fast.** Decide and send `command.ack` immediately; send `command.result` when done.
2. **Refuse** with a reason: `stale_fencing_token`, `deadline_passed`, `invalid_deadline`,
   `unknown_device` (grant / stream / automation / cleanup on a device that is not attached and ready),
   `lease_not_current` (automation and app commands), `node_storage_error`.
3. **Persist the newest token** per device before acknowledging a lease command, so a restart cannot
   accept a superseded lease. A command whose token cannot be stored is refused
   `node_storage_error` and leaves the device's current lease as it was (the newest token is kept
   and stored again with the next lease command).
4. **Run a `command_id` once.** A repeated id gets the stored ack and result again (last 1000 kept).
   A copy that arrives while the first is still running (a retry after a reconnect) is acknowledged
   and answered with the first run's result when it ends, on the connection it came in on.
5. **Inventory is a snapshot.** Send it after `hub.welcome` and whenever it changes; a device missing
   from a snapshot is disconnected.
6. **Heartbeat** every `heartbeat_interval_ms`; the Hub drops a Node silent for `dead_after_ms`.
7. **Reconnect** forever with jittered exponential backoff (0.5 s → 30 s). Stop all streams and
   Appium sessions when the control connection drops: the Hub has forgotten them.
8. **Input fencing.** Apply a media `input` only when its `fencing_token` is the device's current
   lease token.
9. **Cleanup** (`device.cleanup`) stops the device's Appium sessions, uninstalls apps installed
   since the device's baseline, clears the data of the rest (Android), returns to the home screen and
   removes port forwards, except a live viewer stream's. Result `ok` with
   `{ steps[], uninstalled[], cleared[] }`, or `error` `device_unreachable`, `cleanup_failed`,
   `cleanup_timeout`, `cleanup_tool_missing`. Finish before the deadline so the Hub gets an answer.
   Only when the command's params carry `reinstall: true` may the Node send
   `app.reinstall_request` during the cleanup ("Reinstall during cleanup" below): a Hub that does
   not know the message closes the connection.
10. **App commands** (`app.install`, `app.uninstall`, `app.launch`, `app.terminate`, XEN-111) run
    only under the device's current lease and never move its token. Re-check the package id
    (`[A-Za-z0-9._-]`, an Android package or iOS bundle id). Install fetches `download.url` (a bearer
    secret: never log it, strip it from errors), refuses more than `size_bytes`, checks size and
    `sha256`, installs (`adb install -r`, `ideviceinstaller install`) and deletes the file. Uninstall
    never touches the farm's own helpers (`dev.xenon.*`, `io.appium.*`, WDA, `XENON_CLEANUP_KEEP`)
    and answers `{uninstalled: false}` for an app that is not there. App commands, the grant's
    baseline listing and cleanup take one lock per device, and app commands check the lease again
    under it: an install still running when its lease ends lands before cleanup lists the apps (and
    is removed), and one that was waiting does not start. Errors: `invalid_params`,
    `platform_mismatch`, `download_failed`, `checksum_mismatch`, `install_failed`,
    `uninstall_failed`, `not_installed`, `not_launchable`, `protected_app`, `lease_not_current`,
    `tool_missing`, `unsupported` (iOS launch and terminate: `idevicedebug` needs a developer disk
    image and does not work from iOS 17, `devicectl` drops the capture device per ADR-0006),
    `wrong_target` (an IPA sent to a simulator), `invalid_app` (a zipped `.app` that fails the
    entry checks), `protected_app` (a farm app, also on install), `baseline_unknown` (no baseline
    recorded yet), `baseline_app` (a simulator app
    that was there at the grant). On an iOS simulator (ADR-0039), only with
    `XENON_SIMULATOR_APP_INSTALL=1`, the binary is a zipped `.app` built for it. The Node never hands
    it to an extractor: it checks the central directory and that the local entries cover the file
    exactly. It unpacks it itself (a CRC-checked inflater, fixed file modes, no link with `..` or an
    absolute target, the declared size enforced while writing), checks the bundle, runs
    `simctl install` and deletes the directory. Uninstall, launch and terminate go through `simctl`
    there.

## Hub rules

- A `lease.grant` that is refused or unanswered releases the lease; the next lease's larger token
  fences out any grant the Node may have applied anyway (`outcomeUnknown` errors are never retried
  under a new `command_id`).
- Error classes reported to callers: `node_offline`, `rejected`, `failed`, `not_acknowledged`,
  `timeout`, `node_disconnected`. Only `failed` counts against the device (quarantine).

## Artifact uploads

How a Node stores a file it produced (screenshot, recording, log) in the Hub's object storage
(ADR-0012). Nodes hold no REST credential, so the request rides the control channel; the bytes go
straight to the object store, never through the Hub.

1. The Node sends `artifact.upload_request` with the exact size, the hex SHA-256 and a
   `request_id` of its own. The device must be attached to this Node; a `session_id` must name a v1
   session that ran on that device (its lease may have ended). The artifact belongs to the Node's
   organisation.
2. The Hub answers `hub.artifact` with `artifact_id`, `state: "pending"` and `upload`: `url`,
   `method: "PUT"`, `headers` and `expires_at` (15 min by default). The Node PUTs the file to `url`
   with exactly those headers (`content-type`, `x-amz-checksum-sha256`,
   `x-amz-server-side-encryption`) and a `Content-Length` equal to `size_bytes`; all of them are
   signed, so the store refuses any other size, content or an unencrypted write. The URL is a
   bearer secret until it expires: never log it.
3. After a `2xx`, the Node sends `artifact.upload_complete`. The Hub checks the stored object
   (size, checksum, encryption) and answers `hub.artifact` with `state: "available"`, or an error.
   A command that produced the file returns the `artifact_id` in its `command.result`.

A repeated `request_id` returns the same artifact (and a fresh URL while pending); reusing it for
different content is `invalid_request`. Completion is idempotent. Errors (`error.code`):
`storage_unavailable` (no storage configured), `unknown_device`, `unknown_session`,
`manual_not_kept` (an unkept or purged manual session, ADR-0059; screenshots, device logs and
captures are not retried after it, but the Rust Node's recording spool does not count it as
permanent, so a recording part stays spooled and is offered again at the next reconnect or finished
recording until the spool's one-day limit drops it; each try is refused the same), `too_large`
(above `XENON_ARTIFACT_MAX_BYTES`, 2 GiB by default), `invalid_request`, `unknown_artifact`,
`not_uploaded` (complete before the object exists; PUT and complete again),
`verification_failed` (the object was deleted; start over with a new `request_id`), `busy` (more
than 16 requests in flight on the connection), `internal`.

Built: the Hub side, the test Node (`FakeNode`) and the Rust Node's uploader
(`crates/xenon-node/src/artifacts.rs`: at most 8 uploads at once, the same `request_id` retried
after a reconnect). Nothing on the Rust Node produces an artifact yet (first: XEN-053, XEN-113).

## Reinstall during cleanup

On an iPhone the data of an app that is not development-signed can only be cleared by
uninstalling it and installing the same build again (ADR-0013). The build comes from the Hub's app
library:

1. The Hub sets `reinstall: true` in the `device.cleanup` params when it answers these requests
   (app library and artifact storage configured, `XENON_CLEANUP_REINSTALL` not `0`).
2. While it carries out that command, the Node sends `app.reinstall_request` for one installed app:
   its bundle id, `CFBundleShortVersionString` and `CFBundleVersion`, and the cleanup's `command_id`.
3. The Hub answers `hub.app_reinstall`:
   - `ok` with `app`: the newest build in the **device's** organisation with exactly that id,
     version and build number, which the device can install now (its provisioning profile is not
     expired and lists the device). `download.url` is a signed GET, a bearer secret, valid for
     `XENON_ARTIFACT_DOWNLOAD_TTL_S`.
   - `none` with `reason`: no such build. The app keeps its data.
   - `error`: `unknown_device` (not this Node's device), `not_cleaning` (the device is not in
     `CLEANUP` for that `command_id`), `storage_unavailable`, `busy`, `internal`.
4. The Node fetches the file and checks its size and SHA-256 **before** it uninstalls the app, then
   installs it. An app it has uninstalled and cannot install again fails the cleanup; the Node
   keeps a record and puts the app back at the next cleanup before anything else.

## Media channel

Node → Hub: first a text frame `{"type":"stream.meta","codec":"h264","width":…,"height":…}`, then
binary frames: flags byte (bit 0 config, bit 1 keyframe), 8-byte big-endian pts in µs, H.264 Annex
B access unit. Config is sent when it changes (start, rotation, encoder restart). `stream.meta` is
sent again with the new size when the picture's size changes (a rotation), before that size's
config.

Hub → Node: text `{"type":"input","fencing_token":"…","event":{…}}` with `event` one of
`{kind:"touch", action:"down"|"move"|"up", x, y}` (stream pixels), `{kind:"key", keycode}` (Android
key codes; the iOS Node maps 3 → Home, 187 → app switcher), `{kind:"text", text}`; and, for a
device that lists `screen.scroll` or `screen.paste` (Android), `{kind:"scroll", x, y, dx, dy}`
(wheel notches, right and up positive, at most 16 each way) and `{kind:"paste", text}` (at most
5,000 characters; the Node records the device first and clears its clipboard at cleanup). And, to a Node
that lists `stream.keyframe` in `supported_commands`, `{"type":"stream.keyframe"}`: restart the
encoder for a fresh config and keyframe (Android: scrcpy `RESET_VIDEO`), for a viewer that joined
after the Hub's cache dropped an overlong group. It needs no lease; the Hub sends it at most every
3 s per stream and the Node honours one every 2 s, ignoring it on iOS.

## Log channel

An Android Node clears the phone's log buffer when it grants a lease and reads the buffer back
(at most 1000 lines) only for views under that lease; any other view, and every iPhone view,
starts from now. A re-sent `device.clipboard` is answered `not_kept`, never with the text.

Node → Hub only (ADR-0029): text frames `{"type":"logs.batch","records":[…],"dropped":N}`, oldest
record first, at most 1000 records a frame; a record is `{ts, level, tag, pid, process?, message}`
with `ts` in Unix ms and `level` one of `V D I W E F`. `dropped` (omitted when 0) counts records
left out since the previous frame. The Node closes the channel when the reader ends, on
`device.logs.close`, when the view's lease ends or a newer one is granted, on cleanup and when the
control connection drops; the Hub closes it to end the view.

## Tunnel channel

Hub → Node: `{"type":"http.request","id":N,"method":"GET"|"POST"|"DELETE","path":"/session/…","body":"…"}`.
Node → Hub: `{"type":"http.response","id":N,"status":200,"body":"…"}`. Requests may be concurrent and
answered out of order. The Node forwards only `/session…` and `/status` to its local Appium and
answers anything else with `403`; `502` when Appium does not answer. A request with
`"evidence": false` is one the Hub makes for itself (self-healing, ADR-0031): the Node takes no
failure screenshot for it and counts it against no budget. Absent means true; an older Node
ignores it.

A request may also carry `"trace": {"traceparent": "…", "tracestate": "…"}`, the W3C trace context
of the Hub's span for that command (ADR-0040): a Node exporting spans parents its own span for the
request to it, else to the session's start. `automation.start` carries the same object for the
Hub's span of the session's create. Ids and sampling flags, plus the test client's own `tracestate`
relayed as opaque vendor text; at most 256 and 512 characters;
the Hub sends it only to Nodes, never to a client, and only when it has a valid context. Both are
optional and an older Node ignores them.

## Versioning

- Additive changes (new optional fields, new message types a receiver may ignore) stay v1.
- A Hub that does not know a Node-sent message type closes the connection with `invalid_message`,
  so a Node sends `artifact.*` messages only to a Hub that stores artifacts (they ship together).
- A Node that does not know a `command_type` cannot parse the command and ignores it; the Hub sees
  `not_acknowledged`. So the Hub only sends command types a Node supports: a Node lists them in
  `node.hello` `supported_commands` (plain strings), stored as `nodes.supported_commands`; a Node
  that lists none runs the original six. `NodeGateway.sendCommand` refuses any other type up front
  (`rejected`).
- A breaking change is v2: the Hub serves both during migration and negotiates by
  `protocol_version` in `node.hello`.
- Every change: schema → `proto:gen` → Rust types → a fixture → both test suites.
