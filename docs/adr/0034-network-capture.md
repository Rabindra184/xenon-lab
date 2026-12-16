# ADR-0034: Network capture on the Node (XEN-136)

Status: accepted, 2026-11-27

## Context

The Xenon plugin's `xe:interceptor` records an Appium session's HTTP(S) traffic as a HAR, mocks
requests and rewrites them. The Hub refused it (ADR-0027).

**How the plugin does it:**

- an `http-mitm-proxy` runs on the machine the phone is plugged into, bound to every interface;
- the phone's global `http_proxy` points at it through `adb reverse`;
- **every** `CONNECT` is decrypted with a CA of its own;
- traffic leaves for the internet from that machine;
- nothing is redacted;
- on a real phone the CA is only copied to the SD card, so in practice HTTPS is read only on
  rooted emulators and in apps that trust a user CA.

**Measured here (ADR-0025):**

- Android's proxy setting is phone-wide: update checks and Safe Browsing go through it too.
- The phones include personal ones.

**Decided with the user, 2026-11-27.** Capture runs on the Node, and traffic leaves from the
Node's machine behind address guards. A session that has a private-network tunnel sends its
traffic through the tunnel instead. Not chosen: capture through the tunnel only, or on the phone.

## Decision

### Asking for it

**The capability.** pluginCompat reads both of the plugin's forms into `xenon:networkCapture`:

- the object form `xe:interceptor: { enabled, captureBodies, bufferSize, mocks, includeHosts,
excludeHosts }`;
- the flat `interceptor_enabled` / `interceptorBufferSize` / `…IncludeHosts` / `…ExcludeHosts`
  keys, which carry no mocks.

`enabled: false` asks for nothing. A bare `xe:interceptor: true` turns it on, which the plugin
ignores.

**Checked at intake** (`automation/networkCapture.ts`):

- mocks: at most 100 rules;
- host lists: at most 100 patterns each;
- `bufferSize`: 1 to 5000, default 1000.

**Refused:**

