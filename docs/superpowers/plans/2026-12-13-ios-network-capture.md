# iOS Network Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A real iPhone on a Mac mini Node is captured per Appium session exactly as an Android phone is: same `xenon:networkCapture`, same HAR, live view and access rules.

**Architecture:** Each set-up iPhone is permanently proxied, over Wi-Fi, to its own port on the Node through a per-phone PAC file the Node serves. A per-phone listener passes traffic through untouched while idle, and hands each connection to the existing `capture::Capture` engine while a capturing session holds the phone. The Hub only stops refusing iOS; device matching on the `network.capture` capability does the rest.

**Tech Stack:** Rust (tokio, hyper, the existing `crates/xenon-node/src/capture.rs`), TypeScript (Hub `automation/networkCapture.ts`), mocha + cargo test.

**Spec:** `docs/superpowers/specs/2026-12-13-ios-network-capture-design.md`

## Global Constraints

- New Node environment: `XENON_IOS_CAPTURE_BIND` (LAN address; unset = feature off, nothing changes), `XENON_IOS_CAPTURE_ALLOW` (CIDR list, required with `_BIND`), `XENON_IOS_CAPTURE_PORTS` (default `19100-19199`), `XENON_IOS_CAPTURE_PAC_PORT` (default `19099`), `XENON_IOS_CAPTURE_PRIVATE` (default on with `_BIND`; `0` off).
- Real iPhones only; simulators never get `network.capture`.
- Idle traffic is never decrypted, recorded or logged — not even host names.
- Always refused upstream, even with private allowed: loopback, link-local, cloud metadata, unspecified, multicast, and every address of the Node's own machine.
- No Node protocol change. Android path unchanged.
- PAC answers `PROXY <host>:<port>; DIRECT` so the phone stays online with the Node down.
- Comments say why; Rust `cargo fmt` and clippy `-D warnings` clean; TS Prettier.
- Commits: `type(scope): summary`, no attribution lines. Work on a new branch `rb/ios-network-capture` cut from `main`, not on `rb/session-page-design`.

## Review Focus

1. **The Node restarts mid-session** — the listener comes back idle; the phone falls back `DIRECT` meanwhile and nothing from the old session lands in a new one. Test in Task 4.
2. **Two iPhones capturing at once** — each port's entries land only in its own session's capture. Test in Task 4.
3. **A connection on a phone's port from an address other than the PAC fetcher** — refused (closed), never proxied. Test in Task 3.
4. **A host name resolving to the Node's own LAN address** (e.g. `<mac-mini>.local` typed into the app) — refused `refused_address` even with private allowed. Test in Task 2.
5. **The session ends while a decrypted connection is still open** — the connection is dropped from capture (not recorded into the next session), the HAR is uploaded. Test in Task 4.

---

### Task 0: Spike — does iOS fall back to DIRECT?

Throwaway, no product code. Decides whether the PAC design holds.

**Files:**
- Create: `spikes/ios-pac-fallback/serve.py` (a PAC server and a trivial forward proxy you can stop)
- Create: `docs/superpowers/specs/2026-12-13-ios-network-capture-measurements.md`

- [ ] **Step 1:** On the lab iPhone (`00008150…`, unlocked, auto-lock Never), set Wi-Fi → Configure Proxy → Automatic to the spike's PAC URL (`PROXY <mac>.local:<port>; DIRECT`).
- [ ] **Step 2:** Measure, with Safari and one app: (a) proxy up; (b) proxy port closed (connection refused); (c) proxy host black-holed (pf drop); (d) PAC server stopped after the phone loaded it; (e) PAC server down when the phone joins Wi-Fi. For each: does traffic work, after how many seconds, and does iOS go back to the proxy when it returns (and how soon).
- [ ] **Step 3:** Check `.local` resolution of the Mac mini from the phone, and whether iOS sends plain host names and private IPs to `FindProxyForURL` as the design assumes.
- [ ] **Step 4:** Record results in the measurements file. **If (b) or (c) leaves the phone offline for more than ~30 s, stop and bring it back to the user before Task 1** — the anti-goal "phone loses internet" would need a different design.
- [ ] **Step 5:** Commit: `git commit -m "spike(capture): iOS PAC fallback measured"`

### Task 1: Configuration and the setup record

