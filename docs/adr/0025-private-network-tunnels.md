# ADR-0025: Private-network tunnels for Appium sessions

- Status: Accepted (2026-11-25)
- Task: XEN-142 (INT-017)
- Builds on: ADR-0008 (Appium through a Node tunnel), ADR-0011 (principals), ADR-0014 (audit),
  ADR-0016 (Node mutual TLS)

## Context

A tester's app under test often talks to a server that only the tester's network can reach: a
staging backend behind a VPN, or a server on `localhost` of the CI runner that started the test.
The phones sit on a farm, behind Nodes on another network, and both the Nodes and the tester only
connect outbound to the Hub (constitution 4). So the phone needs a path to the tester's network that
runs through the Hub, the same way WebDriver commands reach Appium (ADR-0008).

Constraints:

- **Least access (constitution 15).** A tunnel belongs to one organisation and one owner, and only
  that owner's sessions may use it. It must never let one tenant reach another's network, or let a
  phone reach the Node's own network.
  (Amended by ADR-0034: a session that captures its traffic has the Node dial public addresses
  for it, still never the Node's own machine or networks.)
- **The phone end can't be an arbitrary VPN.** There is no MDM, no VPN profile and no `devicectl`
  (ADR-0006). The farm's phones include personal ones.
- XEN-130 is changing `LeaseService` and `SessionQueue` and XEN-134 the device settings, so this
  change stays out of both. It also stays out of the cleanup code (`cleanup.rs`).

### Measured on the farm's phones (2026-11-25)

Android: Samsung SM-G965F, Android 10.

- `settings put global http_proxy 127.0.0.1:18990` plus `adb reverse tcp:18990 tcp:18990` sent
  Chrome's request for `http://xenon-probe.internal/` to a server on the Mac, as an absolute-form
  `GET`. It also sent **every other** HTTP request from the phone there (`CONNECT
update.googleapis.com:443`, Safe Browsing). The setting applies at once and is undone by setting
  `:0` (the value the phone had before).
- `settings put global global_proxy_pac_url <url>` was **not picked up**: no PAC fetch within 16 s.
  Android's ProxyTracker reads that setting at boot or through `setGlobalProxy`, which needs a
  privileged app. PAC routing ("only these hosts through the proxy") was not pursued further.
- An `adb reverse` port is on the phone's loopback, so any app on the phone can reach it.

iOS: iPhone 17 Pro Max, iOS 27.2.1, free Apple team.

- Measured: Safari on the iPhone loaded `http://127.0.0.1:8100/status` served by the
  WebDriverAgent runner on the same phone. So an app can reach a listener inside the XCTest runner
  over the phone's loopback. That proves only the on-phone half, not a path off the phone.
- Not measured (from what the tools expose, not from a test):
  - no proxy setting is reachable over lockdown, usbmux or the developer services; the Wi-Fi proxy
    lives in Settings or a configuration profile;
  - usbmux carries only connections the host opens to a device port.
- The open candidate is the CoreDeviceProxy IP tunnel. XEN-134 used it on this iPhone to reach
  developer services. Whether an ordinary app on the phone can reach the host over that tunnel was
  not tried.

## Decision

### Shape

```
phone app ──> Node listener ══ /ws/nodes/net/<channel> ══> Hub ══ client socket ══> tester client ──> private host
(proxy or      (127.0.0.1,       (Node opens, mTLS,                 (client opens,      (dials only its
 localhost)     per session)      pinned certificate)                API key)             own allowlist)
```

Nothing in the path dials anything except the tester's client. The Node accepts on loopback and
relays; the Hub relays. Neither ever opens a connection to a target, so a phone can't reach the
Node's network or the Hub's through a tunnel.

### The tunnel resource

- `network_tunnels` (organisation-scoped): name, `hosts` (allowlist), creator (`created_by_type`,
  `created_by_id`), `expires_at` (default 24 h, at most 7 days), `closed_at`/`closed_reason`.
- `POST /xenon/api/v1/network-tunnels` `{name, hosts, expiresInMinutes?}` creates one for the
  caller. `GET /` lists the organisation's, `GET /:id` returns one, `DELETE /:id` closes one (the
  owner, an org admin or a platform admin). Each answers with `connected` (is its client attached
  to this Hub). All need the new permission `network_tunnels:use` (engineer and up). Another
  organisation's tunnel is 404.
