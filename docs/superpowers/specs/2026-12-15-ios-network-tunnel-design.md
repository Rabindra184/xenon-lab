# Private-network tunnel on real iPhones (INT-017)

Status: draft for approval, 2026-12-15. Amends ADR-0025 (private-network tunnels) and the iPhone
amendment of ADR-0034 (network capture).

## Intent

A tester's Appium session on a lab iPhone must reach their **staging server** (a host by name or
private address that only their own network reaches) through their `xenon-tunnel`, exactly as an
Android session does today with `xenon:networkTunnel`. Today the Hub refuses every iOS session
that asks for a tunnel (`AutomationService.ts`, "Network tunnels are not available on iOS"), so
iOS testers of apps that talk to staging cannot use the lab at all.

The iPhone network capture work (ADR-0034, amendment 2026-12-13) already sends every Wi-Fi
connection of a set-up iPhone to its own port on the Node, and that port already switches mode per
session (idle pass-through, or a session's capture). A tunnel is a third mode of the same port.

## Goals

- `xenon:networkTunnel: "<id>"` works on a real iPhone set up with `xenon-node ios-capture-setup`,
  with the same checks as Android: the tunnel exists in the caller's organisation, is open, was
  created by the caller, its client is connected, checked before a lease and again after
  allocation.
- During such a session, a connection from the phone to a host on the tunnel's allow list
  (`network_tunnels.hosts`, then the client's own `--allow`) goes through the session's tunnel
  relay (`/ws/nodes/net/<channel>`), and **never** straight from the Node, not even when the
  tunnel fails.
- Every other connection is treated as when the phone is idle (passed through under the existing
  guards), so the rest of the phone stays online.
- Tunnel and capture together (`xenon:networkTunnel` and `xenon:networkCapture`) work: allowed
  hosts are captured and sent through the tunnel; the rest are captured and sent direct.
- At the session's end, the lease's end or cleanup, the port goes back to idle and the tunnel's
  connections through it are closed.

## Non-goals

- `xenon:networkPorts` on iOS (the phone's `localhost:<port>` to the tester's). The PAC sends
  loopback `DIRECT`, so the phone never offers those connections to the Node. An iOS session that
  names ports is refused with that reason, before a lease.
- iOS simulators; cellular; apps that ignore the system proxy; HTTP/3 and QUIC (as for capture).
- Any new setup on the phone, or a PAC that changes per session (iOS caches the PAC, and a refetch
  was never measured).
- `xenon:networkProxy: false` on iOS: with no ports and no proxy there is nothing to do, so it is
  refused as a request with no effect.

## Anti-goals

- An allowed host must never be dialled from the Node's own network. A tunnel that fails (client
  gone, relay closed, the client refuses the host) is a failed connection for the phone, never a
  fallback to direct. Otherwise a staging name that also resolves on the lab's LAN would quietly
  reach the wrong server.
- One session's tunnel must never carry another phone's or a later session's traffic.
- Nothing about the phone's other traffic may be logged or recorded because a tunnel is on (idle
  stays idle: no host names, no bytes).

## Known limit

- The PAC ends `PROXY <mac>.local:<port>; DIRECT`. If the Node itself is down or its port refuses
  connections, the phone may fall back to `DIRECT` and reach a same-named host on the lab's LAN.
  A 502 from a running Node does not trigger that fallback (ADR-0034). Accepted (my call): a Node
  that is down has ended the session's lease anyway, and the fallback keeps the phone usable. Named
  in the tester-facing doc.

## Constraints

- The port, PAC, token, allow list (`XENON_IOS_CAPTURE_ALLOW`) and "only the address that last
  fetched the PAC" rules of ADR-0034 stay as they are; a tunnel adds nothing to who may use a port.
- The Hub↔Node shape is unchanged: the tunnel still rides in `automation.start` params
  (`network: {channel_id, hosts, ports, proxy}`) and its relay is `/ws/nodes/net/<channel>`. No
  protocol schema change is planned; if one turns out to be needed, it is optional.
