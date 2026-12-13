# Android capture: user CA on real phones Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A real Android phone set up once with `xenon-node android-capture-setup` has its Chrome and debug-app HTTPS decrypted, and capturing sessions on it answer `reason: user_ca`.

**Architecture:** A small Node module keeps a per-serial record of which CA each phone was set up with (`<state>.android-capture.json`). The setup command pushes the CA and writes the record; `Network::install_ca` consults it when the emulator probe says `RealDevice`. A new optional protocol value `user_ca` carries the answer to the Hub, which accepts it in its reason allow-list.

**Tech Stack:** Rust (xenon-node, xenon-proto), JSON Schema + generated TS (core), TypeScript (hub), adb.

**Spec:** `docs/superpowers/specs/2026-12-14-android-capture-user-ca-design.md`

## Global Constraints

- Command: `xenon-node android-capture-setup --serial <serial>`; usage string `usage: xenon-node android-capture-setup --serial <serial>`.
- Phone path: `/sdcard/Download/xenon-capture-ca.crt` (PEM, the bytes of `<state>.capture-ca.pem`).
- Record file: `<state>.android-capture.json`, mode 0600, `{ "<serial>": { "ca_sha256": "<hex of SHA-256 of the CA DER>", "set_up_at": "<RFC 3339>" } }`, written under a lock, merged.
- Protocol value: `user_ca` (Rust `CaptureCaReason::UserCa`, `NotInstalled::UserCa` code `"user_ca"`). Answer stays `ca: not_installed` (`caInstalled` false).
- Emulator serials (`emulator-NNNN`) are refused by the setup command; emulator behaviour (XEN-136 mount) is unchanged.
- Nothing is installed or tapped on the phone by the Node; the session's start never fails because of the record.
- Protocol changes: edit `proto/node-v1/protocol.schema.json`, run `pnpm --filter @xenon-device-management/core proto:gen`, update `crates/xenon-proto`, add a fixture (AGENTS.md).

## Review Focus

- Setup run before the Node ever started (no `<state>.capture-ca.pem`): error "start the Node once first", nothing recorded. → Task 3 test.
- Serial not attached or `unauthorized`: error naming the state adb reports, nothing pushed or recorded. → Task 3 test.
- Push fails (no `/sdcard/Download`, storage locked): error, nothing recorded. → Task 3 test.
- Record file unreadable at a session's start: answer `real_device`, warn once, session continues. → Task 2 test.
- Two phones set up one after the other (or concurrently): both records kept. → Task 1 test.

---

### Task 1: The set-up record

**Files:**
- Create: `crates/xenon-node/src/android_capture.rs` (add `pub mod android_capture;` to `lib.rs`)
- Modify: `crates/xenon-node/src/ios_proxy.rs` (make `lock_file` `pub(crate)` for reuse)

**Interfaces:**
- Produces:
  - `pub fn records_path(state_path: &Path) -> PathBuf` → `state_path.with_extension("android-capture.json")`
  - `pub fn ca_sha256(der: &[u8]) -> String` (lowercase hex)
  - `pub fn record(path: &Path, serial: &str, ca_sha256: &str, at: SystemTime) -> anyhow::Result<()>` (lock, read-merge, write via temp + rename, 0600; an unreadable existing file is an error naming it, never overwritten)
  - `pub fn is_set_up(path: &Path, serial: &str, ca_sha256: &str) -> Result<bool>` (missing file → `Ok(false)`; unreadable → `Err`)

- [ ] **Step 1: Failing tests** in the module: `records_a_phone_and_finds_it_with_the_same_ca` (record then `is_set_up(.., same) == true`, `(.., other_sha) == false`, `(other_serial, ..) == false`); `keeps_every_phone` (record A then B, both true); `writes_the_file_0600`; `a_missing_file_is_not_set_up`; `an_unreadable_file_is_an_error_and_is_kept` (write `"{"`, `record` errs, file still `"{"`).
- [ ] **Step 2:** `cargo test -p xenon-node android_capture` → fails to compile.
- [ ] **Step 3:** Implement with `serde_json` and `sha2` (already dependencies; check `Cargo.toml`), reusing `ios_proxy::lock_file`.
- [ ] **Step 4:** Tests pass; `cargo clippy -p xenon-node --all-targets -- -D warnings`.
- [ ] **Step 5:** Commit `feat(capture): record Android phones set up for the capture CA`.

