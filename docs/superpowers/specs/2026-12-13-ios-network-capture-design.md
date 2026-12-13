# Network capture on iPhones — design

Status: ready for approval, 2026-12-13. Extends ADR-0034 (network capture on the Node), which refuses iOS today.

## Intent

Testers debug failed Appium tests. When a test that asked for network capture fails, its session
should show the app's HTTP(S) traffic beside the recording, the command timeline and the device
log, and carry it in the bug report — on an iPhone exactly as on an Android phone. Nobody touches
the phone for a single run; a test only asks.

Today an Android session asks with `xenon:networkCapture` (or the plugin's `xe:interceptor`) and
the Node's own proxy (`crates/xenon-node/src/capture.rs`) records a HAR. An iPhone session asking
for it is refused (`packages/hub/src/automation/networkCapture.ts:148`): the Node can set an
Android phone's proxy over USB (`adb reverse` + `http_proxy`) but has no way to set an iPhone's.

## Goals

- A real iPhone on a Mac mini Node can be captured per session, asked for the same way as on
  Android, producing the same `network_capture` HAR artifact, the same live view
  (`/sessions/:id/network/requests`), the same `xenon: getRequests` / `exportHar` answers, the
  same redaction and access rules.
- Setting a phone up is one command per phone plus a few taps on it, once.
- A test cannot tell the platforms apart, except where iOS cannot do something (below).

## Non-goals

- Mocking or rewriting traffic as a reason for this work. The engine already does it on Android;
  on iOS it comes for free and is accepted, but nothing is built or tested for it beyond that.
- Assertions on API calls from inside a test.
- Capturing sessions that did not ask (decided: tests opt in).
- iOS simulators (they use the Mac's own network settings; a separate question).
- HTTP/2, WebSockets beyond today's `101` pass-through, HTTP/3/QUIC, apps that ignore the
  system proxy. Same gaps as Android (ADR-0034 Consequences).
- Changing the Android path.

## Anti-goals (failure even if it works)

- An iPhone loses internet because the Node, the Hub or the proxy is down or restarting.
- The Mac mini becomes an open proxy for its LAN.
- An idle phone's traffic (no capturing session) is decrypted, recorded or logged.
- Apple system services (iCloud, push, App Store, activation) are read or broken.
- A capturing session silently records nothing and looks like "the app made no requests".

## Constraints

- **Lab phones are dedicated test phones** (decided 2026-12-13): it is acceptable that all their
  Wi-Fi traffic goes through the Node all the time and that they trust the Node's CA.
- An iPhone's proxy is a per-Wi-Fi-network setting or a configuration profile; neither can be
  switched per session from the Node. So the phone is set up once and stays proxied.
- iOS trusts a user-installed root CA for all apps only after it is enabled by hand in
  Settings → General → About → Certificate Trust Settings (unsupervised phones). One-time tap.
- **The phones' Wi-Fi and the Mac mini are on the same local network** (decided 2026-12-13), so
  the phones reach the Node by its Bonjour `.local` name. Separate subnets or VLANs are out of
  scope.
- Cellular data bypasses the Wi-Fi proxy. A phone with a SIM and cellular data on can be missed.
- Upstream traffic leaves the Node through ADR-0034's address guards, which refuse private and
  loopback addresses. For iPhones this is relaxed for private addresses (decided 2026-12-13,
  below).
- Ownership, fencing and the protocol rules of AGENTS.md apply: the Node checks the lease's
  fencing token on every capture action; new protocol fields are optional.

## Approaches considered

- **A. Extend Xenon's own capture to iOS (chosen).** The Node's existing Rust proxy also listens
  on the Mac mini's LAN address, one port per iPhone. Same engine, CA, HAR, live view, redaction
  and access rules as Android. Costs new LAN-listener and per-phone-port code; HTTP/1.1 only, as
  today.
- **B. Real mitmproxy on the Mac mini, driven by the Node.** Mature, HTTP/2 and WebSockets.
  Rejected: a Python dependency on every Node, a second CA and redaction to rewrite, two capture
  engines (Android stays in Rust), and per-phone identification still needed.
- **Ruled out:** a standalone mitmproxy people read by hand (not tied to sessions or failures,
  works against "easy in automation"); USB packet capture with `rvictl` (no proxy needed, but
  HTTPS stays encrypted: hosts and timings only).

The user chose A on 2026-12-13.

## Design

### On the phone (once per iPhone)

1. The phone joins a Wi-Fi network from which the Mac mini is reachable.
2. Wi-Fi → (i) → Configure Proxy → **Automatic**, URL
   `http://<mac-mini>.local:<pac port>/ios/<udid>.pac` (Bonjour name, so a DHCP change of the
   Mac mini does not break it).
3. Install the Node's capture CA as a profile (`.mobileconfig` with only a certificate payload)
   and enable full trust for it in Certificate Trust Settings.
4. Recommended in the setup notes: cellular data off (or no SIM), auto-join on for that Wi-Fi.

*My call:* the profile carries only the CA, not the Wi-Fi network or proxy. A Wi-Fi payload would
need the network's password in a file the Node writes; typing one URL is cheap. Supervised phones
could later get both from one profile.

### The PAC file and the fallback

The Node serves a PAC file per phone on a small HTTP listener (`<pac port>`). It answers:

- `DIRECT` for loopback and link-local addresses and the Mac mini's own name;
- with private upstreams allowed (below, the default for iOS), plain host names, `*.local`
  other than the Mac mini, and private addresses go **through the proxy**, so internal and
  staging calls are captured; with them not allowed, those go `DIRECT` and are never captured;
- `DIRECT` for Apple's own services (`*.apple.com`, `*.icloud.com`, `*.mzstatic.com`,
  `*.push.apple.com`, `*.apple-cloudkit.com`, … — the iOS counterpart of `SYSTEM_HOSTS`), so they
  never touch the proxy at all;
- otherwise `PROXY <mac-mini>.local:<phone port>; DIRECT`.

The `; DIRECT` fallback is what keeps a phone online when the Node is down (anti-goal 1). The
fallback has to be measured: whether iOS falls back when the proxy refuses the connection, when it
times out, and when the PAC URL itself cannot be fetched, and how long each takes. **This is the
first step of the work (a spike), before any product code**, recorded next to this design as a
measurements file like `2026-12-06-device-rotation-measurements.md`.

### On the Node

- **Per-phone port.** The Node gives each real iPhone it sees a stable port from a configured
  range (`XENON_IOS_CAPTURE_PORTS`, e.g. `19100-19199`), kept in the Node's state file by udid so
  it survives restarts. The port is how the Node knows which phone, and so which session, a
  connection came from; matching by source address breaks when DHCP moves the phone.
- **Listener.** One listener per iPhone port, bound to the address in
  `XENON_IOS_CAPTURE_BIND` (the LAN interface; unset, the iOS listeners and the PAC server are
  off and nothing changes). It accepts connections only from `XENON_IOS_CAPTURE_ALLOW` (CIDR
  list, required with `_BIND`), so the Mac mini is not an open proxy for the whole LAN.
- **Private upstreams (decided 2026-12-13).** Apps under test call internal and staging
  servers, and those calls are wanted in the capture. For connections on an iPhone port the Node
  may dial private addresses (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) when
  `XENON_IOS_CAPTURE_PRIVATE` is on (default on whenever `XENON_IOS_CAPTURE_BIND` is set; `0` turns
  it off and the PAC sends those `DIRECT`). Still always refused: loopback, link-local and cloud
  metadata, unspecified, multicast, **and every address of the Node's own machine** (so a phone can
  never reach the Node's own services or the Hub on the same Mac mini through it). Android's guards
  are unchanged; its private hosts still go through a tunnel. ADR-0034's amendment records that
  the Node now dials private targets for iPhones, amending ADR-0025's least-access note again.
- **Idle (no capturing session holds the phone).** Plain pass-through: `CONNECT` becomes raw TCP,
  plain HTTP is forwarded, both through ADR-0034's address guards. Nothing is decrypted,
  recorded, logged or kept — not even host names.
- **Capturing.** When `automation.start` for a session holding that phone carries capture, the
  phone's listener switches to the existing capture engine with that session's settings (host
  filters, buffer, mocks) and the lease's fencing token, exactly as the Android path does after
  it sets the proxy. At the session's end (or the lease's, or cleanup) it switches back to idle
  and uploads the HAR as today. Connections opened before the switch stay as they were; that is
  recorded once as a HAR comment ("connections open before the capture began are not included").