**Files:**
- Modify: `crates/xenon-node/src/config.rs` (new fields, `from_env`)
- Create: `crates/xenon-node/src/ios_proxy.rs` (module; this task adds config parsing, port allocation and the setup record only)
- Modify: `crates/xenon-node/src/lib.rs` (`pub mod ios_proxy;`)
- Test: unit tests in `ios_proxy.rs`

**Interfaces:**
- Produces:
  - `pub struct IosProxyConfig { pub bind: IpAddr, pub allow: Vec<IpNet>, pub ports: RangeInclusive<u16>, pub pac_port: u16, pub allow_private: bool }`
  - `pub fn parse_config(env: impl Fn(&str) -> Option<String>) -> Result<Option<IosProxyConfig>>` — `None` when `XENON_IOS_CAPTURE_BIND` unset; error when `_BIND` set without `_ALLOW`, or a bad range.
  - `Config.ios_proxy: Option<IosProxyConfig>`
  - `pub struct Registry` persisted at `<state>.ios-proxy.json` (0600): per udid `{ port: u16, ca_sha256: String, pac_seen_at: Option<DateTime>, pac_addr: Option<IpAddr> }`.
  - `impl Registry { pub fn load(path) -> Result<Self>; pub fn port_for(&mut self, udid) -> Result<u16>; pub fn reset(&mut self, udid, ca_sha256: &str); pub fn pac_served(&mut self, udid, from: IpAddr, now); pub fn is_set_up(&self, udid, ca_sha256: &str) -> bool; pub fn prune(&mut self, now) ; pub fn save(&self) -> Result<()> }`
  - `pub fn ca_sha256(ca: &CaptureCa) -> String` (hex of the CA certificate DER).

- [ ] **Step 1: Write failing tests**
  - `parse_config_is_off_without_bind`: env empty → `Ok(None)`.
  - `parse_config_needs_allow_with_bind`: `_BIND=192.168.1.10` only → `Err`.
  - `parse_config_defaults`: `_BIND` + `_ALLOW=192.168.1.0/24` → ports `19100..=19199`, pac `19099`, `allow_private == true`; `_PRIVATE=0` → false.
  - `ports_are_stable_and_unique`: `port_for("a")` twice same; `port_for("b")` different; after `save`+`load` same; range of 2 ports and a third udid → `Err`.
  - `set_up_needs_pac_and_matching_ca`: after `reset(u, "x")` → `!is_set_up(u,"x")`; after `pac_served` → `is_set_up(u,"x")`, `!is_set_up(u,"y")`.
  - `prune_drops_unserved_for_30_days`: `pac_seen_at` 31 days old → gone; 29 days → kept.
  - `registry_file_is_0600` (unix).
- [ ] **Step 2:** Run `cargo test -p xenon-node ios_proxy` — FAIL (module missing).
- [ ] **Step 3:** Implement. `ipnet` is already a dependency? If not, add `ipnet` to `crates/xenon-node/Cargo.toml` (check `cargo deny` passes). Write the file atomically (temp + rename) like `state.rs`.
- [ ] **Step 4:** Run the tests — PASS; `cargo clippy -p xenon-node --all-targets -- -D warnings`.
- [ ] **Step 5:** Commit `feat(node): iOS capture configuration and per-phone ports`.

### Task 2: The PAC file and the upstream guard