- on an iOS simulator, and on an iPhone that does not list `network.capture` (not set up, or the
  Node's iOS capture is off); see the iPhone amendment;
- together with the `Offline` network profile: the proxy reaches the internet over USB with the
  radios off, so the session would not be offline. `setNetworkProfile Offline` is refused while
  capturing, too;
- on a Node that does not list `network.capture`, rather than run the session uncaptured.

A capturing session is matched only to a device with the `network.capture` capability (Android,
and an iPhone that is set up; see the iPhone amendment).
Starting a capture is audited (`session.network_capture`).

### On the Node: `capture.rs`

**The phone.** It is pointed at the Node exactly as for a private-network tunnel:

- `adb reverse` of the device port, and `http_proxy=127.0.0.1:<device port>`;
- recorded first in the tunnel's `net.json`, and put back by the same restore at the session's
  end, at Node start and at cleanup.

Capture replaces the tunnel's plain proxy listener with its own. The listener binds `127.0.0.1`
only.

**HTTP.** HTTP is served and forwarded with `hyper` (HTTP/1.1 on both sides; no HTTP parsing of our
own). Bodies stream; the capture keeps a copy of at most `bodyLimit` (256 KiB) of each.

**Plain HTTP** is captured whole.

**HTTPS.**

- A `CONNECT` to a host that is not passed through is answered `200`.
- The phone's TLS is then terminated with a certificate for that host, signed by the **Node's own
  capture CA** and offering ALPN `http/1.1` only.
- The CA is ECDSA P-256, made once and kept 0600 beside the Node's state.
- The upstream is a new TLS connection that verifies the real certificate against the OS roots.
  A host whose real certificate does not verify is never re-signed: the phone gets `502`, and the
  capture records why.

**Pass-through.**

- A phone that refuses our certificate (a pinned app, or one that does not trust the CA) is
  recorded as `not_decrypted`: once, or once per connection it opened in parallel before the
  host was marked pass-through.
- That host is passed through untouched (raw TCP) for the rest of the session, so other apps keep
  working.
- With `includeHosts`, every other host is passed through from the start.
- Pass-through traffic is recorded as one `CONNECT` entry per connection: host, bytes, duration.
  It is recorded when the connection opens and completed when it closes, so one still open when
  the capture is read (a browser's keep-alive at the session's end) is there, marked open.
- **In the HAR (2026-11-27).** Failed exchanges are left out as the plugin does, with one
  exception: the `not_decrypted` refusal stays, as a `CONNECT` with status `0`,
  `_passthrough: true`, `_failure: "not_decrypted"` and the reason as `comment`. Every
  pass-through entry says so in `comment`. Before this, a session whose phone trusted no capture
  certificate (Samsung Internet upgrading even `http://` pages to HTTPS, on a Galaxy S9) uploaded
  a HAR with no entries at all, while `getRequests` had listed every host.

**Where traffic leaves.**

- **Directly from the Node**, to the address actually connected to, which is checked first. The
  checks are the Hub's webhook guard (`webhooks/v1/outbound.ts`) ported, so the two agree:
  - always refused: loopback, link-local and metadata (169.254.0.0/16, 100.100.100.200,
    fd00:ec2::254), unspecified, multicast;
  - also refused: private ranges (10/8, 172.16/12, 192.168/16, 100.64/10, 198.18/15, fc00::/7);
  - IPv4-mapped IPv6 is checked as the IPv4 address it carries.

  A refused host gets `502` and an entry `refused_address`. A host the phone reaches today on the
  lab's Wi-Fi is refused under capture, by design.

- **Through the tunnel**, when the session has one: to the hosts on its allow list, as before.
  The tunnel's relay accepts any byte stream for this.

**Mocks and rewrites** use the plugin's rules:

- a rule is `match { url, method }` with `respondWith`, `rewriteRequest` or `rewriteResponse`;
- in a URL, `*` matches within a path segment and `**` across segments;
- the newest matching rule wins.

**Entries.**

- What is recorded: method, URL, status, headers, the capped bodies, sizes, timings, and `mocked`,
  `modified`, `failure`.
- Redacted: the values of `Authorization`, `Proxy-Authorization`, `Cookie` and `Set-Cookie`, at
  capture, so no output ever has them.
- The buffer is bounded (FIFO).

**At the session's end** the Node uploads the HAR 1.2 as a `network_capture` artifact of the
session (ADR-0012). Without artifact storage it is not kept; a session's
`xenon: exportHar` still answers while it runs.

**Mid-session**, `network.capture` (lease-bound) answers the plugin's scripts: `addMock`,
`removeMock`, `clearMocks`, `getMocks`, `getRequests` and `exportHar`. `getRequests` and
`exportHar` answer the newest entries that fit in 900 KiB (the answer budget: the Hub refuses a
`/ws/nodes` message over 1 MiB by closing the Node's connection), bodies first dropped; the artifact has
everything. The timeline keeps neither their arguments nor their answers.

### Reading captures

A capture shows what the app under test sent and received, and the hostnames other apps on the
phone reached during the session. On an emulator with the CA in its system trust store (the
amendment below) it holds more: the decrypted traffic, bodies included, of every app that trusts
the system store (Chrome, apps without a `network_security_config`), except the Google and
Android system endpoints the amendment passes through. A `network_capture` artifact is listed and downloaded only with
`devices:control` (engineers and up): never by a viewer, nor through a share link.
The dashboard shows a session's capture in its evidence ("Network traffic"), read through
`GET /xenon/api/v1/artifacts/:id/har`, which streams the HAR through the Hub under the same rule
(ADR-0012); it is parsed in the browser and never stored again.

**Live view** (DBG-009, XEN-136, 2026-11-29). While the session runs, the panel follows the
capture on the session's Node. `GET /xenon/api/v1/sessions/:id/network/requests?since=&limit=`
asks the Node (`network.capture` `list_since`) for the entries recorded or changed after a
cursor, as HAR entries without bodies (with `_id` and `_open`), oldest change first; the answer's
`seq` is the next cursor. Every entry carries a change sequence bumped when it is recorded and
again when it changes in place (a pass-through tunnel is recorded open and completed at its
close), and the sequence and the entries share one lock, so a reader's cursor never passes an
entry not yet visible. A page cut by `limit` or by the 900 KiB answer budget ends at its last
entry (`more`); `dropped` counts changes after the cursor that left the bounded buffer (the
Node remembers the last 5000 evictions) or were alone too large to send. Failed exchanges are
listed too, unlike the HAR's plugin rule: the cursor passes them either way, and the panel shows
them as failed. `GET .../network/requests/:requestId` (`get_entry`) answers one entry with its
bodies, or with `_bodiesOmitted` when they would not fit; an id the Node no longer holds is a
null value, so the Hub can tell 404 from an older Node, which refuses the action as
`invalid_params` "unknown capture action" (409 `live_unsupported`; the panel then waits for the
artifact). Polled every 2 s, not streamed: the capture already sits in the Node's memory, a read
is cheap, and a poll goes through the ordinary sign-in and permission checks. The rule is the
clipboard's (ADR-0029): `devices:control`, the session's creator (or a role that acts on others'
sessions), and the lease the session holds now, whose fencing token the Node checks; a team pool
hides the session as for every `/:sessionId` route. Entries are never stored, logged, put on the
timeline or audited; `session.network_live_view` records that a viewer followed a session, once
per viewer and session in ten minutes. When the session ends the panel switches to the uploaded
HAR, which has the bodies and whatever the buffer dropped.

**Timings** (DBG-011). Each forwarded exchange records HAR `timings` in ms: `dns` (the Node's own
lookup; -1 through a tunnel, whose far end looks up), `connect` (TCP, including `ssl`, as HAR
says), `ssl` (the upstream TLS handshake; -1 for plain HTTP), `send` (until the request body was
handed to the connection), `wait` (until the response head), `receive` (until the body ended),
and `time` is their sum. A mock is all `wait`; a response rewrite's `receive` is reading the
original whole; a `101` upgrade has no `receive`; a pass-through tunnel has `dns` and `connect`,
then its whole life as `receive` (its TLS is the phone's own and never seen); an exchange that
failed before an answer is all `wait`. `blocked` is always -1: each request dials its own
connection.

**The CA bundle.** `GET /xenon/api/v1/network-capture/ca` (`devices:read`) answers the PEM
certificates of the organisation's Nodes. Each Node reports its own in `node.hello`
(`capture_ca_pem`). A team adds the bundle to its debug build's `network_security_config` to see
its own HTTPS. The Node installs nothing on a real phone (a person does, see the amendment of
2026-12-14).

### Amendment 2026-11-29: the CA on emulators (XEN-136)

On an Android **emulator** the Node now puts its CA in the system trust store for a capturing
session, so apps that trust only the system store (Chrome, and any app without a
`network_security_config`) are decrypted without a debug build.

**Measured** (spike S9, `spikes/emulator-ca/`; arm64 images on an Apple-silicon Mac, headless):

| Image                                  | API | `ro.build.type` | adbd  | `su` | Result                                                                 |
| -------------------------------------- | --- | --------------- | ----- | ---- | ---------------------------------------------------------------------- |
| `android-30;google_apis`               | 30  | userdebug       | shell | yes  | installed; `app_process` and Chrome trust it; unmount restores refusal |
| `android-33;google_apis` (Pixel_5_API) | 33  | userdebug       | shell | yes  | installed; `app_process` and Chrome trust it; unmount restores refusal |
| `android-34;google_apis_playstore`     | 34  | user            | shell | no   | not installable: no root without `adb root`                            |

- The check was a TLS handshake to a leaf for `localhost` signed by the CA, reached through
  `adb reverse`: from `app_process` (the shell's mount namespace, Conscrypt's default trust
  manager) and from Chrome started by an intent (an app zygote forked). Before the install
  both refuse ("Trust anchor for certification path not found"; Chrome sends alert 46); with it
  both connect; after the unmount both refuse again. The Node's own code (`emulator_ca.rs`,
  with a CA made by `CaptureCa`, not OpenSSL) passes the same check on API 30 and 33
  (`real_emulator_trusts_the_node_ca_until_it_is_taken_down`, `#[ignore]`d without an emulator).
- The tmpfs propagates into apps already running: Chrome's `/proc/<pid>/root` sees the file
  appear after the mount and disappear after the unmount (mountinfo `master:`, a slave of the
  shared `/system` peer group).
- `su 0` is a setuid binary: adbd's pid was the same before and after (388 → 388 on API 33), so
  UiAutomator2 and scrcpy keep their connections. A Chrome run logged no ANR (`am_anr`) with
  the mount or without it (the "not responding" dialogs seen earlier came with two emulators
  booting at once in software rendering). The store is `u:object_r:system_security_cacerts_file:s0` on both images (not
  `system_file`), so the label is copied from the directory, not assumed. The install takes about
  0.2 s for ~140 certificates.
- Not measured: API 31, 32 and below 30; API 34 and later with root (no such image here; the
  Conscrypt APEX store would need a bind mount into zygote's and every app's mount namespace);
  a full Appium session decrypting an app's traffic on an emulator.

**Decided.**

- Only an `emulator-NNNN` serial whose `ro.kernel.qemu` or `ro.boot.qemu` is `1`. A real phone is
  never probed, so a rooted phone never sees a `su` prompt.
- Only below API 34: on Android 14 and later the answer is `android_14_or_later`.
- Root only where it costs nothing: adbd already root (`id -u` is 0), else `su 0`. Never
  `adb root` (it restarts adbd, which ends UiAutomator2, its forwards and scrcpy; the plugin
  does this) and never `adb remount` or `-writable-system`.
- The install mounts a tmpfs over `/system/etc/security/cacerts` holding a copy of the store plus
  the CA as `<subject_hash_old>.0` (MD5 of the subject DER, first four bytes little-endian, as
  OpenSSL's `-subject_hash_old` and the plugin's `CertManager`), `root:root`, 0644, the
  directory's SELinux label. It counts the store before and after the copy and unmounts on any
  failure, so a partial store is never left. The CA is the first file put in the tmpfs, so a
  mount the script could not undo (killed by the adb timeout, or `umount` failing) is still
  recognisably the Node's: the take-down unmounts only a tmpfs on the store that holds that
  file, at most five stacked. A tmpfs already there is refused. Killing the local adb does not
  stop the script on the device, so the pushed certificate is also its go-ahead: the script
  checks it is still there as its last step and otherwise unmounts what it made. After any
  failed or timed-out install the Node removes that certificate first, then takes down any
  mount already there, and drops the record once no `xenon-ca` mount remains (a mount made
  before the removal is taken down; one made after it is undone by the script). If that cannot
  be verified, the record stays for the session's restore and the capture passes the system
  hosts through (below) as if the CA were installed, though the answer says `install_failed`.
- It runs before Appium starts, after the restore every Android start does. The mount is
  recorded in the tunnel's `<state>.net.json` (`ca_mount`) before it is made and taken down with
  the phone's proxy: at the session's end, at the next Android `automation.start`, at Node start,
  and after a start that failed. Each undo is kept until it succeeds, independently of the
  other. A rebooted emulator has no mount: the record is dropped without root.
- The capture never depends on it: the start answers `capture {ca: installed | not_installed,
reason?}` (`real_device`, `user_ca`, `android_14_or_later`, `no_root`, `install_failed`), the session
  runs either way, and the Hub audits `caInstalled` (and `caReason`) on
  `session.network_capture`.
- An emulator the attach probe found able is listed with the device capability
  `network.capture.ca`. Nothing selects on it yet. The probe runs in the background; the device
  is reported at once and stamped again when it ends.

**Amendment 2026-11-30 (security review).**

- **What is decrypted.** With the CA system-wide, every app that trusts the system store is
  decrypted, bodies included, not only the app under test. To narrow that: a session with
  `includeHosts` decrypts those hosts only (as for every capture); a session without them has
  Google and Android system endpoints (`**.googleapis.com`, `**.google.com`, `**.gstatic.com`,
  `**.android.com`, `**.googleusercontent.com`, `**.gvt1.com`, `**.gvt2.com`, `**.ggpht.com`,
  `**.youtube.com`; `SYSTEM_HOSTS` in `capture.rs`) passed through untouched, recorded as
  pass-through entries by name and size only, so the phone's own services and signed-in accounts
  are never read. A host named in `includeHosts` is decrypted even if it is on that list. Without
  the CA installed nothing changes.
- **Whose mount.** The tmpfs is mounted with the source `xenon-ca`. The take-down unmounts only
  while the topmost mount on the store has that source, re-reads `/proc/mounts` afterwards and
  fails while a `xenon-ca` mount remains (beneath someone else's mount, or not unmounted), so
  the record is kept. The install refuses any mount already on the store.
- **No record.** The restore every Android `automation.start`, session end and Node start runs
  also takes down a `xenon-ca` mount that no record names (a lost state file); only on an
  emulator.
- **Emulator.** A serial named `emulator-NNNN` must also answer `avd name` with a name on the
  emulator console at `127.0.0.1:NNNN` (authenticated as for network shaping) before its
  properties are read or anything runs as root. `adb emu avd name` was not used: on the lab's
  API 33 emulator it exited 0 and printed nothing.
- **Bounds.** An install has 15 s in all (then 10 s to withdraw it and take down what it left),
  25 s at most before Appium starts, whose own wait is up to 90 s, so `automation.start` stays
  within the Hub's 120 s (amended 2026-11-30 from 45 s and 25 s, which with Appium's wait could
  pass it). The install itself, about 150 small files copied in one root shell, takes seconds. The Node-wide records lock is never held
  across an adb call. The certificate is written to a private temporary file for the push; a
  root script containing a single quote is refused.
- **Protocol.** `capture.reason` is an enum of the four codes; the Hub audits only those.

### Amendment 2026-12-13: iPhones

A real iPhone is captured per session, asked for exactly as on Android (`xenon:networkCapture`).
No proxy setting can be switched on an iPhone per session, so the phone is set up once and its
traffic goes to the Node all the time; only a capturing session records it. Lab phones are
dedicated test phones, so that is acceptable.

**Decided:**

- **On the phone, once** (`xenon-node ios-capture-setup --udid <udid>`): Wi-Fi proxy Automatic
  with the phone's PAC URL (`http://<mac>.local:<pac port>/ios/<udid>/<token>.pac`, the Bonjour
  name so a DHCP change does not break it), the Node's CA installed as a profile (a certificate payload
  only) and given full trust in Certificate Trust Settings, cellular data off. The phone and the
  Mac mini share a local network. Cellular bypasses the proxy: a phone with cellular data on can
  be missed.