- A `hosts` entry is `host:port`. The host is exact, `*.suffix` or `*`, and the port is a number or
  `*`; at most 64 entries. `*` means "anything the tester's network can reach" and is the tester's
  choice to make.

### Client end

- The tester runs `xenon-tunnel` (`packages/tunnel`, Node.js plus `ws`). It creates the tunnel or
  attaches to one by id, then holds one WebSocket to
  `wss://<hub>/xenon/api/v1/network-tunnels/<id>/connect`. The API key comes from `XENON_API_KEY`
  (sent as `X-Xenon-API-Key`), never from argv or a URL.
- The Hub admits the client only for the **tunnel's creator**: same organisation and the same
  actor, with no exception for admins. A tunnel has at most one client. The client's credential is
  resolved again every 2 s, as stream viewers' are, so a revoked or expired key drops the tunnel.
- **The client is the authority on what it dials.** It holds its own allowlist (`--allow`, default
  deny), resolves names itself and refuses anything else. The Hub's stored `hosts` is a second check
  applied before anything reaches the client. A tester can't be made to dial what they didn't list,
  even by a Hub bug.

### Using a tunnel in a session

- Appium capabilities: `xenon:networkTunnel: "<id>"` routes the phone's HTTP(S) through the tunnel
  as a system proxy. `xenon:networkPorts: [3000, ...]` forwards the phone's `localhost:<port>` to the
  tester's `localhost:<port>`; each of those must be an allowed host. `xenon:networkProxy: false`
  sets ports only, with no proxy.
- `AutomationService` checks the tunnel **before** asking for a device:
  - It exists in the caller's organisation, is open and unexpired. Otherwise the session isn't
    created and the tunnel is named as unknown, with the same answer for another organisation's
    tunnel and a missing one.
  - It was created by the caller. Otherwise it's 403, for everyone, including org admins.
  - Its client is connected.
  - On iOS: no `xenon:networkPorts`, no `xenon:networkProxy: false`, no simulator, and some iPhone
    of the organisation lists `network.tunnel` (amendment 2026-12-15).

  A refusal never takes a lease. The tunnel is checked again after allocation, because the queue
  may have waited minutes. A tunnel closed meanwhile, or one whose client has left, ends the
  session before Appium starts.

- After allocation the device's Node must list `network.tunnel` in `supported_commands`, and the
  device must be Android, or a real iPhone set up for routing that lists `network.tunnel` as a
  device capability (amendment 2026-12-15). Otherwise the session ends
  (`network_tunnel_unsupported`) before Appium starts. It never runs silently without the tunnel. This is not a failed grant (only `lease.grant`
  failures count toward quarantine), so it can't quarantine a device.
- The tunnel rides in `automation.start` params (`network: {channel_id, hosts, ports, proxy}`), not
  in a new `/ws/nodes` message type, which a Hub that doesn't know it would answer by closing the
  connection. A Node that gets `network` and can't serve it fails the start.

### Phone end: Android (built)

- For each session the Node binds listeners on `127.0.0.1` at ephemeral ports. It points the phone
  at them with `adb reverse`:
  - the proxy on the fixed device port 18765 (`XENON_NET_PROXY_DEVICE_PORT`)
  - each requested port on itself
- With the proxy on, it records the phone's `http_proxy` value, then sets
  `http_proxy 127.0.0.1:18765`. The proxy takes `CONNECT host:port` (TLS end to end; the Node never
  sees plaintext) and absolute-form `http://` requests, rewritten to origin form with
  `Connection: close`.
- **A host outside the tunnel's `hosts` gets `403` from the Node proxy.** Android has no "only these
  hosts" proxy setting we can use (PAC was not picked up), so while a session uses the proxy the
  phone's other HTTP traffic is refused, or goes through the tester's network if they allowed `*`.
  Sending it straight from the Node would reach the Node's network, so it is never done.
