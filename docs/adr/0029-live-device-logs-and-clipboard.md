# ADR-0029: Live device logs and clipboard reads, bound to the session's lease

Status: accepted, 2026-11-26; amended 2026-12-05 (paste, iPhone read)

## Context

The Xenon plugin (2.39) shows a device's log live while someone works on it (Android logcat; iOS
through `go-ios ostrace`, filtered at the source because the unfiltered stream runs at thousands
of lines a second) and reads the device's clipboard from the control page (Android through Appium
Settings, iOS through WebDriverAgent). The Hub already keeps each Appium session's device log as a
`device_log` artifact at the session's end (ADR-0026), but nobody can see it while the session
runs, and nothing reads the clipboard.

What shapes the design:

- Device logs and clipboards carry what the app under test handles: tokens, deep links, personal
  data, one-time codes, passwords. The plugin re-checks device ownership when a log viewer
  connects for that reason.
- The device's log buffer outlives leases: lines written before a lease began may be another
  tenant's.
- An iPhone's syslog runs at about 1 MB/s unfiltered (measured, iOS 27). The control channel
  carries commands and heartbeats and must never queue behind a log.
- Android 10 and later give the clipboard only to the default input method (or the app in front).
  iOS gives it only to the app in front; WebDriverAgent can read it only by coming to the front,
  which takes the screen from the app under test.
- The Rust Node reads the iPhone's syslog over lockdown (`idevicesyslog`, ADR-0026), never
  `devicectl` (ADR-0006). Two readers of one phone's syslog run side by side (checked on an
  iPhone, iOS 27), so a live view does not need the session's `device_log` capture.

## Decision

**Commands and a channel.** `device.logs.open` (`stream_id`, optional `min_level`, `process`,
`contains`) makes the Node start a reader (`adb logcat -v threadtime -v year -v UTC`,
or `idevicesyslog`), parse and filter each line, and send what passes over a log channel it opens,
`/ws/nodes/logs/:streamId`, authenticated like the media channel and admitted by
`admitNodeChannel` (mutual TLS when on, ADR-0016). Frames are `logs.batch` text frames of records
`{ts, level, tag, pid, process?, message}`; levels use Android's letters (iOS Notice and Info are
`I`, Fault and worse `F`). `device.logs.close` stops one. `device.clipboard` answers
`{text, truncated}`. Each is a device capability (`device.logs.open`, `device.clipboard`,
ADR-0019); the clipboard is offered only on Android with the Appium Settings APK.

**Bound to the lease.** `device.logs.open` and `device.clipboard` carry the session's lease token
and the Node refuses any other (`needs_current_lease`). The Node ends a device's live logs when a
newer lease is granted, when their lease ends or the device is cleaned, and when the Hub
connection drops. Earlier leases' lines are kept out without comparing clocks (the phone's, the
Node's and the Hub's may all differ, and a session may set the phone's): when the Node grants a
lease on an Android phone it clears the phone's log buffer (`logcat -c`), and only views under
that lease read the buffer back (up to 1000 lines). If the clear fails, or the view is under
another token, the view starts at the newest line. iOS reads from now (the syslog relay has no
history). The session's `device_log` artifact starts at `automation.start`, after the clear.

**Filters on the Node, limits everywhere.** Level, process (an Android package with its `:name`
processes, looked up by pid; an iOS process name, also passed to `idevicesyslog -p`) and text are
applied on the Node, so a quiet filter costs nothing upstream. The Node sends at most 2000 records
a second (400 every 200 ms), queues at most 4000, and counts what it drops in `dropped`, which the
viewer is shown. Messages are cut at 8 KiB. A device has at most four live logs, a session three.

**One route per action, through the ordinary auth.** `GET /xenon/api/v1/sessions/:id/clipboard`
and `GET /xenon/api/v1/sessions/:id/device-log/live` (`?level=&process=&contains=`). The live log
is a streamed response (`application/x-ndjson`: `status`, `records`, `ping`, `ended` events), not a
WebSocket: it goes through the same credential resolution, `requirePermission('devices:control')`,
isolation matrix and route inventory as every v1 route, the dashboard reads it with `fetch`
carrying its key header or cookie, and no stream token or share link can reach it. Both need the
session's creator (or a role that acts on others' sessions) and the session's lease. The Hub
re-checks a view every 2 s (lease still the session's on that device with that token, credential
still resolves with `devices:control`) and ends it otherwise, telling the viewer why; it ends a
viewer more than 4 MB behind.