- `LeaseService` alone grants; matching on a device capability, not on platform, decides who may
  get an iPhone (as capture does).
- A Node that is older than this change must never be handed an iPhone tunnel session.

## Approaches considered

- **A. A tunnel mode on the phone's existing Node port (chosen).** Reuses the measured PAC path,
  the per-phone listener in `ios_listener.rs`, the relay's `TunnelDialer` and capture's
  `Upstream`. No phone setup.
- **B. A per-session PAC** that routes only the tunnel's hosts to a separate listener. Depends on
  iOS refetching the PAC mid-session, which iOS caches and nobody measured. Rejected.
- **C. A forwarder inside the XCTest runner, or the CoreDeviceProxy tunnel.** Unproven, serves only
  `127.0.0.1`, and would change WebDriverAgent. Rejected.

## Design

### Node

- **The route a phone's port follows** (`ios_listener.rs`, `PhoneState.route`) grows from
  "idle or a capture" to "idle, a capture, or a tunnel", still read and changed under the one
  lock, so a connection belongs to exactly one of them.
- **Tunnel mode, no capture.** For each new connection on the phone's port:
  - `CONNECT host:port` or an absolute-form `http://` request whose target the session's
    `TunnelDialer::allows` accepts is relayed through the tunnel (`TunnelDialer::dial`): raw bytes
    for `CONNECT`, the request rewritten to origin form with `Connection: close` for plain HTTP,
    as the Android tunnel proxy does today (`net_tunnel.rs`). Nothing is decrypted or recorded.
  - A target it does not accept is served exactly as idle (`idle_connect` / `idle_request`):
    the same guards, limits and silence.
  - A tunnel dial that fails answers `502` (plain HTTP or a failed `CONNECT`) and never retries
    direct.
- **Tunnel and capture.** Capture's `Upstream` gains a split: allowed targets through the
  `TunnelDialer`, the rest through today's iPhone direct upstream (`allow_private` from
  `XENON_IOS_CAPTURE_PRIVATE`, `OwnGuard::Live`). Android keeps `Upstream::Tunnel` for everything,
  as ADR-0025 decides (its other traffic is refused).
- **Attach and detach.** Starting a tunnel session attaches the tunnel to the phone's route and
  ends the phone's idle connections, as capture's attach does, so apps already running reconnect
  through the tunnel. Detaching (session end, lease end, cleanup or a fencing token that moved on)
  closes every connection the tunnel serves and returns the port to idle. The relay closing does
  not detach: the phone stays held for that session and allowed hosts answer 502 until it ends,
  because returning to idle would dial them direct.
- **What the Node offers.** An iPhone lists `network.tunnel` as a **device** capability exactly
  when it lists `network.capture` (set up, PAC fetched under the current CA, port up) **and**
  `XENON_IOS_CAPTURE_PRIVATE` is on. With it off the PAC sends private address literals, plain
  names and `*.local` `DIRECT` from the phone, so a staging host such as `10.1.2.3` or `staging`
  would never reach the Node; offering a tunnel then would promise what it cannot do (my call).
  The PAC itself is unchanged. A Node that serves
  `network` on an iPhone that is not set up fails the start with "the iPhone is not set up for
  network routing (xenon-node ios-capture-setup)".
- **No adb needed** (my call). The relay channel and its `TunnelDialer` are split from the
  Android `Network` (adb) struct in `automation.rs`, so a Mac Node serving only iPhones, with no
  adb, can serve an iPhone tunnel. Its Node-level `network.tunnel` in `supported_commands` is
  listed whenever it can open the relay, not only when adb is present.
- **The Node's own iOS refusal goes.** `automation.rs` refuses `network` on iOS ("unsupported")
  today, separately from the Hub; it is replaced by the set-up check above, and its tests change.