- **Undone when the session ends:** the proxy setting is put back to the recorded value and the
  reverses removed. The Node keeps what it changed per device in `<state>.net.json`.
  - At start-up, and at **every** Android `automation.start` (tunnel or not), the Node puts back
    anything recorded and removes a `http_proxy` that still names its own `127.0.0.1:18765`.
  - So a crash can't leave the next session's traffic pointed at a listener that belongs to someone
    else. The listener dies with its session anyway.
- **Not a safe sandbox for the device-side port.** While a session runs, any app on that phone can
  use the tunnel. That is the session owner's phone at that moment, so it reaches only that owner's
  allowlist.
- **Nor for the Node host.** The listeners are unauthenticated TCP on the Node host's loopback. Any
  process there can use a live tunnel while the session runs, including another session's Appium
  (for example by fetching an app from a URL). Binding them to Unix sockets is not possible because
  `adb reverse` on the host side takes only TCP. Run Nodes as a dedicated user.
- **A phone unplugged mid-session** keeps the proxy setting until the next Android
  `automation.start` on any Node or until its Node restarts. Its first attach to a Node does not
  put it back. With nothing listening on the device port, the phone has no web traffic in the
  meantime, but no stranger's listener either.

### Phone end: iOS (amendment 2026-12-15)

An iPhone set up for capture (`xenon-node ios-capture-setup`, ADR-0034) gets a tunnel through the
same per-phone proxy port, with no new setup on the phone. The earlier candidates (a forwarder in
the XCTest runner, the CoreDeviceProxy tunnel) are not used. Decided:

- The port has a third mode. During a tunnel session, hosts the tunnel allows go only through the
  relay, never dialled from the Node; a failed tunnel dial answers 502. Every other host is served
  as when the phone is idle. With capture as well, allowed hosts are captured and sent through the
  tunnel, the rest captured and sent direct. A phone serves one session at a time.
- Proxy only. `xenon:networkPorts` is refused on iOS, since the PAC sends loopback `DIRECT` and the
  phone never offers `localhost` to the Node. `xenon:networkProxy: false` and simulators are refused
  too.
- The Node lists device capability `network.tunnel` on an iPhone exactly when it lists
  `network.capture` and `XENON_IOS_CAPTURE_PRIVATE` is on. Without that, the PAC sends private names
  and literals `DIRECT` and they never reach the Node. A Mac Node needs no adb for this.
- The Hub refuses before any lease when no iPhone of the organisation lists it (the answer names
  `xenon-node ios-capture-setup`). After allocation an iPhone that does not list it ends the
  session `network_tunnel_unsupported`, unquarantined. The tunnel-use audit records `platform`.
- If the client or the relay goes away mid-session, the phone stays held and allowed hosts answer
  502 until the session ends. It is not returned to idle, which would dial them direct.
- Known limit: the PAC ends `PROXY <mac>.local:<port>; DIRECT`. With the Node down the phone may
  fall back to `DIRECT` and reach a same-named host on the lab's LAN. A 502 from a running Node does
  not cause it.

### Relay framing and bounds

- Binary frames, the same on both legs: `[type u8][stream u32 BE][payload]`. The types are:
  - `1 OPEN "host:port"`
  - `2 OPENED`
  - `3 DATA` (≤ 32 KiB). An **empty** DATA means the sender will send no more on that stream (a
    half-close). The stream closes once both sides have ended, so an answer still on its way
    reaches a client that has finished sending.
  - `4 ACK u32` (bytes consumed)
  - `5 CLOSE [reason]`
- Each side may have at most 256 KiB of unacknowledged `DATA` per stream, so a slow phone or server
  stalls only its own stream. A peer that overruns the window loses the stream.
- At most 256 open streams per session channel. The Hub drops a leg whose send buffer passes 8 MiB.
- The Hub keeps its own stream-id space per leg. It maps Node streams to client streams and never
  lets one session's channel address another's streams.