### Task 2: `user_ca` on the wire and at a session's start

**Files:**
- Modify: `proto/node-v1/protocol.schema.json` (reason enum and the `AutomationStartResult` description: add `user_ca` "a real Android phone set up with xenon-node android-capture-setup for this CA; only apps that trust user CAs are read")
- Regenerate: `packages/core/src/protocol/v1.generated.ts`
- Modify: `crates/xenon-proto/src/lib.rs` (`CaptureCaReason::UserCa`, `#[serde(rename = "user_ca")]`)
- Create: a fixture in `proto/node-v1/fixtures/` of an `automation.start` result with `capture {ca: "not_installed", reason: "user_ca"}`, named like its neighbours
- Modify: `crates/xenon-node/src/emulator_ca.rs` (`NotInstalled::UserCa`, code `"user_ca"`, maps to the proto value)
- Modify: `crates/xenon-node/src/net_tunnel.rs` (`Network` gains `user_ca_path: Option<PathBuf>` and `pub fn with_user_ca_records(self, path: PathBuf) -> Self`; `install_ca`: when the probe answers `RealDevice` and `is_set_up(path, serial, &ca_sha256(ca.cert_der()))` is `Ok(true)`, answer `UserCa`; `Err` → warn and `RealDevice`)
- Modify: `crates/xenon-node/src/hub.rs:115` (chain `.with_user_ca_records(android_capture::records_path(&config.state_path))`)
- Modify: `packages/hub/src/automation/AutomationService.ts:283` (`'user_ca'` in `CA_REASONS`)
- Test: `crates/xenon-node/src/net_tunnel.rs` tests; `packages/hub/test/integration/network-capture.pg.spec.ts`

**Interfaces:**
- Consumes: Task 1 `records_path`, `ca_sha256`, `is_set_up`, `record`.
- Produces: `NotInstalled::UserCa`, `CaptureCaReason::UserCa`.

- [ ] **Step 1: Failing tests.** Extend `answers_why_the_ca_was_not_installed_and_leaves_nothing` with a row: real serial `381103b720057ece` recorded with this CA's sha → `"user_ca"`. New `a_phone_set_up_for_another_ca_is_a_real_device` (recorded with `"00"` → `"real_device"`) and `an_unreadable_record_is_a_real_device` (file `"{"` → `"real_device"`). Hub: in `network-capture.pg.spec.ts`, a FakeNode start answering `reason: 'user_ca'` is audited with `caInstalled: false` and reason `user_ca` (follow the existing `no_root` case).
- [ ] **Step 2:** Run `cargo test -p xenon-node net_tunnel` and the Hub spec (with `XENON_TEST_DATABASE_URL`) → fail.
- [ ] **Step 3:** Implement the files above; `pnpm --filter @xenon-device-management/core proto:gen`.
- [ ] **Step 4:** `cargo test`, `pnpm --filter @xenon-device-management/core test` (stale-generation check), the Hub spec → pass.
- [ ] **Step 5:** Commit `feat(capture): say when a real Android phone was set up for the capture CA`.

### Task 3: The setup command

**Files:**
- Modify: `crates/xenon-node/src/android_capture.rs` (`run_setup`)
- Modify: `crates/xenon-node/src/main.rs` (doc comment beside line 50, dispatch beside `ios-capture-setup` at line 69/126, `android_capture_setup(args)` parsing `--serial`, `-h`)

**Interfaces:**
- Consumes: Task 1.
- Produces: `pub async fn run_setup(adb: &str, state_path: &Path, serial: &str) -> anyhow::Result<String>` (the text to print).