- **Allow-list matching** (my call). The target is the name the phone sent (the `CONNECT`
  authority or the absolute URL's host), normalised as the PAC normalises it (lower case, one
  trailing dot dropped), matched by `TunnelDialer::allows` against the tunnel's `HostRule`s with
  their port rules as on Android; no lookup on the Node. An IP the phone uses for an allowed name is
  a different target and is not tunnelled unless the IP itself is allowed.
- **Guards.** Tunnelled dials skip the Node's direct guards (`OwnGuard`, private-address refusal):
  the tester's client dials them and is the authority on what it dials, as on Android. Idle and
  direct-captured targets keep every guard they have today.
- **One session per phone.** A phone serves one session's route at a time; that session may ask
  for tunnel, capture or both. A second attach while one is held is refused as capture's is today
  ("already held by another session").
- **Ports and proxy flag.** `automation.start` for an iPhone with `ports` non-empty or
  `proxy: false` fails the start (the Hub refuses these first; this is the Node's own check).

### Hub

- `AutomationService`: the iOS refusal goes. In its place, for `platformName: iOS`:
  - `xenon:networkPorts` non-empty is refused (400, "xenon:networkPorts is not available on iOS:
    the phone sends localhost directly, see docs/adr/0025"), and `xenon:networkProxy: false` too;
  - a simulator (`xenon:deviceType: simulator`) is refused as capture's `captureRefusal` does;
  - when no iPhone of the caller's organisation lists `network.tunnel`, the request is refused at
    once (400, naming `xenon-node ios-capture-setup`) rather than queued to time out; one that is
    set up but busy is waited for (as capture does).
- Device matching: an iOS tunnel request needs the **device** capability `network.tunnel`
  (`reportedCapabilities`, read as `anyIphoneCaptures` does), added to the request's
  `xenon:capabilities` for iOS only, so Android matching is unchanged. The post-allocation check
  (`network_tunnel_unsupported`) today checks only the Node's `supported_commands` and requires
  Android; for an iPhone it checks the device capability instead. The device capability is what
  keeps an iPhone tunnel away from an older Node: an older Node never lists it on an iPhone, even
  when it lists Node-level `network.tunnel` for Android.
- The "no iPhone lists it" refusal is organisation-wide, as for capture: the relay goes through the
  Hub, so the Node the tester's client sits behind does not matter.
- Audit: the session's tunnel audit records `platform: ios` alongside what it records today.

### Documentation

- ADR-0025: the "Phone end: iOS" section is replaced by the decision above; "Not done: iOS" goes.
- ADR-0034's iPhone amendment: the port has three modes; the Node dials allowed hosts only through
  the tunnel.
- Feature catalogue INT-017: iOS built (proxy only, no ports). `docs/` page for testers that names
  the `localhost` limit and the setup command.

## Tests and acceptance

- Node unit tests (`ios_listener.rs`): an allowed `CONNECT` goes through a fake `TunnelDialer` and
  never dials direct; a refused or failed tunnel dial answers 502 with no direct dial; a
  not-allowed target is idle (and logs nothing); attach ends idle connections; detach ends tunnel
  connections and the next connection is idle; tunnel plus capture records allowed hosts as sent
  through the tunnel and others direct.
- Hub: `AutomationService` unit tests for each new refusal; the Postgres network-tunnel suite
  runs an iOS session through `FakeNode` with a device listing `network.tunnel`, and refuses one
  without.
- On the lab iPhone (00008150…): a tester's `xenon-tunnel` reaches a staging-like server on
  another machine by a name only that machine resolves; Safari loads it in a session; the same
  name fails with no tunnel; with capture on too, the HAR shows the request through the tunnel.

## Left to the builder

- How the route type is shaped in Rust (an enum, or capture and tunnel fields side by side), and
  how `TunnelDialer` is shared between Android's listener and the iPhone port.
- The exact wording of refusals beyond what is quoted above.
- Whether the "capability when set up" rule is one helper shared by `network.capture` and
  `network.tunnel`.
