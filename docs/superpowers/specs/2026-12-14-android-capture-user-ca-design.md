# Android network capture: read HTTPS on real phones (user CA)

Approved approach: A, 2026-12-14. Builds on ADR-0034 and the iPhone work (PR #232), whose kept
`<state>.capture-ca.pem` makes the Node's CA stable across restarts.

## Why

Tests on real Android phones need their HTTPS readable to debug failures, as on iPhones. Today a
capturing session on a real Android phone records only plain HTTP and the hosts of HTTPS
connections: the Node installs no CA there and answers `capture {ca: false, reason: real_device}`.

## Goals

- HTTPS from **Chrome** and from **our own app's debug build** is decrypted on a real Android
  phone that was set up once.
- Setting a phone up is one command plus a few taps, like `xenon-node ios-capture-setup`.
- A session's start answer and audit say truthfully whether the phone was set up.

## Non-goals and anti-goals

- No reading of other companies' apps (no APK re-signing, no root, no Frida). They keep working,
  passed through unread, as pinned apps do on iPhones.
- Nothing installed on a phone without a person doing it: the lab includes personal phones.
- No automatic tapping through Settings (every manufacturer's screens differ; Android 11+ refuses a
  CA install started by an app).
- Emulators keep their system-store mount (XEN-136) unchanged.

## Approaches

- **A. Setup command (chosen).** `xenon-node android-capture-setup --serial <serial>` pushes the
  CA and prints the steps; the Node records the phone as set up and the start answer says so.
  One manual step per phone.
- B. Docs only. Cheaper, but the start answer keeps saying `real_device`, and the person finds and
  pushes the certificate by hand each time.
- C. The Node taps through Settings with UiAutomator. Fragile across manufacturers and blocked on
  Android 11+. Rejected.

## Design

**Command** (`crates/xenon-node`, beside `ios-capture-setup` in `main.rs`):
`xenon-node android-capture-setup --serial <serial>`.

1. Checks the serial is a real phone attached over USB (`adb -s <serial> get-state` = `device`;
   refuses an `emulator-NNNN` serial with a message pointing at the emulator mount).
2. Pushes the Node's CA certificate (`<state>.capture-ca.pem`, PEM) to
   `/sdcard/Download/xenon-capture-ca.crt`.
3. Opens the phone's security settings (`am start -a android.settings.SECURITY_SETTINGS`; a
   failure here is only a warning).
4. Records the phone in `<state>.android-capture.json`: `{ "<serial>": { "ca_sha256", "set_up_at" } }`,
   0600, merged under a lock like the iPhone registry.
5. Prints the steps: Settings › Security (Samsung: Biometrics and security › Other security
   settings) › Install from device storage / Install a certificate › **CA certificate** › pick
   `xenon-capture-ca.crt`; the phone may ask for a screen lock first. Then: open Chrome through a
   capturing session to check. And it prints the app snippet below.

Running it again re-pushes and re-records; a phone whose record names another CA (a Node revoke,
a new state file) is told to run it again.

**At a capturing session's start** (`net_tunnel.rs` `install_ca`, `emulator_ca.rs`): for a real
phone the Node looks the serial up. A record whose `ca_sha256` matches the current CA answers
`capture {ca: false, reason: user_ca}`; no record, or another CA, answers `real_device` as today.
The Node cannot read the phone's user store without root, so `user_ca` means "set up by the
command", not "verified"; the HAR is the proof.

**Protocol and Hub.** `user_ca` is a new optional value of the capture CA reason
(`proto/node-v1/protocol.schema.json`, regenerated types, `crates/xenon-proto`, a fixture). The
Hub adds it to `CA_REASONS` (`AutomationService.ts`). An older Hub's strict parse of the start's
answer would drop the whole answer (capture, network, a library app's path) on a reason it does not
know, so the Hub sends `capture.user_ca: true` and the Node answers `user_ca` only to a Hub that
sends it; to any other it answers `real_device`, as before. The audit's `caInstalled` stays false; its reason says `user_ca`.

**Our app.** Its debug build trusts user CAs with a debug-only override, so release builds are
unchanged:

```xml
<!-- res/xml/network_security_config.xml; android:networkSecurityConfig on <application> -->
<network-security-config>
  <debug-overrides>
    <trust-anchors>
      <certificates src="user" />
    </trust-anchors>
  </debug-overrides>
</network-security-config>
```

**Docs.** ADR-0034 amendment "2026-12-14: user CA on real Android phones"; the Node README's
capture section; AGENTS.md's network capture paragraph (one clause).

## Acceptance (lab Galaxy S9+, Android 10, `381103b720057ece`)

1. Run the command, do the taps; a capturing session's start answers `reason: user_ca`.
2. Chrome to an HTTPS site: decrypted in the live view and the HAR.
3. A debug app with the snippet: decrypted. Our app's debug build if one is available; else a
   small test app made for the run.
4. An app without the snippet keeps working, passed through ("did not accept the capture
   certificate").
5. Running the Node with a new CA: the start answer goes back to `real_device`.

## Left to the builder

The exact Samsung menu wording printed; whether the dashboard shows the CA reason anywhere (add
`user_ca` wording there if so).