Order inside `run_setup`, each failure an error with nothing recorded:
1. `emulator-NNNN` serial → error "an emulator gets the CA in its system store for each capturing session; no setup needed".
2. `<state>.capture-ca.pem` missing → error "start the Node once first, so it makes its capture CA".
3. `adb -s <serial> get-state` ≠ `device` → error quoting what adb said (`unauthorized`, `offline`, not found).
4. `adb -s <serial> push <pem> /sdcard/Download/xenon-capture-ca.crt` fails → error with adb's message.
5. `adb -s <serial> shell am start -a android.settings.SECURITY_SETTINGS` fails → only a line in the output.
6. `record(...)`, then return the steps text: Settings › Security (Samsung: Biometrics and security › Other security settings) › Install from device storage (or Encryption & credentials › Install a certificate) › CA certificate › `Download/xenon-capture-ca.crt`; a screen lock may be asked for first; then the `network_security_config` snippet from the spec; then "run again after the Node's capture CA changes; a capturing session answers reason user_ca once set up".

- [ ] **Step 1: Failing tests** with a fake adb script (pattern of `emulator_ca::tests::FakeAdb`, or a small script in a tempdir recording its args): `sets_up_a_phone` (push args exact, record present, output contains `xenon-capture-ca.crt` and `debug-overrides`); `refuses_an_emulator`; `refuses_before_the_node_made_its_ca`; `refuses_an_unauthorized_phone` (get-state prints `unauthorized`, nothing pushed or recorded); `a_failed_push_records_nothing`; `settings_not_opening_still_sets_up`.
- [ ] **Step 2:** `cargo test -p xenon-node android_capture` → fails.
- [ ] **Step 3:** Implement; main.rs uses `config::node_name()` / `config::state_path()` and the adb path the Node uses (`XENON_ADB` or `adb`, as `Config` reads it).
- [ ] **Step 4:** `cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check`.
- [ ] **Step 5:** Commit `feat(capture): xenon-node android-capture-setup`.

### Task 4: Docs

**Files:**
- Modify: `docs/adr/0034-network-capture.md` (amendment "2026-12-14: a user CA on real Android phones": why, the command, the record, `user_ca` meaning "set up, not verified", what is read (Chrome, apps with the debug override) and not; the reason list at line 259 gains `user_ca`)
- Modify: `crates/xenon-node/README.md` (capture section: the command, the taps, the snippet)
- Modify: `AGENTS.md` (Network capture paragraph: one clause, "on a real Android phone set up with `xenon-node android-capture-setup`, Chrome and apps that trust user CAs (`reason: user_ca`)")

- [ ] **Step 1:** Write them; `pnpm exec prettier --check` on the three files.
- [ ] **Step 2:** Commit `docs(capture): user CA on real Android phones`.

### Task 5: Real-device acceptance (Galaxy S9+, `381103b720057ece`, Android 10)

Required by AGENTS.md for device I/O. Lab Node rebuilt from this branch (keep the `.pre-ios-capture` backups), Hub image rebuilt and pinned (memory: pin the tag).

- [ ] **Step 1:** Run the setup command; do the taps on the phone (the user); a capturing `/wd/hub` session answers `reason: user_ca` (audit).
- [ ] **Step 2:** Chrome to an HTTPS site: decrypted in `xe:getRequests` and in the HAR.
- [ ] **Step 3:** A debug app with the snippet: decrypted. The user's app's debug build if they give one; else a minimal app in `spikes/android-user-ca-app/` (one activity that GETs `https://example.com` with `HttpsURLConnection` on launch, `debuggable`, the snippet) built with the Android SDK already on the Mac.
- [ ] **Step 4:** An app without the snippet keeps working; its hosts show "did not accept the capture certificate" then "passed through".
- [ ] **Step 5:** Change the phone's `ca_sha256` in `<state>.android-capture.json` to `"00"`: the next capturing start answers `real_device`; run the setup command again to put it back.
- [ ] **Step 6:** Record results in `docs/superpowers/specs/2026-12-14-android-capture-user-ca-measurements.md`; `pnpm lint && pnpm test && cargo test && cargo clippy --all-targets -- -D warnings`; commit `test(capture): Android user CA accepted on a real phone`.
