# Private-network tunnel on real iPhones Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `xenon:networkTunnel` on a set-up real iPhone sends the phone's connections to the tunnel's allowed hosts through the tester's `xenon-tunnel`, everything else as idle.

**Architecture:** The per-phone iPhone proxy port (`ios_listener.rs`) gains a tunnel next to its capture: capture's `Upstream` gets a split variant (allowed hosts through the `TunnelDialer`, the rest direct), and a tunnel-only session serves the phone through the existing idle handler with that split upstream. The relay is started without the Android `Network` (adb). The Hub matches iOS tunnel requests on a per-device `network.tunnel` capability the Node lists only on set-up iPhones with private routing on.

**Tech Stack:** Rust (tokio, hyper) in `crates/xenon-node`; TypeScript (Express, mocha) in `packages/hub`.

**Spec:** `docs/superpowers/specs/2026-12-15-ios-network-tunnel-design.md`

## Global Constraints

- An allowed host is never dialled from the Node: a failed tunnel dial is a 502 to the phone, never a direct retry.
- Not-allowed traffic during a tunnel session is served exactly as idle: same guards, limits, and no logging of hosts or bytes.
- Tunnelled dials skip the Node's direct guards (`OwnGuard`, private-address refusal); idle and direct dials keep them.
- iOS refusals, before any lease: `xenon:networkPorts` non-empty → 400 `xenon:networkPorts is not available on iOS: the phone sends localhost directly, see docs/adr/0025`; `xenon:networkProxy: false` → 400; simulator → 400; no iPhone of the organisation lists `network.tunnel` → 400 naming `xenon-node ios-capture-setup`.
- An iPhone lists device capability `network.tunnel` exactly when it lists `network.capture` and `XENON_IOS_CAPTURE_PRIVATE` is on.
- Android behaviour is unchanged (its non-allowed traffic stays refused; its matching stays Node-level).
- No protocol schema change.
- One session's route per phone; a second attach is refused.
- Rust: `cargo fmt`, clippy clean with `-D warnings`. TS: Prettier, ESLint.

## Review Focus