**Nothing kept.** Log lines and clipboard text are never stored, logged, audited or written to the
session timeline. The Node remembers command results to answer a re-sent command; for a clipboard
read it remembers a `not_kept` error instead of the text, so a re-sent read must be read again. The audit trail records `session.device_log_view` (level and process filter,
never the text filter) and `session.clipboard_read` (length and whether it was cut), success or
failure.

That holds for the Node's own logging at any `RUST_LOG`: the WebSocket library (which would write
every frame at trace level) and the `idevice` library (which writes an iPhone's messages at debug)
are held at `info` by the log layer (`telemetry.rs`, `tests/payload_log.rs`).

**Android clipboard.** Appium Settings' input method is made the default for one broadcast
(`io.appium.settings.clipboard.get`), under the device lock, and the one before is put back on
every path (and disabled again if it was not enabled). Cleanup also restores
`default_input_method` from the grant. While an Appium session runs on the device the read is
refused as `busy`: its own keyboard handling would fight the switch, and it can read the clipboard
itself (`mobile: getClipboard`).

## Consequences

- A session's creator can watch its device's log and read its clipboard from the remote-control
  page or the API, for as long as the session holds the device, and no longer.
- iOS clipboard reads were not offered at first. See the amendment below.
- iOS records carry the time the Node read the line: the syslog relay gives the phone's local time
  to the second with no year. Debug-level iOS messages are not in the syslog relay (the plugin's
  os_trace source has them); nor are crash reports or sysdiagnose (DBG-006 stays partial).
- Viewers get no history beyond the lease's Android buffer; the whole session's log is still the
  `device_log` artifact (ADR-0026). Clearing the buffer at every grant also drops what an Android
  phone logged between leases, which no lease owns.
- The dashboard shows the live log and the clipboard on Remote control only; an Appium session's
  live log is reachable through the API by its Xenon session id, not yet from the session page.
- There is no route that writes the clipboard (CTRL-014 is a read). Text can be pasted from
  Remote control: see the amendment below.
- Live views are per Hub process, like stream viewers: a second Hub does not see the first's.

## Amendment: paste (2026-12-05)

Typing sends one key event per character, which cannot carry most scripts or emoji. Remote control
now pastes: the browser's paste event gives the text (no clipboard permission), it travels as a
stream input event (`{kind: "paste", text}`, at most 5,000 characters, refused rather than cut when
longer), so it needs the same lease as any touch, and the Node sends scrcpy's `SET_CLIPBOARD` with
the paste flag. The text is never stored, logged or audited. Android only (`screen.paste`).

**What Ctrl+V pastes next is overwritten.** Before the bytes leave the Node, the device is written
down in `<state>.pasted.json` (the device only, never the text); when that cannot be written,
nothing is pasted. Cleanup, after stopping the app in front, writes a single space over the
clipboard through a control-only scrcpy session (no video, no wake, no setting changed) and reads
it back, because the server acknowledges a write whether or not it worked. Anything else read back
fails the round, and the device is quarantined with the record kept. A space and not an empty
string: on a Galaxy S9+ an empty write read back empty while the paste key still inserted the old
text.

**Limit: clipboard history is not cleared.** A keyboard that keeps its own history (the Samsung
keyboard does) still lists every pasted text, and the next user of the phone can open it. Nothing
here can clear that history, so do not paste secrets into a shared phone. What the app under test
saved of a text goes only with that app's data. (Copying on the phone without a paste was not
cleared either until the 2026-12-19 amendment below.)

## Amendment: iPhone read (2026-12-05)

The context above says iOS gives the clipboard only to the app in front. That holds for apps, not
for a host: CoreDevice's `com.apple.coredevice.pasteboardservice` reads and writes it over the same
tunnel the Node already uses for instruments (spike S10, `spikes/ios-pasteboard-conditions`). The
Node therefore answers `device.clipboard` for an iPhone (`ios_pasteboard.rs`): iOS 17.4 or later
(CoreDeviceProxy), on a Node with an iOS runner configured (which implies Developer Mode). The app
in front stays in front, and a running Appium session does not refuse it.