- **No phone change to undo.** Unlike Android nothing on the phone is set per session, so there
  is no `net.json` record or restore for iOS; cleanup only makes sure the listener is idle.
- **"Is this phone set up?"** *My call (builder check):* a phone counts as set up once the Node
  has served that udid's PAC file (iOS fetches it when it joins the Wi-Fi), recorded in the Node's
  state with the CA fingerprint the setup command wrote. It is not time-limited, so a phone idle
  over a weekend keeps it. Only then is the phone listed with `network.capture`; a session asking
  for capture on any other phone is refused, never run uncaptured (ADR-0034's rule). The Node cannot
  see whether the CA is trusted; an untrusted CA shows as `not_decrypted` entries, which already
  explain themselves.
- **A new CA undoes the setup.** *My call:* a Node revoke (ADR-0063) or a new state file makes a
  new capture CA. The setup record's fingerprint then no longer matches, the phone loses
  `network.capture`, and the Node log says to re-run `ios-capture-setup` and re-trust the profile.
  No separate long-lived iOS CA.
- **Which address may use a port.** *My call:* a phone's port accepts connections only from the
  address that last fetched that phone's PAC, and only inside `XENON_IOS_CAPTURE_ALLOW`. Another
  device on the LAN cannot put its traffic into someone's session.
- **A phone moved to another Node.** *My call:* not supported without re-running setup on the new
  Node (new PAC URL). The setup notes say so; the old Node drops the setup record when it has not
  served the PAC for 30 days.
- **Nothing reached the proxy.** If a capturing session ends with no connection on its port, the
  HAR (and the live view) carries a warning saying so and naming the likely causes (cellular,
  Wi-Fi off, proxy setting removed), so it is never read as "the app made no requests"
  (anti-goal 5). Likewise `not_decrypted` entries already explain a CA that is not trusted.
- **Setup command.** `xenon-node ios-capture-setup --udid <udid>` prints the phone's port, its PAC
  URL and writes the CA profile (`<udid>-capture-ca.mobileconfig`), with the steps above. It
  works without a lease and changes nothing on the phone. It also removes any earlier setup
  record for that udid, so a phone being set up again starts clean.

### On the Hub

- `networkCapture.ts` stops refusing iOS; a capturing session is matched to a device listing
  `network.capture` as today. Real iPhones only; a simulator is still refused, with its own
  message.
- `automation.start` already carries capture for Nodes that list the capability; the iOS start
  path on the Node acts on it. No new protocol message; if the Node needs to tell the Hub
  something new (the "nothing reached the proxy" warning), it goes in the HAR and the live view,
  not the protocol. *My call.* If a protocol field turns out needed, it is optional.
- The `Offline` network-profile refusal and airplane-mode interplay stay as ADR-0034 says
  (airplane mode is already refused on iOS).
- Audit, permissions, the live view, the bug report and the dashboard's Network traffic panel are
  unchanged and apply as they are.

### Documents changed in the same work

- ADR-0034: an amendment for iOS (this design, as decided and as measured by the spike); its
  Consequences list loses "iOS".
- ADR-0025: the "no proxy on an iPhone" note points to the amendment.
- `docs/spec/feature-catalogue.md` DBG-009/010/011 rows; AGENTS.md's network-capture paragraph
  and Node environment list; the Node README; setup notes for a phone.

## Testing

- Rust unit tests: port allocation is stable across restarts and never reused for two udids; the
  allow list refuses other addresses; idle pass-through records nothing; switching to capture and
  back at the session's edges; the fencing token is checked; PAC output for each kind of host.
- Hub: the iOS refusal is gone for real iPhones and kept for simulators; capability matching.
- Real device (required, AGENTS.md): the lab iPhone (`00008150…`, attached, unlocked, auto-lock
  Never) through a real `/wd/hub` session: decrypted HTTPS of an app in the HAR and the live view;
  a pinned app recorded as `not_decrypted` without breaking it; the phone keeps internet with the
  Node stopped (the spike's numbers confirmed end to end); Wi-Fi off gives the "nothing reached the
  proxy" warning.

## Left to the builder

- How the listener switch is wired inside `capture.rs` (reusing the Android listener's engine is
  the intent; the code shape is open).
- The exact Apple host list, starting from what the spike sees an idle phone contact.
- Port range defaults and the PAC listener's port.