- A tunnel session's connection still open when the session ends: it must close, and the next connection must be idle (Task 2 test `detach_ends_tunnel_connections_and_the_next_is_idle`).
- An allowed host named with different case or a trailing dot (`Staging.Internal.`) must go through the tunnel, not out direct (Task 1 test `split_upstream_normalises_the_host`).
- The relay closing mid-session (tester's client gone): allowed hosts must get 502, never direct (Task 2 test `a_closed_relay_answers_502_and_never_dials_direct`).
- An older Node whose iPhone does not list `network.tunnel` must never be handed an iPhone tunnel session (Task 4 pg test `ends an iOS session whose iPhone does not list network.tunnel`).
- A Mac Node with no adb must still serve an iPhone tunnel (Task 3 test `an_iphone_tunnel_starts_without_adb`).

---

### Task 1: A split upstream

**Files:**
- Modify: `crates/xenon-node/src/capture.rs` (enum `Upstream`, `Upstream::dial`, ~779-860)
- Test: `crates/xenon-node/src/capture.rs` (tests module)

**Interfaces:**
- Produces: `Upstream::Split { tunnel: TunnelDialer, direct: Box<Upstream> }` and `Upstream::split(tunnel: TunnelDialer, direct: Upstream) -> Upstream`. `dial` routes to `tunnel` when `tunnel.allows(host, port)`, else to `direct`; a tunnel failure is `Failure { kind: "tunnel", .. }` and is never retried direct.
- Test helper (in `net_tunnel.rs`, `#[cfg(test)]`): `TunnelDialer::fake(hosts: &[&str]) -> (TunnelDialer, FakeRelayEnd)` if no such helper exists; reuse one if it does.

- [ ] **Step 1: Write the failing tests**

```rust
#[tokio::test]
async fn split_upstream_sends_allowed_hosts_through_the_tunnel() {
    // fake relay allowing "staging.internal:443"; direct = Upstream::direct(true, OwnGuard::Fixed(vec![]))
    // dial("staging.internal", 443) -> the fake relay sees OPEN "staging.internal:443"; no TCP connect made
}
#[tokio::test]
async fn split_upstream_sends_other_hosts_direct() {
    // dial("127.0.0.1", <local listener port>) with OwnGuard::Off-equivalent -> the local listener accepts; relay sees nothing
}
#[tokio::test]
async fn split_upstream_never_retries_a_failed_tunnel_dial_direct() {
    // relay answers the OPEN with a refusal; a local listener named by the same host never accepts;
    // result is Err(Failure { kind: "tunnel", .. })
}
#[tokio::test]
async fn split_upstream_normalises_the_host() {
    // dial("Staging.Internal.", 443) goes through the tunnel
}
```

- [ ] **Step 2: Run them to verify they fail**

Run: `cargo test -p xenon-node split_upstream`
Expected: FAIL to compile (`Upstream::Split` not defined).

- [ ] **Step 3: Add `Upstream::Split` and its `dial` arm**

`send_upstream` already takes `&Upstream`; check that nothing in it matches `Upstream::Tunnel` by name in a way `Split` must also satisfy (e.g. "no DNS timing through a tunnel": for `Split` it depends on the branch taken).

- [ ] **Step 4: Run them to verify they pass**

Run: `cargo test -p xenon-node split_upstream && cargo test -p xenon-node capture`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(node): a capture upstream that sends a tunnel's hosts through it and the rest direct"`

### Task 2: A tunnel on the iPhone's port

**Files:**
- Modify: `crates/xenon-node/src/ios_listener.rs` (`Route`, `attach`, `AttachGuard`, `accept`, `PhoneProxies::capture`, `PhoneCapture`)
- Test: `crates/xenon-node/src/ios_listener.rs` (tests module)

**Interfaces:**
- Consumes: `Upstream::split` (Task 1).
- Produces: `PhoneProxies::hold(self: &Arc<Self>, udid: &str, capture: Option<Arc<Capture>>, tunnel: Option<TunnelDialer>) -> Result<PhoneHold>` (at least one of the two `Some`), replacing `capture(...)`; `PhoneHold::finish(self)` (async, as `PhoneCapture::finish`; the no-traffic warning only when there is a capture). `PhoneCapture` is renamed `PhoneHold`; callers updated.
- `Route` becomes `{ capture: Option<Arc<Capture>>, tunnel: Option<TunnelDialer>, idle: CancellationToken, held: CancellationToken }`. `held` ends a tunnel-only session's connections at detach. A phone is "held" when `capture` or `tunnel` is `Some`; a second `hold` is refused with `the phone is already held by another session`.
- In `accept`: capture present → `capture.serve_one(stream, upstream)` where upstream is `Upstream::split(tunnel, base)` when a tunnel is held, else `base`. Tunnel only → `idle(stream, Upstream::split(tunnel, base), held_token, slot, timeout)`. Neither → today's idle.

- [ ] **Step 1: Write the failing tests**

```rust
#[tokio::test] async fn a_held_tunnel_relays_allowed_connects_and_never_dials_them_direct() {}
#[tokio::test] async fn a_held_tunnel_passes_other_hosts_as_idle_and_logs_nothing() {}   // like idle_logs_no_host
#[tokio::test] async fn a_closed_relay_answers_502_and_never_dials_direct() {}
#[tokio::test] async fn hold_ends_the_phones_idle_connections() {}                       // like attach_ends_the_phones_idle_connections
#[tokio::test] async fn detach_ends_tunnel_connections_and_the_next_is_idle() {}
#[tokio::test] async fn tunnel_and_capture_record_allowed_hosts_through_the_tunnel() {}  // HAR entry's connect shows no dns (tunnel), another host has dns
#[tokio::test] async fn a_second_hold_is_refused() {}
```

Each asserts on a fake relay (the OPEN it saw, or none) and on a local upstream listener (accepted or not), as the existing idle tests do.

- [ ] **Step 2: Run them to verify they fail**

Run: `cargo test -p xenon-node ios_listener`
Expected: FAIL to compile (`hold` not defined).

- [ ] **Step 3: Implement `hold`, the new `Route` and the `accept` dispatch**

Detach (drop of the guard) clears `capture` and `tunnel` only if they are still this hold's (`Arc::ptr_eq` for capture; keep a hold id for the tunnel), cancels `held` and replaces it. Existing capture tests keep passing through `hold(udid, Some(capture), None)`.

- [ ] **Step 4: Run them to verify they pass**

Run: `cargo test -p xenon-node ios_listener && cargo test -p xenon-node automation`
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(node): an iPhone's port carries a session's tunnel beside its capture"`

### Task 3: The Node starts an iPhone tunnel, and offers it

**Files:**
- Modify: `crates/xenon-node/src/net_tunnel.rs` (relay start split out of `Network::start`)
- Modify: `crates/xenon-node/src/automation.rs` (~741-755 the iOS refusal, ~1060-1110 start path, `start_network` ~1388)
- Modify: `crates/xenon-node/src/ios_proxy.rs` (a process-wide "private through proxy" flag beside `is_set_up`)
- Modify: `crates/xenon-node/src/capabilities.rs` (~280-290)
- Test: the same files' tests modules

**Interfaces:**
- Consumes: `PhoneProxies::hold` (Task 2).
- Produces:
  - `net_tunnel::TunnelRelay::start(hosts: Vec<HostRule>, socket: HubSocket) -> TunnelRelay` with `dialer(&self) -> TunnelDialer` and `async stop(self)`; `Network::start` uses it internally (Android unchanged).
  - `ios_proxy::note_private(on: bool)` and `ios_proxy::private_through_proxy() -> bool`, set where the iPhone proxies are served from `IosProxyConfig::allow_private`.
  - `pub const IOS_NOT_SET_UP_FOR_ROUTING: &str = "the iPhone is not set up for network routing (xenon-node ios-capture-setup)"` in `automation.rs`.
  - `capabilities.rs`: a real, set-up iPhone with `private_through_proxy()` lists `net_tunnel::CAPABILITY` (`network.tunnel`) as a device capability; Android devices do not (their tunnel stays Node-level).
- Start path for an iPhone with `network`: refuse `ports` non-empty or `proxy: false` (`invalid_params`); refuse when not set up or private routing off (`IOS_NOT_SET_UP_FOR_ROUTING`); open the channel (the part of `start_network` before `network.start`, made independent of `self.network`), `TunnelRelay::start`, then `proxies.hold(udid, capture, Some(relay.dialer()))` before Appium; the session's end stops the relay after the hold finishes.

- [ ] **Step 1: Write the failing tests**

```rust
// automation.rs
#[tokio::test] async fn an_iphone_tunnel_starts_without_adb() {}            // Automation without with_network; FakeHub net channel; hold is taken
#[tokio::test] async fn an_iphone_tunnel_with_ports_is_refused() {}
#[tokio::test] async fn an_iphone_tunnel_on_a_phone_not_set_up_is_refused() {}   // message contains IOS_NOT_SET_UP_FOR_ROUTING
#[tokio::test] async fn an_iphone_tunnel_and_capture_hold_the_phone_together() {}
// capabilities.rs
#[test] fn a_set_up_iphone_lists_network_tunnel_only_with_private_routing() {}
#[test] fn android_devices_do_not_list_network_tunnel() {}
```

Remove or rewrite the test asserting `network tunnels are not available on iOS`.

- [ ] **Step 2: Run them to verify they fail**

Run: `cargo test -p xenon-node iphone_tunnel && cargo test -p xenon-node network_tunnel`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the Node's whole suite and lints**

Run: `cargo test -p xenon-node && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check`
Expected: PASS, no warnings.

- [ ] **Step 5: Commit**

`git commit -m "feat(node): serve a private-network tunnel on a set-up iPhone"`

### Task 4: The Hub lets iPhones have a tunnel

**Files:**
- Modify: `packages/hub/src/automation/AutomationService.ts` (~1210-1240 pre-lease checks, ~1340-1360 post-allocation check, `anyIphoneCaptures` ~3816, tunnel audit)
- Test: `packages/hub/test/integration/network-tunnels.pg.spec.ts` (and the unit spec that covers `AutomationService` refusals, if one exists for tunnels)

**Interfaces:**
- Consumes: device capability `network.tunnel` on iPhones (Task 3).
- Produces: `private async anyIphoneOffers(orgId: string, capability: string): Promise<boolean>` replacing `anyIphoneCaptures` (capture calls it with `CAPTURE_CAPABILITY`). Constant `NO_IPHONE_TUNNELS = 'No iPhone here is set up for network tunnels: run xenon-node ios-capture-setup --udid <udid> on its Node (with XENON_IOS_CAPTURE_PRIVATE on) and follow the steps it prints (docs/adr/0025)'`.
- iOS request with a tunnel: the Global Constraints refusals, in that order, then `NETWORK_TUNNEL_CAPABILITY` added to `xenon:capabilities` (iOS only). Post-allocation: Android as today; iOS needs the device's `reportedCapabilities` to include `network.tunnel`, else `the iPhone does not serve network tunnels` → `network_tunnel_unsupported`.
- Audit of the tunnel's use adds `platform` (`android` | `ios`).

- [ ] **Step 1: Write the failing tests** (in `network-tunnels.pg.spec.ts`, rewriting the iOS part of `refuses an owner whose client is not attached, iOS, and ports outside the allowlist`)

```ts
it('refuses iOS tunnel sessions with ports, with networkProxy false, on a simulator, or with no iPhone set up', ...)
// each: status 400 and the message from Global Constraints; no lease taken
it("routes an iPhone's stream to the owner's client when the iPhone lists network.tunnel", ...)
// FakeNode inventory iphone-tun with capabilities ['network.capture','network.tunnel']; same assertions as the Android relay test
it('ends an iOS session whose iPhone does not list network.tunnel', ...)
// iPhone with network.tunnel matched, then a second iPhone without it forced as the grant (or capability removed before allocation): network_tunnel_unsupported, not quarantined
```

- [ ] **Step 2: Run to verify they fail**

Run (with the throwaway Postgres from AGENTS.md):
`XENON_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/postgres pnpm --filter @xenon-device-management/hub exec mocha --no-config -r ts-node/register -r ./test/support/supertestLoopback.ts --exit test/integration/network-tunnels.pg.spec.ts`
Expected: FAIL on the new cases.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run to verify they pass, plus the capture suite and lint**

Run the command above, then the same for `test/integration/network-capture.pg.spec.ts`, then `pnpm lint`.
Expected: PASS.

- [ ] **Step 5: Commit**

`git commit -m "feat(hub): private-network tunnels on iPhones set up for routing"`

### Task 5: Documentation

**Files:**
- Modify: `docs/adr/0025-private-network-tunnels.md` (replace "Phone end: iOS (not built; not shown possible)"; the Hub's "isn't iOS" check; "Not done: iOS")
- Modify: `docs/adr/0034-network-capture.md` (iPhone amendment: the port's three modes; allowed hosts only through the tunnel)
- Modify: `docs/spec/feature-catalogue.md` (INT-017 notes: iOS built, proxy only, no ports, needs `XENON_IOS_CAPTURE_PRIVATE`)
- Modify: `packages/tunnel/README.md` (line 37 "Android only": an iOS example; the `localhost` limit; setup command; the Node-down `DIRECT` fallback)
- Modify: `AGENTS.md` (the "Private-network tunnels" bullet: "Not on iOS" → iPhones set up for capture, proxy only)

- [ ] **Step 1: Edit the five files**, wording from the spec's Design and Known limit sections.
- [ ] **Step 2: Check** `pnpm exec prettier --check docs AGENTS.md packages/tunnel/README.md`. Expected: clean.
- [ ] **Step 3: Commit** `git commit -m "docs: private-network tunnels on real iPhones"`

### Task 6: On the lab iPhone

Not a code task; run after the branch is deployed to the lab (Node rebuilt from the branch, Hub image built and pinned per the lab's redeploy notes).

- [ ] Start a staging-like HTTP server on another machine on the LAN (or a container), reachable by a name only the tester's machine resolves (an `/etc/hosts` entry on the machine running `xenon-tunnel`).
- [ ] `xenon-tunnel` with `--allow <name>:80`; an Appium Safari session on the iPhone with `xenon:networkTunnel` loads `http://<name>/` and shows the server's page.
- [ ] Without the tunnel, the same URL fails.
- [ ] With `xenon:networkCapture` as well, the HAR holds the request, its `connect` with no DNS time.
- [ ] After the session, another site still loads on the phone (back to idle). Release the lease; 0 leases active.