**Emptied at the grant.** The clipboard survives from one lease to the next, so a plain read would
hand a user what the one before copied. At every grant the Node writes empty text and reads it
back (the `idevice` crate does not look at the phone's answer to a write and parses any reply as a
snapshot, so the reply must carry the pasteboard's change count and the written empty text), once
the phone has settled from its held capture, and it reads the clipboard only under the
token it emptied it for. A read arriving meanwhile waits. If the clear fails, or the Node restarted
since the grant, that lease's reads fail (`clipboard_failed`): fail closed, as for Android's log
buffer. A grant repeated for the same lease does not empty it again. Cleanup does nothing more: the
next grant empties it.

**Not logged.** The crate logs every XPC message it decodes at debug level, which for a read is
the clipboard. The thread a pasteboard call runs on has no log subscriber, whatever `RUST_LOG`
says (`tests/pasteboard_log.rs`).

**Limits.** Whether an app's own paste also comes up empty after the clear was not checked: the
read-back goes through the same service. A phone signed in to an Apple ID with Universal Clipboard
can receive what that account copies on another machine during a lease; keep lab phones out of
personal accounts. Whether the service needs a developer disk image mounted was not checked. go-ios
reports that a wedged pasteboard daemon is recovered only by restarting the phone; each call is cut
off after 15 s. An Appium test's own clipboard access is untouched. There is still no iPhone
paste.

**Android was unchanged here:** text copied on an Android phone, as opposed to pasted from Remote
control, was still not cleared between leases. The next amendment changes that.

## Amendment: every Android cleanup clears the clipboard (2026-12-19)

The isolation test on real phones (`docs/acceptance/2026-12-19-device-isolation-results.md`) found
that text one user's test copied through Appium was there for the next user, in every round that
checked. Nothing tells the Node that a test or an app copied text, so a record of who pasted can
never cover it. Every Android cleanup now does what it did only after a paste: it writes a single
space over the clipboard and reads it back. `<state>.pasted.json` is gone, and a left-over file is
ignored.

- A failure is tried once more and then fails the round, which quarantines the device, as before
  for a pasted text.
- **A locked device is the one exception.** Android answers no clipboard read while the device is
  locked with a PIN, but it takes the write: an Android 13 emulator, overwritten while locked, held
  only the space once unlocked. When the read goes unanswered and `dumpsys trust` says the device is
  locked, the step is done with the detail `not read back: the device is locked`. Failing instead
  would quarantine every PIN-locked phone after every lease. A phone that is not locked must read
  back.
- It costs about a second a cleanup. `XENON_CLEANUP_KEEP` does not cover it: what the phone's owner
  had copied is gone too.
- A keyboard's own clipboard history is still not cleared.

Checked on a Galaxy S9+ (Android 10): text set by one Appium session was gone for the next after this
cleanup, which also ran beside an open scrcpy stream. The locked case was checked on an emulator only.

## Verified

On a Galaxy S9+ (Android 10) and an iPhone (iOS 27) through a local Hub and the Rust Node: both
phones streamed (130 and 732 lines in about 7 s, none dropped), level and process filters held on
each, ending the session ended the view and stopped both readers, the Android clipboard read
returned text copied on the phone (8 characters; an empty clipboard answered empty) and the keyboard
was the Samsung one again afterwards, the iPhone's read answered 501. Not verified: the iPhone's
panel in the dashboard (its log was followed through the API only). The dashboard panel was viewed
in light and dark themes. The clear at grant was run on the Galaxy: its buffer went from 1374 lines
to 8, and the view read back only lines written after the grant.

iPhone read: measured in spike S10 on an iPhone18,2 (iOS 27.2.1): text Safari copied was read back
exactly, and written text pasted into Safari. Not run: a native app, older iOS, or a locked phone, so whether the clear at
the grant succeeds on a locked iPhone (and with it the lease's reads) is not known. The stricter
read-back and the silent thread were run on the same iPhone with the Node's pasteboard code
(2026-12-06): clearing passed twice in a row, written text read back exactly, and no decoded
message was logged at trace level.