- **A port per phone.** The Node gives each iPhone a stable port from `XENON_IOS_CAPTURE_PORTS`
  (default 19100-19199), kept by udid in `<state>.ios-proxy.json`; the port is how a connection
  is tied to a phone and so to a session. Listeners bind to `XENON_IOS_CAPTURE_BIND` only and
  accept only addresses in `XENON_IOS_CAPTURE_ALLOW` (required), and a port only the address that
  last fetched that phone's PAC. Unset `_BIND`: no PAC server, no listeners, no iPhone capture.
- **A token per phone.** Each setup makes a random token (128 bits, hex) kept in the phone's
  record and printed in its PAC URL; the PAC server answers 404, and records nothing, for a wrong
  or missing token. Without it any host inside `_ALLOW` that knew a udid could fetch the PAC and
  become the address that may use the phone's port. The PAC URL is a third URL that carries a
  secret (beside ADR-0030's two on `/wd/hub`): it is printed once by the setup and never logged.
  Setting a phone up again makes a new token, and the old URL stops working.
- **The PAC** (served on `XENON_IOS_CAPTURE_PAC_PORT`, default 19099, written from one rule table;
  `route_for` evaluates the same table in Rust and is the oracle the PAC's tests check against;
  nothing on the Node routes by it): `DIRECT` for Apple's services, loopback and link-local
  addresses, and the Mac mini: its Bonjour name, `XENON_IOS_CAPTURE_BIND`, its interface addresses
  at the time of the fetch and its `hostname` (the proxy refuses them, and a refusal is a 502 the
  phone does not fall back from). A name that only resolves to the Mac mini is not covered, since
  the PAC does no lookup: through the proxy it is refused. Private and internal hosts (plain names,
  `*.local`, private ranges) go through the proxy, so staging calls are captured. With
  `XENON_IOS_CAPTURE_PRIVATE` off only private address literals, plain names and `*.local` go
  `DIRECT`: a public-looking name that resolves to a private address is still proxied, and then
  refused. Everything else is `PROXY <mac>.local:<phone port>; DIRECT`. The trailing
  `DIRECT` is meant to keep the phone online with the Node down. **Not yet measured** on a real
  iPhone (whether and how fast iOS falls back when the proxy refuses, times out, or the PAC URL
  cannot be fetched): to be measured on the lab iPhone (plan Tasks 0 and 8). Until then it is a
  design intent, not a result.
- **Idle.** A phone no capturing session holds is passed through: `CONNECT` becomes raw TCP,
  plain HTTP is forwarded, through the address guards. Nothing is decrypted, recorded or logged,
  not even host names. An idle connection or tunnel with no byte either way for 10 minutes is
  closed, and a phone may hold at most 256 idle connections (more are closed unanswered), so a
  phone cannot run the Node out of descriptors; the Node also raises its soft open-files limit to
  the hard one at start (launchd's default is 256; on macOS at most `kern.maxfilesperproc`). A
  capturing session keeps the capture engine's own behaviour.
- **Capturing.** `automation.start` for a session that holds the phone and asks for capture
  switches that phone's listener to the capture engine of this ADR with the session's settings
  and the lease's fencing token; at the session's end, the lease's or cleanup's it goes back to
  idle and the HAR is uploaded as for Android. Attaching a capture closes the phone's idle
  connections so that apps already running reconnect through the proxy and are captured; the HAR
  still says once that connections opened before the capture began are not included. If no
  connection reached the port during the session, the HAR carries a comment
  saying so and naming the likely causes (cellular, Wi-Fi off, proxy removed), so it is never
  read as "the app made no requests". An untrusted CA shows as `not_decrypted` entries.
- **A phone is offered** (`network.capture`) only while the PAC server and its port are up and the
  phone fetched its PAC under the Node's current CA; the Node cannot see whether the CA is
  trusted. The record is keyed on the hash of the CA's public key. The CA's certificate is now
  kept in `<state>.capture-ca.pem` beside the key (it was re-signed at every start), so the
  profile stays valid across restarts; this also makes the Android CA bundle stable. A lost or
  replaced key (a Node revoke, a new state file) makes a new CA: the phone loses the capability and
  the Node logs that setup must run again. Phones set up before this change must run setup again.
  A phone's record is dropped after 30 days in which it neither fetched its PAC nor used its port
  (each admitted connection stamps the record, at most hourly); a phone moved to another Node is
  set up there.
- **The Node dials private targets for iPhones.** On an iPhone port, with
  `XENON_IOS_CAPTURE_PRIVATE` on (the default whenever `_BIND` is set; `1`/`true`/`on`/`yes` or
  `0`/`false`/`off`/`no`, anything else stops the Node at start), the Node may connect to
  private addresses (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7). Always refused: loopback,
  link-local and metadata, unspecified, multicast, and every address of the Node's own machine,
  so a phone cannot reach the Node's or the Hub's own services through it. Android's guards are
  unchanged. This amends ADR-0025's "the Node never dials a target" a second time.
- **The Hub** no longer refuses iOS for being iOS; matching on `network.capture` decides. When no
  iPhone of the caller's organisation lists it, whatever its state, an iOS session asking for
  capture is refused at once (400, naming `xenon-node ios-capture-setup`) rather than queued to
  time out; one that is set up but busy is waited for. Its audit says `caReason: ios_profile`
  (the CA is trusted through the setup's profile, never installed at a start). The Hub has no simulator refusal of
  its own: a simulator never lists `network.capture`, so it is never matched, and a Node reached
  anyway answers that the iPhone is not set up for network capture.
- **Setup command.** It runs as the Node's user with the Node's environment, after the Node has
  started once (it refuses when the state's CA key does not exist or a state file belongs to
  another user), prints the port, the PAC URL (with the phone's new token) and the steps, writes the profile
  (`<udid>-capture-ca.mobileconfig`), and clears any earlier record of the phone. It works while
  the Node runs, with no restart: the Node reloads the registry when the file changes.

**Consequences:**

- Real-device acceptance (decrypted HTTPS in the HAR and live view, a pinned app as
  `not_decrypted`, the PAC fallback measured, the no-traffic comment) is pending.
- Not built for iPhones: simulators; HTTP/2 to the phone; HTTP/3 and QUIC; apps that ignore the
  proxy; cellular; the no-traffic warning in the live view (it is in the HAR only).
- Every Wi-Fi connection of a set-up phone passes the Node while it runs. Nothing but a capturing
  session records or decrypts it.

### Amendment 2026-12-15: a tunnel on an iPhone's port

A phone's port now has three modes: idle, a session's capture, a session's tunnel (ADR-0025,
amendment 2026-12-15). One session holds the port, and may hold capture and tunnel together.

- In a tunnel session, hosts the tunnel allows are relayed through the tunnel and never dialled from
  the Node; a failed tunnel dial is a 502. Other hosts are served as idle, under the same guards,
  and nothing is logged.
- With capture as well, allowed hosts are captured and sent through the tunnel, the rest captured
  and sent direct.
- The relay closing does not return the port to idle: allowed hosts answer 502 until the session
  ends. The port, PAC, token and allow-list rules above are unchanged.
- Tunnel-only connections share the idle limits (256 per phone, closed after 10 minutes with no
  bytes either way); capture holds do not.

### Amendment 2026-12-14: a user CA on real Android phones

A real Android phone has no root to put the CA in the system store, and the Node never installs
anything on one. A person can install the CA as a user certificate, once, from the phone's own
settings, and the Node then says so at a capturing session's start.

**Decided:**

- **Setup, once per phone** (`xenon-node android-capture-setup --serial <serial>`, as the Node's
  user and with its environment; `XENON_ADB` names adb): refuses an emulator serial; needs the Node
  to have started once (it makes `<state>.capture-ca.pem`); needs `adb get-state` to say `device`.
  It pushes the PEM to `/sdcard/Download/xenon-capture-ca.crt`, opens Settings > Security (failing
  to is only a line in the output), records the phone, and prints the taps (Install from device
  storage, CA certificate, the file) and the `debug-overrides` snippet below. The person
  does the install on the phone; the Node cannot, and does not read the phone's user store.
- **The record**: `<state>.android-capture.json` (0600), `{serial: {ca_sha256, set_up_at}}`, the
  SHA-256 of the CA's DER. It is written only after the push succeeded. Run setup again after the
  Node's capture CA changes: the old record then no longer matches.
- **The answer**: for a real phone whose record matches the current CA, the start answers
  `capture {ca: not_installed, reason: user_ca}`, otherwise `real_device`. `user_ca` means
  "set up with the command", **not verified**: with no root the user store cannot be read, and the
  person may have skipped the install or removed it later. The HAR is the proof. The Node answers
  `user_ca` only when the Hub's `automation.start` capture parameters carry `user_ca: true` (the Hub
  sends it on every capture): an older Hub parses the start result strictly and would drop the
  whole answer for a reason it does not know. The Hub accepts `user_ca` in its list of reasons and
  audits it as `caReason`. An unreadable record answers `real_device` with a warning; the start
  never fails because of it.
- **What is read**: Chrome, which trusts user CAs, and an app's debug build that opts in:

  ```xml
  <network-security-config>
    <debug-overrides>
      <trust-anchors>
        <certificates src="user" />
      </trust-anchors>
    </debug-overrides>
  </network-security-config>
  ```

  as `res/xml/network_security_config.xml`, named by `android:networkSecurityConfig` on
  `<application>`; release builds stay unchanged. This is the Node's CA, the same one the CA
  bundle route answers.

- **What is not read**: other apps. From Android 7 an app trusts user CAs only if it says so, so
  these refuse our certificate and are passed through untouched from then on, as on an iPhone.
- Emulators are unchanged (the system-store mount above).

**Consequences:**

- Real-device acceptance (decrypted HTTPS in Chrome, a debug build with the snippet, a release
  app passed through) is pending.
- A phone whose user later removed or replaced the CA still answers `user_ca`, since the record
  cannot see the phone's store, until its record is replaced; the HAR shows `not_decrypted` entries.

### Amendment 2026-12-15: a port that speaks no TLS

**Seen on the lab iPhone.** Safari asked for `http://name:8098/` (a staging server that speaks
only plain HTTP on that port) tries HTTPS first, with `CONNECT name:8098`. The capture accepted
the phone's TLS with its own certificate before contacting the server; the upstream handshake
then failed, and the phone got a `502` inside a TLS session that had worked. With no TLS failure
of its own, Safari did not fall back to `http://` and the page failed. Without capture the phone's
handshake reaches the server, fails, and Safari falls back. Nothing was in the HAR either: failed
exchanges are left out of it, and `upstream_tls` was one.

**Decision.**

- Before the phone's handshake is accepted, `capture.rs` opens a TLS connection to the host, the
  way a request would (through the same `Upstream`: a tunnel's host only through the tunnel, and
  verified against the real certificate), and drops it.
- When the server does not speak TLS (it answered bytes that are no TLS record, such as a
  `400`, or the stream ended under the handshake: closed, reset, a tunnel gone), the phone's
  connection is dropped unanswered, so its own handshake fails and a browser can fall back to `http://`.
  Recorded as a `CONNECT` with `_failure: "not_tls"`, status `0` and the reason as `comment`; it
  is kept in the HAR like `not_decrypted`.
- A host a mock may answer (a `respondWith` rule whose URL names the host or matches its root)
  is not probed: a mocked server is never contacted for it, and the mock answers even when that
  server is down. A mock whose URL names no host (`*/v1/users*`) does not count.
- The question has 5 s (dial and handshake together). No answer in that time is not a "no": the
  phone's handshake is accepted and the requests report the slow server as before, so a slow
  server never costs the phone its own TLS timeout.
- A `host:port` that answered with TLS is remembered for the session and not asked again.
- The host is not marked pass-through: that mark is per host, and the same name may speak TLS on
  another port. Each `CONNECT` to a port that answered no TLS is asked again.
- Everything else is as before: a server that speaks TLS is decrypted; a certificate that does
  not verify, a TLS alert, a dial that fails or a name that is no host name leave the phone's
  handshake accepted and each request answered `502` with the reason (a mock still answers
  without the upstream).

**Consequences.**

- The first `CONNECT` to each `host:port` in a session costs one more upstream TCP and TLS
  handshake (on Android too), and the phone waits up to 5 s for it before its own handshake.
  Parallel first connections may each ask. The probe is not reused for a request, so
  `send_upstream`, which the iPhone listener also calls, is unchanged.
- Whether Safari falls back on a connection dropped mid-handshake has not been checked on a real
  iPhone. If it does not, the fallback is to relay the phone's bytes raw to the server
  (`pass_through`, for that connection only), which is what the phone sees without capture.
- The dashboard's network panel shows a `not_tls` row as "No TLS", a warning like "Not
  decrypted", with the reason beside it, and does not count it as a failed request: the page
  itself loaded over `http://`.

## Consequences

- The Node now dials targets for a phone. It does so only for a session that asked for capture
  (for an iPhone, also private addresses, see the amendment of 2026-12-13),
  only to public addresses, and never to its own machine or networks. This amends ADR-0025's
  "the Node never dials a target" and the constitution's least-access note.
- Not built:
  - the Node installing the CA on real phones (a person does, once; see the amendment of
    2026-12-14), on Android 14 and later, and on emulators without root (`google_apis_playstore`);
  - iOS simulators, and cellular on an iPhone (see the iPhone amendment);
  - HTTP/2 to the phone (apps fall back to HTTP/1.1);
  - HTTP/3 and other UDP;
  - apps that ignore the system proxy;
  - capture through the plugin's REST routes (the Hub's own artifact routes serve the HAR).