- Node channel: `/ws/nodes/net/<channel_id>`. It goes through `admitNodeChannel` and is checked
  against the Node's credential and pinned certificate (ADR-0016, now four channels). The Hub
  accepts it only for an id it issued to that Node for a live session.

### Defined outcomes

- **The client disconnects** (or its key is revoked): every open stream closes, new streams are
  refused, and the phone sees `502` from the proxy. The Appium session goes on. A client that
  reconnects serves new streams.
- **The tunnel is closed or expires**: as above, and the client is dropped. New sessions can't use
  it.
- **The session ends** (quit, lease lost, Hub-ended): the Hub closes the session's channel. The Node
  closes its listeners and puts the phone back.
- **The Hub restarts**: clients and channels drop, and the rows remain. Sessions end as in ADR-0008.

### Audit

- `network_tunnel.create`, `.close` (with the reason: deleted, expired) and `.connect` /
  `.disconnect` for the client (with stream and byte counts and refused-host count).
- `.use` for each session given it (session, device, ports, proxy), and `.use` with outcome
  `failure` when refused: not the owner, not connected, unsupported device.
- Hosts and counts are recorded; payloads, addresses inside them and keys never are.

## Alternatives considered

- **A VPN app or profile on the phone.** It would route by host properly, but it needs a profile or
  MDM on iOS, and an app to install and trust on Android.
- **Node dials non-tunnel hosts directly.** This would keep the phone's public traffic working, but
  it is exactly the "reach the Node's network" hole.
- **PAC on Android.** It is the right routing model. It wasn't picked up without a privileged app;
  worth another look with a device-owner app.
- **One WebSocket per TCP connection.** Simpler framing, but a page load opens dozens and each would
  need its own authentication. Multiplexing keeps one authenticated channel per session.

## Consequences

- Testers reach staging or CI-local servers from Android phones under Appium, with an audit trail,
  and without the farm network ever being reachable.
- During a proxy session, hosts the tunnel doesn't list fail on that phone. A test that needs public
  services too must list them, or `*`.
- Manual (non-Appium) sessions can't use tunnels yet. Cleanup (ADR-0013) doesn't reset the proxy:
  the Node's own start-up and `automation.start` checks do.
- Not done: `xenon:networkPorts` on iOS; HTTP/3 (QUIC over UDP goes around an HTTP proxy, so apps fall back to TCP); a
  dashboard page; tunnels used by more than one Hub process.

## Verified (2026-11-25)

On a Samsung SM-G965F (Android 10), with a Hub on its own Postgres, the release Node
(`XENON_CLEANUP_KEEP='*'`) and `xenon-tunnel` on the same Mac:

- An Appium session with `xenon:networkTunnel` and `xenon:networkPorts: [8099]` was created in
  6.5 s.
- Chrome, opened through the session (`mobile: deepLink`), loaded a page served only on the Mac's
  loopback:
  - as `http://app.localtest.me:8099/` through the proxy;
  - as `http://localhost:8099/` through the port forward.
- `https://example.com/` loaded through `CONNECT` via the tester's client.
- Quitting the session put `http_proxy` back to `:0` and removed both reverses; the device came back
  `AVAILABLE`.
- `kill -9` of the Node during a tunnel session left the proxy set. The restarted Node put it back
  from `<state>.net.json`.
- The audit trail had `create`, `connect`, `use` (twice), `disconnect` (5 streams, byte counts) and
  `close`.
- A host outside the tunnel never reached the client: the Node refused it first. This was seen
  without the Hub, through `examples/net_tunnel.rs`; the Hub's own refusal is covered by
  `network-tunnels.pg.spec.ts`.

- More than one window: 1 MiB each way through a port forward (`net_tunnel.rs` test) and through
  the Hub to the real client (`network-tunnels.pg.spec.ts`). That test found and fixed a half-close
  bug, now covered by the empty-DATA rule.

Not checked:

- an app other than Chrome (OkHttp honours the global proxy, but this wasn't run);
- a staging server on another network (the target was the Mac's loopback);
- the Node's mutual-TLS listener with the network channel (covered only by the shared
  `admitNodeChannel` gate);
- the re-check after a queue wait, which has no test with a real wait.