**Files:**
- Modify: `crates/xenon-node/src/ios_proxy.rs`
- Modify: `crates/xenon-node/src/capture.rs` (`refused_address` gains the Node's own addresses; `CaptureConfig.allow_private` stops being test-only)
- Test: unit tests in both

**Interfaces:**
- Consumes: `IosProxyConfig`, `Registry` (Task 1).
- Produces:
  - `pub const APPLE_HOSTS: &[&str]` — start with `*.apple.com`, `*.icloud.com`, `*.mzstatic.com`, `*.push.apple.com`, `*.apple-cloudkit.com`, `*.icloud-content.com`, `*.cdn-apple.com`; extend from Task 0's idle-phone observations.
  - `pub fn pac_for(proxy_host: &str, port: u16, private_through_proxy: bool) -> String`
  - `pub fn serve_pac(config: Arc<IosProxyConfig>, registry: Arc<Mutex<Registry>>, proxy_host: String) -> JoinHandle<()>` — HTTP on `bind:pac_port`, path `/ios/<udid>.pac`, `Content-Type: application/x-ns-proxy-autoconfig`; unknown udid 404; caller outside `allow` closed; records `pac_served(udid, peer)` and saves.
  - `capture::refused_address(addr, allow_private, own: &[IpAddr]) -> Option<&'static str>` — `own` refused always. Existing callers pass `&[]` except the iOS path.
  - `pub fn own_addresses() -> Vec<IpAddr>` (the machine's interface addresses, via `if-addrs` or `getifaddrs`; refreshed per new connection is fine).

- [ ] **Step 1: Write failing tests**
  - `pac_sends_apple_direct`: evaluate the PAC's rules (test the Rust-side rule table, not JS) — `gateway.icloud.com` → `DIRECT`.
  - `pac_sends_private_through_proxy_when_allowed`: `10.0.0.5`, `staging` (plain name), `build.local` → `PROXY mac.local:19100; DIRECT`; with `private_through_proxy=false` → `DIRECT`.
  - `pac_keeps_the_mac_mini_direct`: `mac.local` and loopback → `DIRECT`.
  - `pac_text_is_valid_javascript_shape`: contains `function FindProxyForURL(url, host)` and every returned proxy string ends with `; DIRECT`.
  - `pac_server_records_the_fetcher` / `pac_server_refuses_outside_allow` / `pac_server_404s_unknown_udid` (bind to 127.0.0.1 with allow `127.0.0.0/8` vs `10.0.0.0/8`).
  - `own_addresses_are_refused_even_with_private`: `refused_address(192.168.1.10, true, &[192.168.1.10])` → `Some`; `192.168.1.11` → `None`.
  - Existing `refused_address` tests still pass with `&[]`.
- [ ] **Step 2:** `cargo test -p xenon-node ios_proxy capture::` — new tests FAIL.
- [ ] **Step 3:** Implement. Generate the PAC from the same rule table the tests check (`shExpMatch`, `isPlainHostName`, `isInNet` for 10/8, 172.16/12, 192.168/16, 100.64/10; never `dnsResolve` — slow on iOS). Update every `refused_address` caller.
- [ ] **Step 4:** Tests PASS; clippy clean.
- [ ] **Step 5:** Commit `feat(node): per-phone PAC files and the Node's own addresses refused`.

### Task 3: The per-phone listener (idle pass-through)

**Files:**
- Modify: `crates/xenon-node/src/ios_proxy.rs`
- Modify: `crates/xenon-node/src/capture.rs` (expose one connection's entry point)
- Test: unit tests in `ios_proxy.rs`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - In `capture.rs`: `pub async fn serve_one(self: Arc<Self>, phone: TcpStream, upstream: Upstream)` (the body of `serve`'s accept loop, made public), and `pub enum Upstream` made `pub` with a constructor `Upstream::direct(allow_private: bool, own: Vec<IpAddr>)`.
  - `pub struct PhoneProxies` — `pub fn start(config, registry, own) -> Arc<Self>` binds one listener per udid in the registry and per new udid on `ensure(udid)`; `pub fn ensure(&self, udid) -> Result<u16>`; `pub fn attach(&self, udid, capture: Arc<Capture>) -> Result<AttachGuard>`; `pub fn connections_seen(&self, udid) -> u64`.
  - `AttachGuard` detaches on drop.
  - Idle: `CONNECT` → raw TCP after the guard; absolute-URI HTTP → forwarded through hyper with the guard; no `tracing` line carries the host.
  - Each port accepts only from the registry's `pac_addr` for that udid, and only inside `allow`; anything else is closed with no answer.

- [ ] **Step 1: Write failing tests** (all on 127.0.0.1 with test upstreams, `allow_private` true, `own` empty)
  - `idle_connect_is_passed_through_untouched`: a TLS echo upstream; bytes round-trip; nothing recorded anywhere.
  - `idle_plain_http_is_forwarded`.
  - `idle_logs_no_host`: capture logs with a `tracing` test subscriber; assert the upstream host string never appears.
  - `port_refuses_an_address_other_than_the_pac_fetcher` (Review Focus 3): `pac_addr` set to `127.0.0.2`, connect from `127.0.0.1` → closed, upstream never dialled.
  - `idle_refuses_the_nodes_own_address` (Review Focus 4): `own=[127.0.0.1]`, `allow_private` true → `502`/closed and no dial.
- [ ] **Step 2:** `cargo test -p xenon-node ios_proxy` — FAIL.
- [ ] **Step 3:** Implement. The listener holds `ArcSwapOption<Capture>` (or `Mutex<Option<Arc<Capture>>>`) read once per accepted connection: `Some` → `capture.serve_one(...)`, `None` → idle pass-through.
- [ ] **Step 4:** Tests PASS; clippy clean.
- [ ] **Step 5:** Commit `feat(node): per-iPhone proxy listener, passing through while idle`.

### Task 4: Capturing an iOS session

**Files:**
- Modify: `crates/xenon-node/src/automation.rs` (`launch`: the `if self.network.is_none()` bail and `start_capture` path become Android-only; iOS attaches to `PhoneProxies`)
- Modify: `crates/xenon-node/src/hub.rs` (build `Registry`, `PhoneProxies`, the PAC server when `config.ios_proxy` is set; pass to `Automation`)
- Modify: `crates/xenon-node/src/capture.rs` (`Capture::warn_no_traffic(&self)` adding a HAR `log.comment`, and the "connections open before" comment)
- Test: unit tests in `ios_proxy.rs`; an automation-level test if `automation.rs` has a fake-Appium harness (follow the existing capture tests there)

**Interfaces:**
- Consumes: `PhoneProxies::attach`, `connections_seen` (Task 3).
- Produces: the session's `CaptureRun` for iOS holds the `AttachGuard`; dropping it at the session's end (or failed start) detaches before `upload_har`.
  - HAR comments (exact text):
    - no traffic: `"No connection from the phone reached the Node's proxy during this session. Check that the phone is on Wi-Fi (not cellular) and that its Wi-Fi proxy is set to Automatic with its Xenon PAC URL. If the phone changed address since it fetched its PAC file, turn its Wi-Fi off and on so it fetches it again."`
    - always on iOS: `"Connections the phone opened before the capture began are not included."`

- [ ] **Step 1: Write failing tests**
  - `attached_capture_records_and_detached_does_not`: attach, one plain HTTP request → 1 entry; drop guard, another request → still 1 entry.
  - `two_phones_capture_into_their_own_sessions` (Review Focus 2).
  - `restart_comes_back_idle` (Review Focus 1): build `PhoneProxies` from a saved registry with no attach → requests pass through, no capture exists.
  - `session_end_drops_open_connections_from_capture` (Review Focus 5): a keep-alive connection opened under capture; detach; a second request on the same connection is not recorded in that capture (close the connection on detach is acceptable and simpler — pick one and assert it).
  - `har_warns_when_nothing_reached_the_proxy`: capture with zero connections → `log.comment` equals the exact text above.
  - In `automation.rs`: an iOS start with capture on a phone not `is_set_up` → `Err` "this iPhone is not set up for network capture" (never starts uncaptured).
- [ ] **Step 2:** `cargo test -p xenon-node` — new tests FAIL.
- [ ] **Step 3:** Implement. Start order on iOS: create `Capture`, `attach` before Appium starts (so the app's first requests are seen), keep the guard in `CaptureRun`. Cleanup only checks nothing is attached.
- [ ] **Step 4:** `cargo test -p xenon-node` PASS; clippy clean.
- [ ] **Step 5:** Commit `feat(node): capture an iPhone's traffic for a session that asks`.

### Task 5: The capability and the setup command

**Files:**
- Modify: `crates/xenon-node/src/capabilities.rs` (~line 280: list `capture::CAPABILITY` for a real iPhone when `ios_proxy::is_set_up(udid)`)
- Modify: `crates/xenon-node/src/ios_proxy.rs` (`pub fn is_set_up(udid) -> bool` reading a process-wide snapshot, as `emulator_ca::supported` does with its `static SUPPORTED`)
- Modify: `crates/xenon-node/src/main.rs` (subcommand `ios-capture-setup --udid <udid> [--out <dir>]`)
- Test: unit tests in `capabilities.rs` and `ios_proxy.rs`

**Interfaces:**
- Produces:
  - `pub fn mobileconfig(ca_der: &[u8], udid: &str) -> String` — a plist with one `com.apple.security.root` payload, `PayloadIdentifier` `dev.xenon.capture-ca.<node name>`, fixed `PayloadUUID` derived from the CA hash (so reinstalling replaces, not duplicates).
  - Setup prints: the port, `http://<host>.local:<pac_port>/ios/<udid>.pac`, the path of `<udid>-capture-ca.mobileconfig`, and the four phone steps from the spec; calls `Registry::reset(udid, ca_sha256)`. Works without a Hub connection and without a lease.
  - At Node start, `hub.rs` calls `Registry::prune(now)` and saves, so a phone whose PAC this Node has not served for 30 days (moved to another Node) is dropped.
  - When the CA's hash no longer matches a record, the Node logs once per udid at start: `"iPhone <udid> was set up with an older capture CA; run xenon-node ios-capture-setup --udid <udid> and trust the new profile"`.

- [ ] **Step 1: Write failing tests**
  - `iphone_set_up_lists_network_capture` / `iphone_not_set_up_does_not` / `simulator_never_lists_network_capture` / `android_unchanged`.
  - `mobileconfig_carries_only_the_ca`: parse with `plist` crate (or string asserts): one payload, type `com.apple.security.root`, `PayloadContent` equals the DER; no Wi-Fi or proxy payload.
  - `mobileconfig_uuid_is_stable_for_one_ca`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check` PASS.
- [ ] **Step 5:** Commit `feat(node): offer network capture on set-up iPhones, and their setup command`.

### Task 6: The Hub stops refusing iOS

**Files:**
- Modify: `packages/hub/src/automation/networkCapture.ts:147-150` (drop the iOS branch of `captureRefusal`)
- Test: `packages/hub/test/automation/plugin-compat.spec.ts` (near line 390)

- [ ] **Step 1: Write failing tests**
  - `captureRefusal({ platformName: 'iOS' })` → `null`.
  - `captureRefusal({ platformName: 'iOS', 'xenon:networkProfile': 'Offline' })` still refuses.
  - An AutomationService test (follow the existing capture-capability test that checks `xenon:capabilities` gains `network.capture`) for an iOS create: the requirement is added, so a FakeNode iPhone without the capability is not matched and the create is refused as for Android.
- [ ] **Step 2:** `pnpm --filter @xenon-device-management/hub exec mocha --no-config -r ts-node/register -r ./test/support/supertestLoopback.ts --exit test/automation/plugin-compat.spec.ts` — FAIL.
- [ ] **Step 3:** Remove the branch.
- [ ] **Step 4:** Same command PASS; `pnpm lint`.
- [ ] **Step 5:** Commit `feat(hub): network capture on iPhones that offer it`.

### Task 7: Documents

**Files:**
- Modify: `docs/adr/0034-network-capture.md` (amendment "2026-12-13: iPhones", from the spec and Task 0's measurements; Consequences loses "iOS"; records the Node dialling private targets for iPhones)
- Modify: `docs/adr/0025-private-network-tunnels.md` (the "no proxy on an iPhone" note points to the amendment)
- Modify: `docs/spec/feature-catalogue.md` DBG-009/010/011 rows
- Modify: `AGENTS.md` (network-capture bullet: iPhones via per-phone PAC; Node environment list: the five `XENON_IOS_CAPTURE_*` variables)
- Modify: `crates/xenon-node/README.md` (setup section: the command and the four phone steps, cellular off, re-run after a CA change or a move to another Node)

- [ ] **Step 1:** Write the changes.
- [ ] **Step 2:** `pnpm exec prettier --check docs AGENTS.md` PASS.
- [ ] **Step 3:** Commit `docs(capture): iPhones captured through a per-phone proxy`.

### Task 8: Real-device acceptance

Required by AGENTS.md for device I/O. On the lab iPhone (`00008150…`), a Node with `XENON_IOS_CAPTURE_*` set, a local Hub.

- [ ] **Step 1:** Run `xenon-node ios-capture-setup --udid <udid>`; do the phone steps; confirm the Devices page lists `network.capture` for it.
- [ ] **Step 2:** A `/wd/hub` session with `xenon:networkCapture: true` that opens Safari to an HTTPS site: decrypted entries in the live view and in the HAR on the session page.
- [ ] **Step 3:** An app that pins (any App Store app known to pin) shows `not_decrypted` and keeps working.
- [ ] **Step 4:** Stop the Node: the phone still loads pages within Task 0's measured time; start it: capture works again.
- [ ] **Step 5:** Wi-Fi off during a capturing session: the HAR carries the "No connection…" comment.
- [ ] **Step 6:** An internal host on the LAN (any private-address HTTP server) is captured; the Mac mini's own address is refused.
- [ ] **Step 7:** Record results in the measurements file; `pnpm lint && pnpm test && cargo test && cargo clippy --all-targets -- -D warnings`; commit `test(capture): iPhone capture accepted on a real phone`.
