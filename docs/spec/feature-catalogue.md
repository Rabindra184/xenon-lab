# Feature catalogue

The master list of everything Xenon must do by the end. Every feature has an id, a priority and its
status today. `prd.md` gives the why; `tasks.md` the order; each area's spec the how.

**Priority** — P0 foundation (credible first release), P1 enterprise, P2 advanced.
**Status** — ✅ Built (works, verified) · 🟡 Partial (works with stated limits) · ⬜ Planned.

Guiding constraint: Xenon owns the automation engine, device lifecycle, execution model, streaming
and control plane. Appium, Maestro and similar frameworks are never required; where Xenon speaks
WebDriver it is a compatibility adapter (ADR-0008, ADR-0009). Native OS facilities (XCTest,
Android instrumentation, adb, CoreMediaIO) are implementation building blocks, not the public model.
Features the OS, hardware or carrier does not allow are reported as unsupported through the device
capability matrix, never faked.

## 1. Device discovery and inventory

| Id      | Feature                                    | Pri | Status | Notes                                                       |
| ------- | ------------------------------------------ | --- | ------ | ----------------------------------------------------------- |
| DEV-001 | Automatic iOS discovery                    | P0  | ✅     | usbmuxd on macOS Nodes                                      |
| DEV-002 | Automatic Android discovery                | P0  | ✅     | `adb track-devices`                                         |
| DEV-003 | Registration and unique identity           | P0  | ✅     | `Device.id`; UDID per Node                                  |
| DEV-004 | Model, manufacturer, OS, build             | P0  | 🟡     | model + OS; manufacturer (Android) in name; build number ⬜ |
| DEV-005 | Connection status and health               | P0  | 🟡     | `connection_state` (XEN-101); health checks ⬜              |
| DEV-006 | Battery, storage, memory, temperature      | P1  | 🟡     | Android all; iOS battery + storage only (ADR-0023)          |
| DEV-007 | Capability detection                       | P0  | ✅     | per-device list from the Node (ADR-0019)                    |
| DEV-008 | Tags, labels, custom metadata              | P0  | ✅     | tags; model, manufacturer; metadata shown (ADR-0020)        |
| DEV-009 | Groups and pools                           | P0  | ✅     | pools on the dashboard's Organisation page (ADR-0020)       |
| DEV-010 | History and state transitions              | P1  | ✅     | `device_events`; `GET /v1/devices/:id/history` (XEN-101)    |
| DEV-011 | Maintenance mode                           | P0  | ✅     |                                                             |
| DEV-012 | Quarantine and recovery                    | P0  | ✅     | auto after 3 failed grants                                  |
| DEV-013 | Duplicate / conflicting identity detection | P0  | ✅     | same UDID on two Nodes: flagged, neither granted (XEN-104)  |
| DEV-014 | Inventory import/export                    | P1  | ⬜     |                                                             |
| DEV-015 | Hardware/OS compatibility matrix           | P1  | ⬜     |                                                             |
| DEV-016 | Ownership and physical location            | P1  | ⬜     |                                                             |
| DEV-017 | Health scoring                             | P2  | ⬜     |                                                             |
| DEV-018 | Predictive failure detection               | P2  | ⬜     |                                                             |

A device has two independent states: **connection** (connected, disconnected, unstable) and
**operational** (available, reserved, executing, maintenance, quarantined). Today one
`lifecycle_state` carries both; splitting them is planned (`device-lifecycle.md`).

## 2. Distributed Node infrastructure

| Id      | Feature                                         | Pri | Status | Notes                                                                  |
| ------- | ----------------------------------------------- | --- | ------ | ---------------------------------------------------------------------- |
| NOD-001 | Installable Node agent                          | P0  | 🟡     | `install-node.sh` (ADR-0021); real reboot ⬜                           |
| NOD-002 | Secure registration                             | P0  | ✅     | token (API, dashboard) → per-Node credential                           |
| NOD-003 | mTLS authentication                             | P0  | ✅     | pinned self-signed Node certificates, ADR-0016                         |
| NOD-004 | Discovery on each Node                          | P0  | ✅     |                                                                        |
| NOD-005 | Heartbeat and health monitoring                 | P0  | ✅     | heartbeat; host health sampled (ADR-0023)                              |
| NOD-006 | Online / offline / degraded                     | P0  | ✅     | degraded from host resources (ADR-0023)                                |
| NOD-007 | Resource monitoring                             | P1  | 🟡     | CPU load, memory, disk; macOS + Linux only                             |
| NOD-008 | Reconnection                                    | P0  | ✅     | jittered backoff                                                       |
| NOD-009 | Restart and device reconciliation               | P0  | ✅     | leases survive Node restarts                                           |
| NOD-010 | Draining before maintenance                     | P1  | ✅     | drain and revoke, ADR-0063                                             |
| NOD-011 | Remote configuration                            | P1  | ⬜     |                                                                        |
| NOD-012 | Upgrades and version management                 | P1  | ⬜     |                                                                        |
| NOD-013 | Capability registration                         | P0  | ✅     | commands per Node, capabilities per device                             |
| NOD-014 | Many Nodes under one Hub                        | P0  | ✅     |                                                                        |
| NOD-015 | Geographically distributed Nodes                | P1  | 🟡     | outbound-only design; untested over WAN                                |
| NOD-016 | Node workload limits                            | P1  | ⬜     |                                                                        |
| NOD-017 | Offline recovery and local policy               | P1  | 🟡     | leases kept; local-operation policy ⬜                                 |
| NOD-018 | Clustering and HA                               | P2  | ⬜     |                                                                        |
| NOD-019 | Node HTTP health endpoint                       | P2  | ⬜     | deferred: liveness is `nodeIsUp` (heartbeat), so nothing needs it yet  |
| NOD-020 | Node resource isolation (`nice` / `taskpolicy`) | P2  | ⬜     | never wired on the Node; belongs with noisy-neighbour limits (NOD-016) |

## 3. Allocation and scheduling

| Id      | Feature                            | Pri | Status | Notes                                                                                  |
| ------- | ---------------------------------- | --- | ------ | -------------------------------------------------------------------------------------- |
| SCH-001 | Reserve a specific device          | P0  | ✅     |                                                                                        |
| SCH-002 | Allocate by platform and OS        | P0  | ✅     |                                                                                        |
| SCH-003 | Allocate by model and manufacturer | P0  | ✅     | `xenon:model`, `xenon:manufacturer`; OS range, Node, device class, UDID list (XEN-181) |
| SCH-004 | Allocate by tags and capabilities  | P0  | ✅     | `xenon:tags`, `xenon:capabilities`                                                     |
| SCH-005 | Exclusive leases                   | P0  | ✅     |                                                                                        |
| SCH-006 | Lease expiry and renewal           | P0  | ✅     |                                                                                        |
| SCH-007 | Automatic release and cleanup      | P0  | ✅     | ADR-0013; real devices 2026-11-22                                                      |
| SCH-008 | Atomic multi-device allocation     | P1  | ✅     | `/v1/session-groups`, ADR-0022; SDK leases of 1–8 devices, ADR-0030                    |
| SCH-009 | Queue when unavailable             | P1  | ✅     | persisted                                                                              |
| SCH-010 | Priority scheduling                | P1  | ✅     |                                                                                        |
| SCH-011 | Reservation calendar               | P1  | ✅     | ADR-0057: book a device for a later slot, quiet window, calendar view                  |
| SCH-012 | Team and project quotas            | P1  | 🟡     | team device limits ✅ (ADR-0046); project quotas ⬜ (no projects)                      |
| SCH-013 | Fair scheduling across teams       | P1  | ✅     | ADR-0056: a team's burst does not pass another team's request; `waitingFor`            |
| SCH-014 | Cross-Node allocation              | P1  | ✅     |                                                                                        |
| SCH-015 | Quarantine after failed cleanup    | P0  | ✅     | failed grants and failed cleanup                                                       |
| SCH-016 | Fencing tokens                     | P0  | ✅     |                                                                                        |
| SCH-017 | Health-aware allocation            | P2  | ⬜     |                                                                                        |
| SCH-018 | Cost/utilisation-aware scheduling  | P2  | ⬜     |                                                                                        |

## 4. Remote access and live streaming

| Id      | Feature                           | Pri | Status | Notes                                                                                                                                                                                                                              |
| ------- | --------------------------------- | --- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| STR-001 | Live Android streaming            | P0  | ✅     | scrcpy, 55–60 fps                                                                                                                                                                                                                  |
| STR-002 | Live iOS streaming                | P0  | ✅     | CoreMediaIO, 50–60 fps                                                                                                                                                                                                             |
| STR-003 | Browser viewer                    | P0  | ✅     |                                                                                                                                                                                                                                    |
| STR-004 | Low latency                       | P0  | ✅     | 90–180 ms input to screen                                                                                                                                                                                                          |
| STR-005 | Adaptive resolution and bitrate   | P1  | ⬜     |                                                                                                                                                                                                                                    |
| STR-006 | Configurable FPS                  | P1  | ⬜     |                                                                                                                                                                                                                                    |
| STR-007 | Orientation handling              | P0  | ✅     | stream and touches follow a rotation (XEN-044); iOS landscape touches are slower (session routes)                                                                                                                                  |
| STR-008 | Reconnection                      | P0  | 🟡     | automatic with back-off (Remote control, wall, share links); real-device run ⬜                                                                                                                                                    |
| STR-009 | Multiple read-only viewers        | P1  | ✅     |                                                                                                                                                                                                                                    |
| STR-010 | Session recording                 | P0  | 🟡     | opt-in `xenon:record`, or started and stopped mid-session (ADR-0048); MP4 per session (ADR-0018); bitrate, rotation ⬜                                                                                                             |
| STR-011 | Screenshot capture                | P0  | ✅     | dashboard and `POST /sessions/:id/screenshots`; full resolution; iOS through instruments where a runner is configured (ADR-0019)                                                                                                   |
| STR-012 | Stream health metrics             | P0  | 🟡     | relay counts starts, startup, drops, slow viewers, fps (ADR-0033); Lab + metrics; real-device run ⬜                                                                                                                               |
| STR-013 | Audio                             | P2  | 🟡     | Android 11+ capture (scrcpy 5.0.1, probed per device) for call checks (ADR-0017); no audio in the browser stream; iOS not built                                                                                                    |
| STR-014 | Stream access permissions         | P0  | ✅     | per role (`streams:view`, `devices:control`); no key in any URL, browsers use view-only signed tokens (ADR-0015)                                                                                                                   |
| STR-015 | Shareable time-limited viewing    | P1  | ✅     | share links, 1 min–24 h, view only, end when the minter loses access (ADR-0015)                                                                                                                                                    |
| STR-016 | Quality controls                  | P1  | ⬜     |                                                                                                                                                                                                                                    |
| STR-017 | Several screens in one view       | P1  | 🟡     | wall view (`#/wall`); Live devices (chosen devices in a 1, 2×1, 2×2, 3×2 or fitted grid, recorded to a video in the browser with drawings and marked errors); view only, no input per tile                                         |
| STR-018 | Synchronised multi-device viewing | P2  | ⬜     |                                                                                                                                                                                                                                    |
| STR-019 | Recording marks and proof bundle  | P2  | 🟡     | session recordings: marks, bookmarks, proof bundle (ADR-0037); on-demand recording, marks burned into a copy (ADR-0048), run on a Galaxy S9 and an iPhone (2026-12-01); the Hub image's ffmpeg burns in CI, not yet a phone's part |

A stream failure never ends an automation execution, and streaming never uses the automation
engine or WDA screenshots.

## 5. Remote interaction and control

| Id       | Feature                          | Pri | Status | Notes                                                                                                                                          |
| -------- | -------------------------------- | --- | ------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| CTRL-001 | Tap / coordinate input           | P0  | ✅     |                                                                                                                                                |
| CTRL-002 | Swipe and scroll                 | P0  | ✅     | iOS sent on release; mouse wheel and trackpad on Android                                                                                       |
| CTRL-003 | Long press                       | P1  | ✅     |                                                                                                                                                |
| CTRL-004 | Text input                       | P1  | ✅     |                                                                                                                                                |
| CTRL-005 | Keyboard interaction             | P1  | 🟡     | characters, Enter, Backspace; Android also arrows, Tab, Escape, Delete, paging, volume and power                                               |
| CTRL-006 | Home, back, app switch           | P1  | ✅     | iOS has no Back                                                                                                                                |
| CTRL-007 | Rotation                         | P1  | ✅     | Rotate button in Remote control (ADR-0024); run on a Galaxy S9+, an API 33 emulator and an iPhone 14 Plus; cleanup puts phones back (ADR-0013) |
| CTRL-008 | Read-only viewing                | P0  | ✅     |                                                                                                                                                |
| CTRL-009 | Manual-control lease             | P0  | ✅     | control = the device's lease; a person's is a manual session, history only if kept (ADR-0059)                                                  |
| CTRL-010 | Pause automation before takeover | P1  | ⬜     | today takeover is refused while a test holds the device                                                                                        |
| CTRL-011 | Control ownership and timeout    | P0  | 🟡     | 2-minute lease renewed by the viewer                                                                                                           |
| CTRL-012 | Audit manual interactions        | P1  | ✅     | `control.take` / `control.release` per viewer (ADR-0014), kept after a manual session's purge; individual inputs are not recorded              |
| CTRL-013 | Several users requesting control | P1  | 🟡     | second request refused; hand-over ⬜                                                                                                           |
| CTRL-014 | Remote clipboard                 | P2  | 🟡     | read on Android and iPhone (ADR-0029); paste is Android's; Android's is cleared at cleanup; iOS paste ⬜                                       |
| CTRL-015 | Keyboard shortcuts               | P2  | ⬜     |                                                                                                                                                |
| CTRL-016 | Remote lock and unlock           | P2  | ⬜     | was on the legacy path only and went with it (XEN-070); not on the v1 path                                                                     |
| CTRL-017 | Manual session retention         | P1  | ✅     | manual sessions silent and unlisted until the tester keeps them, purged after a grace (ADR-0059)                                               |

## 6. Native automation engine (core differentiator — ADR-0009)

| Id      | Feature                          | Pri | Status | Notes                                                                                                                                                                                                                       |
| ------- | -------------------------------- | --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AUT-001 | Native automation runtime        | P0  | 🟡     | native runtime in the Node (`xenon-node run-test`); not yet driven by the Hub; Appium path via ADR-0008 (Android and iOS)                                                                                                   |
| AUT-002 | Native iOS adapter               | P0  | 🟡     | `native/ios-agent` (Swift XCTest); ADR-0010                                                                                                                                                                                 |
| AUT-003 | Native Android adapter           | P0  | 🟡     | `native/android-agent` (Kotlin, UiAutomator); ADR-0010                                                                                                                                                                      |
| AUT-004 | Own command protocol             | P0  | 🟡     | agent command protocol (JSON lines); Hub↔Node automation channel ⬜                                                                                                                                                         |
| AUT-005 | Element discovery and inspection | P0  | 🟡     | live inspector (ADR-0042): tree, checked locators, OCR/AI finds, library apps; code in Java/Python/WebdriverIO (also copied on Selector Health); attaches read only to a running test                                       |
| AUT-006 | Accessibility locators           | P0  | 🟡     | accessibility id on both platforms                                                                                                                                                                                          |
| AUT-007 | Resource-id / native selectors   | P0  | 🟡     | Android resource id; iOS identifier                                                                                                                                                                                         |
| AUT-008 | Text and predicate locators      | P1  | 🟡     | exact and contains text; predicate ⬜                                                                                                                                                                                       |
| AUT-009 | Coordinate actions               | P0  | 🟡     | via remote-control input                                                                                                                                                                                                    |
| AUT-010 | Tap, swipe, scroll, gestures     | P0  | 🟡     | native tap; swipe/scroll/gestures via remote-control input only                                                                                                                                                             |
| AUT-011 | Text entry and keyboard          | P0  | 🟡     | native type into a field or the focused one; keys home/back/enter                                                                                                                                                           |
| AUT-012 | Assertions                       | P0  | 🟡     | assertVisible, assertNotVisible, assertText, assertApp; soft assertions ⬜                                                                                                                                                  |
| AUT-013 | Explicit and implicit waits      | P0  | 🟡     | native: implicit waits (10 s, per-step override) and waitFor; `/wd/hub`: the plugin's autowait (`xenon:autowait`, XEN-186)                                                                                                  |
| AUT-014 | Visibility and state checks      | P0  | 🟡     | visible / not visible; enabled ⬜                                                                                                                                                                                           |
| AUT-015 | App launch and termination       | P0  | ✅     | native launch and terminate on both platforms                                                                                                                                                                               |
| AUT-016 | App lifecycle management         | P0  | ⬜     |                                                                                                                                                                                                                             |
| AUT-017 | Hooks and custom actions         | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-018 | Test data and variables          | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-019 | Reusable workflows               | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-020 | Conditions and loops             | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-021 | Setup and teardown               | P0  | ⬜     |                                                                                                                                                                                                                             |
| AUT-022 | Retry and recovery policies      | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-023 | Cancellation and timeout         | P0  | 🟡     | Appium path: lease expiry ends the session and Appium's helpers (XEN-056)                                                                                                                                                   |
| AUT-024 | Parallel execution               | P0  | 🟡     | Appium path: one Appium per session                                                                                                                                                                                         |
| AUT-025 | Multi-device synchronisation     | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-026 | Execution history                | P0  | 🟡     | `Session` rows                                                                                                                                                                                                              |
| AUT-027 | Step-level reporting             | P0  | 🟡     | native: step timeline JSON (local); Appium: `xenon: step` / `xenon: status` on the timeline, dashboard Sessions (ADR-0026)                                                                                                  |
| AUT-028 | Debugging and replay             | P1  | ⬜     |                                                                                                                                                                                                                             |
| AUT-029 | IDE integration                  | P2  | ⬜     |                                                                                                                                                                                                                             |
| AUT-030 | AI-assisted authoring            | P2  | ⬜     |                                                                                                                                                                                                                             |
| AUT-031 | Self-healing locators            | P1  | 🟡     | in the Hub on `/wd/hub`: Fuzzy XML, OCR, Visual AI, LLM (XEN-186, ADR-0031, 0047); per-organisation switch; tiers 3-5 run on an Android phone and OCR on an iPhone (2026-12-01); virtual element, iOS Visual AI and LLM not |
| AUT-032 | OCR and AI-description locators  | P1  | 🟡     | `-custom:ai-text` (local OCR) and `-custom:ai-icon` (organisation's AI provider, opt-in, ADR-0043), ADR-0041                                                                                                                |
| AUT-033 | Flow recorder into Xenon's model | P1  | ⬜     | record live interaction as a native test; not AI generation                                                                                                                                                                 |
| AUT-034 | Selector health report           | P1  | ✅     | heals, states, build verification, page, routes, MCP tools, webhooks, hotspots, CI gate, digest (ADR-0031)                                                                                                                  |

## 7. App management

| Id      | Feature                             | Pri | Status | Notes                                                                                                                                                                   |
| ------- | ----------------------------------- | --- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| APP-001 | Upload APK                          | P0  | ✅     | v1 library (XEN-111): presigned upload, identity read from the manifest                                                                                                 |
| APP-002 | Upload AAB                          | P1  | ⬜     |                                                                                                                                                                         |
| APP-003 | Upload IPA                          | P0  | ✅     | v1 library (XEN-111): identity read from the app's Info.plist; zipped simulator `.app` builds too (XEN-188, ADR-0039)                                                   |
| APP-004 | Install                             | P0  | ✅     | Node `app.install` on a leased device (XEN-111), iOS simulators by `simctl` with matching builds only (XEN-188); also via Appium                                        |
| APP-005 | Uninstall                           | P0  | ✅     | Node `app.uninstall` (XEN-111)                                                                                                                                          |
| APP-006 | Launch and terminate                | P0  | ✅     | Node `app.launch` / `app.terminate`; iOS through instruments where a runner is configured (ADR-0019)                                                                    |
| APP-007 | Version management                  | P1  | ⬜     |                                                                                                                                                                         |
| APP-008 | Application library                 | P0  | ✅     | `/xenon/api/v1/apps`, organisation-scoped (XEN-111)                                                                                                                     |
| APP-009 | Installation history                | P1  | ⬜     |                                                                                                                                                                         |
| APP-010 | Install several apps                | P1  | ⬜     |                                                                                                                                                                         |
| APP-011 | Upgrade / downgrade                 | P1  | ⬜     |                                                                                                                                                                         |
| APP-012 | Clear app data                      | P1  | ⬜     |                                                                                                                                                                         |
| APP-013 | App permissions                     | P1  | ⬜     |                                                                                                                                                                         |
| APP-014 | Signing and provisioning validation | P0  | ✅     | XEN-112: unsigned, App Store, expired or mismatched builds refused at upload; iOS install checks the profile's devices                                                  |
| APP-015 | Private distribution                | P1  | ⬜     |                                                                                                                                                                         |
| APP-016 | Build metadata and SHA verification | P1  | 🟡     | v1 library: SHA-256 of the stored file, version read from the file (XEN-111); the legacy md5 library is gone (XEN-070)                                                  |
| APP-017 | App access permissions              | P1  | ⬜     |                                                                                                                                                                         |
| APP-018 | List installed apps                 | P2  | ⬜     | was on the legacy path only and went with it (XEN-070); not on the v1 path                                                                                              |
| APP-019 | Library app in session capabilities | P1  | 🟡     | `appium:app: xenon://<id>` on `/wd/hub`, fetched by the Node (ADR-0060); run on an Android phone and an iPhone; no large build or simulator run yet; not in `otherApps` |

## 8. Device configuration and real-world conditions

| Id      | Feature                               | Pri | Status |
| ------- | ------------------------------------- | --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CFG-001 | GPS location simulation               | P1  | ✅     |
| CFG-002 | Language and locale                   | P1  | ✅     |
| CFG-003 | Time zone                             | P1  | 🟡     |
| CFG-004 | Orientation                           | P0  | ✅     | `orientation` in device configuration, Android and real iPhones; the answer says what the device shows (ADR-0024); run on a Galaxy S9+, an API 33 emulator and an iPhone 14 Plus                                    |
| CFG-005 | Network switching                     | P1  | 🟡     | the plugin's profiles at session start (applied before Appium on a real phone, ADR-0049) and mid-session (`xenon: setNetworkProfile`, ADR-0032)                                                                     |
| CFG-006 | Network throttling                    | P1  | ✅     | emulators (console, ADR-0032); Android 10+ phones over USB (the agent's VPN, ADR-0049); emulators also from Remote control; iOS ⬜                                                                                  |
| CFG-007 | Latency and packet loss               | P1  | 🟡     | latency everywhere (ADR-0032, ADR-0049); UDP loss on real Android phones, `xenon:packetLoss`, run on a Galaxy S9 (2026-12-01); TCP loss ⬜ (not offered, ADR-0049)                                                  |
| CFG-008 | Offline / airplane mode               | P1  | 🟡     | Wi-Fi/data off, airplane mode (Android 11+), over USB, put back by cleanup (ADR-0032), also from Remote control; iOS ⬜                                                                                             |
| CFG-009 | Wi-Fi configuration                   | P1  | ⬜     |
| CFG-010 | Cellular / SIM                        | P2  | ⬜     |
| CFG-011 | Camera image injection                | P1  | 🟡     | Android emulators through Appium (`mobile: injectEmulatorCameraImage`, refused on phones by the Hub, ADR-0055), not run in the lab; phones and iOS: no mechanism                                                    |
| CFG-012 | Video input injection                 | P2  | ⬜     |
| CFG-013 | Microphone audio injection            | P2  | ⬜     |
| CFG-014 | Biometric simulation                  | P1  | 🟡     | emulators (`mobile: fingerprint`, after a PIN, CFG-015) and iOS simulators (`mobile: enrollBiometric`, `sendBiometricMatch`) through Appium (ADR-0055), not run in the lab; real phones: no mechanism               |
| CFG-015 | Passcode and authentication scenarios | P1  | 🟡     | Android screen-lock PIN as a device setting, removed by cleanup (`screenLock`, ADR-0055), run on an API 33 emulator and a Galaxy S9 (2026-12-02); other vendors ⬜; iPhone passcode: no mechanism                   |
| CFG-016 | Notifications and permissions         | P1  | 🟡     | through Appium (Android `changePermissions`, `openNotifications`; simulators `setPermission`, `pushNotification`); grants reset by cleanup (ADR-0055); Appium scripts not run in the lab; real iPhones: alerts only |
| CFG-017 | Date / time manipulation              | P1  | 🟡     |
| CFG-018 | Dark / light appearance               | P1  | 🟡     | iOS simulators only (`simctl ui`, ADR-0039); phones ⬜                                                                                                                                                              |
| CFG-019 | Font size and display scaling         | P1  | 🟡     |
| CFG-020 | Reset device configuration            | P0  | 🟡     |
| CFG-021 | Media and file injection              | P1  | ⬜     |

Many of these need OS-specific mechanisms (and some are impossible on some OS versions); each lands
with a row in the capability matrix. CFG-021 pushes photos, videos and documents into the gallery or
files before a test (CFG-011 covers the camera feed only).

CFG-001–003 and CFG-017–019 (XEN-134, ADR-0024): `POST /xenon/api/v1/sessions/:id/device-config`
sets them for the session's lease, each a device capability of its own. Android: locale, time zone,
clock, font scale, density and GPS (locale and GPS through Appium Settings). Dark mode (CFG-018) is
not offered on either platform yet: Samsung locks it on Android 10 and no Android phone was seen to
take it; cleanup restores it all the same. iOS: language, region and GPS; time zone, clock, appearance and
text size cannot be set from a Mac on an unsupervised iPhone (lockdown ignores the writes, or the
value cannot be read back to restore), so they are not offered. iOS simulators (ADR-0039): locale,
appearance and GPS through `xcrun simctl`; a locale change restarts the simulator's home screen, so
it is refused (`device_busy`) while an Appium session runs on it.

CFG-015 (XEN-135, ADR-0055): `screenLock: { pin }` on the same route sets an Android screen-lock PIN
on a device with no lock (`device.screen_lock`), recorded by the Node before it is set and removed
by cleanup first; `null` removes it mid-session. CFG-011, CFG-014 and CFG-016 are Appium's own
`mobile:` scripts, unchanged through `/wd/hub`; the emulator-only ones are refused on real Android
phones by the Hub with a message that says so.

CFG-020 so far: after every lease the Node removes session-installed apps, clears app data
(Android), returns to the home screen and drops port forwards (ADR-0013). On Android it also puts
back the settings it read at the grant: animation scales, stay-awake, don't-keep-activities, screen
timeout, rotation, font scale, show touches, pointer location and keyboards, and everything
`device.configure` can change (locale, time zone, clock and its automatic switches, density, dark
mode, a mock location; ADR-0024); on iOS it presses Home and turns an iPhone back to portrait
through the input runner (skipped with a warning if the runner cannot start; a phone that stays
landscape fails the cleanup), clears the data of development-signed apps, puts back
five accessibility switches (AssistiveTouch, Invert Colours, Mono Audio, VoiceOver, Zoom), the
language and region, and ends a simulated location. Not reset: Wi-Fi, airplane mode and accounts
on either platform, an Android language list beyond its first entry, and on iOS every other
setting, the data of App Store and TestFlight apps, and all keychain items, which an iPhone does
not open to a Mac. Ad-hoc and enterprise apps are cleared by reinstalling them when the app library
holds the exact installed build. On an iOS simulator cleanup uninstalls session-installed apps
(verified live), stops the rest, resets privacy permissions, clears a simulated location and puts
back the appearance and locale recorded at the grant (ADR-0039); app data is kept.

CFG-013: neither OS offers software microphone injection without root. Spike S4 (ADR-0017) found
an app-side debug audio source the only reliable route; acoustic playback is placement-dependent
and wired headset-jack loopback is untested.

## 9. Execution orchestration

| Id      | Feature                                          | Pri | Status | Notes                                                                                           |
| ------- | ------------------------------------------------ | --- | ------ | ----------------------------------------------------------------------------------------------- |
| EXE-001 | Create execution                                 | P0  | 🟡     | v1 sessions / WebDriver sessions; `executions` ⬜                                               |
| EXE-002 | Test suites                                      | P1  | ⬜     |                                                                                                 |
| EXE-003 | Suite execution                                  | P0  | ⬜     |                                                                                                 |
| EXE-004 | Parallel execution                               | P0  | ✅     |                                                                                                 |
| EXE-005 | Execution queues                                 | P1  | ✅     | session queue                                                                                   |
| EXE-006 | Priorities                                       | P1  | ✅     |                                                                                                 |
| EXE-007 | Multi-device execution                           | P1  | ⬜     |                                                                                                 |
| EXE-008 | Cancellation                                     | P0  | 🟡     | per session                                                                                     |
| EXE-009 | Timeout                                          | P0  | 🟡     | queue deadline, lease expiry                                                                    |
| EXE-010 | Automatic cleanup                                | P0  | 🟡     | lease and processes; device data 🟡 (ADR-0013)                                                  |
| EXE-011 | Retry policies                                   | P1  | ⬜     |                                                                                                 |
| EXE-012 | Grouping and tagging                             | P1  | ✅     | `xenon:build` and tags (`xenon: addTag`); Sessions and Builds pages filter by both (XEN-184)    |
| EXE-013 | Environment configuration                        | P1  | ⬜     |                                                                                                 |
| EXE-014 | Scheduled execution                              | P1  | ⬜     |                                                                                                 |
| EXE-015 | Selection and filtering                          | P1  | ⬜     |                                                                                                 |
| EXE-016 | Sharding                                         | P1  | ⬜     |                                                                                                 |
| EXE-017 | Dependencies                                     | P2  | ⬜     |                                                                                                 |
| EXE-018 | Recovery after Node failure                      | P1  | ⬜     |                                                                                                 |
| EXE-019 | History and comparison                           | P0  | 🟡     | history, totals, CSV/JSON export, build pages (XEN-184); comparing builds (ADR-0064); trends ⬜ |
| EXE-020 | Execution APIs and webhooks                      | P0  | ✅     | APIs; v1 webhooks, signed and retried (ADR-0028)                                                |
| EXE-021 | ChromeDriver pre-sync for mobile-browser testing | P2  | ⬜     | never wired; with the mobile-browser expansion (product boundaries)                             |

## 10. Diagnostics, logs and debugging

| Id      | Feature                                   | Pri | Status | Notes                                                                                                                                                                                                                                                                                                                                                                                |
| ------- | ----------------------------------------- | --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DBG-001 | Automatic screenshots                     | P0  | 🟡     | Appium sessions: screenshot on a failed command, one per distinct failure (ADR-0026); native runtime ⬜                                                                                                                                                                                                                                                                              |
| DBG-002 | Full test video                           | P0  | 🟡     | opt-in `xenon:record`, also through `/wd/hub`, or `xenon: startRecording` mid-session (ADR-0048); not on by default (ADR-0026); Android recordings were empty 2026-11-22 to 11-25, fixed (ADR-0018)                                                                                                                                                                                  |
| DBG-003 | Step-level screenshots                    | P0  | 🟡     | Appium: `xenon: step` with `screenshot: true` (ADR-0026); a screenshot per step automatically ⬜                                                                                                                                                                                                                                                                                     |
| DBG-004 | Device logs                               | P0  | ✅     | the session span as a `device_log` artifact (ADR-0026); live, filtered view of a held device (ADR-0029)                                                                                                                                                                                                                                                                              |
| DBG-005 | logcat collection                         | P0  | ✅     | `logcat.txt` per Appium session (ADR-0026); live view filtered by level, package and text (ADR-0029)                                                                                                                                                                                                                                                                                 |
| DBG-006 | iOS diagnostic logs                       | P1  | 🟡     | `idevicesyslog` per Appium session and live (ADR-0026, ADR-0029); the crash reports written during a session are stored with it (iPhone 17 Pro Max, 2026-12-01); no Debug level or sysdiagnose                                                                                                                                                                                       |
| DBG-007 | Crash detection                           | P1  | ✅     | Appium sessions: logcat read live (Java and native crashes), iPhone crash reports at the end, `session.crash`, `session_crashes`, `GET /v1/sessions/:id/crashes`, dashboard Crashes section (ADR-0058); one Java crash verified on a real Android phone and an app crash from the crash reports on a real iPhone (acceptance 2026-12-04), native path unit-tested; native runtime ⬜ |
| DBG-008 | ANR detection                             | P1  | 🟡     | Android `ANR in` from logcat live; an iPhone watchdog kill (`0x8badf00d`) is an ANR; filed as `APP_NOT_RESPONDING` (ADR-0058); ANR detection unit-tested, no real-device ANR run yet; a detection still open when the capture stops abruptly can be lost                                                                                                                             |
| DBG-009 | Network request/response inspection       | P1  | ✅     | captured on the Node, read with `xenon: getRequests` and in the HAR (ADR-0034); shown in session evidence, live while the session runs (polled, XEN-136); the CA is put in rooted emulators' trust store (below API 34); real iPhones too, through a per-phone proxy and PAC set up once with `xenon-node ios-capture-setup` (ADR-0034, 2026-12-13; real-device acceptance pending)  |
| DBG-010 | HAR export                                | P1  | ✅     | HAR 1.2 as a `network_capture` artifact, and `xenon: exportHar` (ADR-0034); the same on a set-up iPhone                                                                                                                                                                                                                                                                              |
| DBG-011 | Request timing                            | P1  | ✅     | DNS, connect, TLS, send, wait and receive per exchange in the HAR (-1 when not applicable) and in the network panel (ADR-0034); the same on a set-up iPhone                                                                                                                                                                                                                          |
| DBG-012 | Console and app logs                      | P1  | ⬜     |
| DBG-013 | Distributed trace correlation             | P1  | 🟡     | the test's `traceparent` joins the Hub's spans and, through `automation.start` and tunnel requests, the Node's (ADR-0040); native agents ⬜                                                                                                                                                                                                                                          |
| DBG-014 | Command timeline                          | P0  | 🟡     | Appium sessions: every WebDriver command, `GET /v1/sessions/:id/commands`, dashboard Sessions (ADR-0026); native runtime ⬜                                                                                                                                                                                                                                                          |
| DBG-015 | Device state timeline                     | P1  | ⬜     |
| DBG-016 | Failure classification                    | P1  | 🟡     | categories ported, plus `APP_NOT_RESPONDING`; a crash or ANR the Node recorded files a failed session (ADR-0036, ADR-0058)                                                                                                                                                                                                                                                           |
| DBG-017 | Automatic failure evidence                | P0  | 🟡     | Appium sessions: timeline, failure screenshot, device log, test verdict (ADR-0026); classification (DBG-016, ADR-0036) 🟡; crashes and ANRs (DBG-007/008, ADR-0058)                                                                                                                                                                                                                  |
| DBG-018 | Correlation ids across subsystems         | P0  | 🟡     | `X-Xenon-Command-Id` / `X-Xenon-Session-Id`, tunnel request ids in Hub and Node logs and artifact names, client `X-Request-Id` / `traceparent` (ADR-0026)                                                                                                                                                                                                                            |
| DBG-019 | Shareable debug report                    | P1  | 🟡     | a session's bug report ZIP, whole or a slice whose recording the Hub cuts to the window at a keyframe, no ffmpeg (ADR-0036); not the plugin's path                                                                                                                                                                                                                                   |
| DBG-020 | Failure comparison across devices         | P1  | ⬜     |
| DBG-021 | Flaky-test identification                 | P2  | ⬜     |
| DBG-022 | AI failure diagnosis                      | P2  | 🟡     | likely cause of a failed session from the organisation's provider: Anthropic, OpenAI or compatible, Gemini, Ollama (ADR-0036, ADR-0043); no re-run                                                                                                                                                                                                                                   |
| DBG-023 | Visual regression testing                 | P1  | ⬜     |
| DBG-024 | Automated accessibility audit             | P1  | ⬜     |
| DBG-025 | Network mocking                           | P1  | ✅     | the plugin's mocks and rewrites at start and mid-session (ADR-0034)                                                                                                                                                                                                                                                                                                                  |
| DBG-026 | Healing events in the live activity panel | P2  | ⬜     | the legacy Socket.io feed that carried them is gone (XEN-070); `/v1/events` has no healing events, so the Overview panel does not show heals; ADR-0031                                                                                                                                                                                                                               |
| DBG-027 | Action effect check                       | P2  | 🟡     | opt-in `xenon:actionEffect` on `/wd/hub`: a tap, typing, clear, actions or back reads `changed`, `no_effect` or `unknown` on the timeline and in `X-Xenon-Effect` (ADR-0062); not checked in web views, UiAutomator2 and XCUITest only, measured Android, iPhone; password: Android, no blind                                                                                        |

The single execution timeline (allocation → install → steps → network → assertion → evidence →
cleanup), every event carrying execution, device, session and trace ids, is a core feature.

## 11. Multi-device testing

| Id      | Feature                               | Pri | Status |
| ------- | ------------------------------------- | --- | ------ |
| MLT-001 | Atomic multi-device allocation        | P1  | ✅     |
| MLT-002 | Parent execution with child sessions  | P1  | ⬜     |
| MLT-003 | Independent automation per device     | P1  | 🟡     |
| MLT-004 | Synchronisation barriers              | P1  | 🟡     |
| MLT-005 | Device-to-device coordination         | P1  | 🟡     |
| MLT-006 | Shared test data                      | P1  | 🟡     |
| MLT-007 | Cross-device event sync               | P1  | 🟡     |
| MLT-008 | Group failure handling                | P1  | 🟡     |
| MLT-009 | Group reporting                       | P1  | 🟡     |
| MLT-010 | Synchronised recordings and timelines | P2  | 🟡     |
| MLT-011 | Caller / receiver testing             | P1  | ⬜     |
| MLT-012 | Messaging and collaboration scenarios | P1  | ⬜     |
| MLT-013 | Multi-device video conference         | P2  | ⬜     |
| MLT-014 | Device group templates                | P1  | ⬜     |
| MLT-015 | Call-audio validation across roles    | P2  | 🟡     |

MLT-015: one role says or plays audio into a call and another must hear it (`say`, `play`,
`listen`, `expect heard`, with barriers), checked by marker tone, DTMF, VAD and local speech to
text; needs STR-013 capture and a CFG-013 injection route (ADR-0017).

Partial (🟡) today: `xenon-node run-test` runs roles as concurrent lanes on devices assigned by hand
(MLT-003), with barriers (MLT-004), a failing lane stopping the others and teardown on every lane
(MLT-008), values passed between roles (`data`, `set`, `storeText`, `${vars.…}`; MLT-005/006),
one-way signals (`signal` / `awaitSignal`; MLT-007), a group report naming the role whose step
stopped the run (MLT-009), and `listen` / `expectHeard` / `play` on Android 11+ listeners
(MLT-015; marker, DTMF, VAD, whisper keywords and WER). The Hub grants a group of devices all or
none (MLT-001, XEN-130), but does not yet run a multi-device test on them (XEN-121/122). Not yet:
`say`, iOS listening, evidence uploaded as artifacts. See `automation-runtime.md`.

## 12. Performance and quality monitoring

| Id       | Feature                               | Pri | Status |
| -------- | ------------------------------------- | --- | ------ |
| PERF-001 | App launch time                       | P1  | ⬜     |
| PERF-002 | Screen transition time                | P1  | ⬜     |
| PERF-003 | UI responsiveness                     | P1  | ⬜     |
| PERF-004 | CPU usage                             | P1  | ✅     |
| PERF-005 | Memory usage                          | P1  | ✅     |
| PERF-006 | Battery consumption                   | P2  | ⬜     |
| PERF-007 | Network usage                         | P1  | ⬜     |
| PERF-008 | Crash and ANR metrics                 | P1  | ⬜     |
| PERF-009 | Frame rate and dropped frames         | P1  | ⬜     |
| PERF-010 | Startup comparison                    | P2  | ⬜     |
| PERF-011 | Performance thresholds and assertions | P1  | ✅     |
| PERF-012 | Performance trends                    | P2  | ✅     |
| PERF-013 | Device temperature                    | P2  | ⬜     |
| PERF-014 | Long-running stability tests          | P1  | ⬜     |

## 13. Artifacts and evidence

| Id      | Feature                       | Pri | Status | Notes                                                                               |
| ------- | ----------------------------- | --- | ------ | ----------------------------------------------------------------------------------- |
| ART-001 | Screenshot storage            | P0  | 🟡     | built (ADR-0012); producer: session screenshots (XEN-113); step screenshots XEN-123 |
| ART-002 | Video storage                 | P0  | 🟡     | as ART-001; single PUT up to `XENON_ARTIFACT_MAX_BYTES`; recorder: ADR-0018         |
| ART-003 | Device log storage            | P0  | 🟡     | as ART-001; log collection is XEN-123                                               |
| ART-004 | Evidence linked to executions | P0  | 🟡     | artifacts link to a v1 session and device; executions ⬜ (XEN-121)                  |
| ART-005 | Secure downloads              | P0  | ✅     | organisation-checked, 60 s presigned GET, no Xenon credential in the URL            |
| ART-006 | Retention policies            | P1  | ✅     | per organisation and kind; Hub defaults; legal hold (ADR-0051)                      |
| ART-007 | Automatic cleanup             | P1  | ✅     | multi-Hub sweep: expired, abandoned and failed uploads; audited                     |
| ART-008 | Large / resumable uploads     | P1  | ⬜     |                                                                                     |
| ART-009 | Search                        | P1  | 🟡     | list filtered by session, device, kind                                              |
| ART-010 | Sharing                       | P1  | ⬜     |                                                                                     |
| ART-011 | Evidence export               | P1  | ⬜     |                                                                                     |
| ART-012 | Quotas and usage              | P1  | ⬜     |                                                                                     |
| ART-013 | Customer-managed storage      | P2  | ⬜     |                                                                                     |

## 14. CI/CD and developer integrations

| Id      | Feature                           | Pri | Status | Notes                                                                                              |
| ------- | --------------------------------- | --- | ------ | -------------------------------------------------------------------------------------------------- |
| INT-001 | REST APIs                         | P0  | ✅     | `api-contracts.md`                                                                                 |
| INT-002 | Webhooks                          | P0  | ✅     | v1: signed, retried, outbox (ADR-0028); dashboard page                                             |
| INT-003 | CLI                               | P0  | 🟡     | `xenon` over the v1 API (`docs/cli.md`); test submission ⬜ (XEN-121)                              |
| INT-004 | GitHub Actions                    | P1  | 🟡     | the `xenon-test` action (`docs/ci.md`), in `ci-step.yml`; on a runner against a real lab ⬜        |
| INT-005 | Jenkins                           | P1  | ⬜     |                                                                                                    |
| INT-006 | GitLab CI                         | P1  | ⬜     |                                                                                                    |
| INT-007 | Azure DevOps                      | P1  | ⬜     |                                                                                                    |
| INT-008 | Build and release integration     | P1  | ⬜     |                                                                                                    |
| INT-009 | Jira                              | P1  | ⬜     |                                                                                                    |
| INT-010 | Slack                             | P1  | ✅     | `format: slack` on v1 webhooks (ADR-0028)                                                          |
| INT-011 | Microsoft Teams                   | P1  | ⬜     |                                                                                                    |
| INT-012 | TypeScript SDK                    | P1  | ⬜     |                                                                                                    |
| INT-013 | Java / Kotlin SDK                 | P1  | ⬜     |                                                                                                    |
| INT-014 | Python SDK                        | P2  | ⬜     |                                                                                                    |
| INT-015 | OpenAPI documentation             | P0  | 🟡     | `packages/cli/openapi/xenon-v1.yaml`, checked against the routes; not Hub-served                   |
| INT-016 | Build-to-execution traceability   | P1  | 🟡     | Hub, REST, CLI, dashboard (ADR-0061); `xenon-run.sh` on a real phone ✅; xenon-acceptance hooks ⬜ |
| INT-017 | Private-network testing tunnel    | P1  | 🟡     | Android, under Appium (ADR-0025); iOS: proxy only, no ports; needs `XENON_IOS_CAPTURE_PRIVATE`     |
| INT-018 | MCP server for AI agents          | P1  | 🟡     | `/xenon/mcp`, keys, OAuth (ADR-0030, ADR-0045), recording (ADR-0048), `xenon_list_apps`; upload ⬜ |
| INT-019 | Xenon plugin suites run unchanged | P1  | 🟡     | capabilities, commands (ADR-0027), `xenon://<id>` apps (ADR-0060); refused ones under Prior art    |

## 15. Identity and access management

| Id      | Feature                          | Pri | Status | Notes                                                                                                                                                                                                                                                                                   |
| ------- | -------------------------------- | --- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IAM-001 | Organisations                    | P0  | 🟡     | platform admins create organisations (API); all v1 data scoped; Nodes join `org_default` and move only by database update (XEN-066); no rename/delete                                                                                                                                   |
| IAM-002 | Users                            | P0  | ✅     | local email/password accounts, invites and reset links (emailed with SMTP), CLI `create-user`; no disable-user route yet                                                                                                                                                                |
| IAM-003 | RBAC                             | P0  | ✅     | viewer / engineer / org admin / platform admin, enforced in the Hub (routes, leases, streams, automation); fixed roles (custom: IAM-015)                                                                                                                                                |
| IAM-004 | Project permissions              | P1  | 🟡     | teams built (ADR-0038); projects not built: the plugin's are unused                                                                                                                                                                                                                     |
| IAM-005 | Device-group permissions         | P1  | ✅     | teams on pools: a pool that lists a team grants its devices to the team and hides them from others (ADR-0038)                                                                                                                                                                           |
| IAM-006 | OIDC                             | P1  | 🟡     | Entra (ADR-0044) and any OpenID Connect provider by its issuer (ADR-0054: Okta, Ping, Auth0, Keycloak; guarded fetches, roles from a configured claim); PKCE, break-glass, HTTPS enforced; fake-IdP tests only, no real tenant yet (docs/sso-manual-acceptance.md)                      |
| IAM-007 | SAML SSO                         | P1  | ⬜     | deferred by ADR-0054: built when a customer needs Google Workspace (no role claim over OIDC) or a SAML-only IdP such as ADFS                                                                                                                                                            |
| IAM-008 | SCIM provisioning                | P2  | ⬜     |                                                                                                                                                                                                                                                                                         |
| IAM-009 | MFA enforcement                  | P1  | ✅     | TOTP and single-use recovery codes for local password sign-in, a second step after the password, per-organisation "require" (break-glass included), admin and CLI resets (ADR-0052); SSO users get their IdP's MFA                                                                      |
| IAM-010 | API keys and service accounts    | P0  | ✅     | per-organisation keys owned by a user or service account; hashed, shown once, scoped, CLI `create-key`                                                                                                                                                                                  |
| IAM-011 | Token expiry and revocation      | P0  | ✅     | key expiry and revocation; sessions idle 12 h / absolute 7 days; revocation closes live streams (not for CLI changes)                                                                                                                                                                   |
| IAM-012 | Session management               | P1  | 🟡     | cookie sessions with timeouts and revocation on password/role change; no session list or sign-out-everywhere                                                                                                                                                                            |
| IAM-013 | Audit logs                       | P1  | ✅     | `audit_events`, append-only, per organisation: sign-in, keys, members, sessions, devices, reservations, control, restricted-route use, denials (ADR-0014); dashboard Config → Audit log with filters and export                                                                         |
| IAM-014 | IP allowlisting                  | P1  | ✅     | per-organisation CIDR lists (IPv4/IPv6) checked wherever a principal resolves: sessions, keys, `/wd/hub`, `/xenon/mcp`, stream and WebDriver tokens, live connections at re-check; 403 `ip_not_allowed`; trust-proxy aware; no person exempt, lock-out refused, CLI recovery (ADR-0053) |
| IAM-015 | Fine-grained policies            | P1  | ⬜     |                                                                                                                                                                                                                                                                                         |
| IAM-016 | Multiple organisations / tenants | P1  | 🟡     | many organisations per Hub, users in several, organisation switch; shared Node pools ⬜                                                                                                                                                                                                 |

## 16. Security, compliance and data governance

| Id      | Feature                              | Pri | Status | Notes                                                                                                                  |
| ------- | ------------------------------------ | --- | ------ | ---------------------------------------------------------------------------------------------------------------------- |
| SEC-001 | TLS everywhere                       | P0  | 🟡     | supported (`wss`/`https`); terminated by a proxy                                                                       |
| SEC-002 | mTLS Hub ↔ Node                      | P0  | ✅     |                                                                                                                        |
| SEC-003 | Encrypted artifact storage           | P0  | ✅     | SSE-S3 (or SSE-KMS) signed into every upload and verified before an artifact is available (ADR-0012)                   |
| SEC-004 | Secrets management                   | P0  | 🟡     | hashed Node credentials; secret store ⬜                                                                               |
| SEC-005 | Tenant isolation                     | P0  | ✅     | v1 REST, `/wd/hub`, streams, live events and webhooks scoped; isolation matrix; legacy routes removed (XEN-070)        |
| SEC-006 | Device access audit                  | P1  | ✅     | session, lease, maintenance/quarantine, reservation and control records with actor, key and address                    |
| SEC-007 | Retention policies                   | P1  | ✅     | artifacts per organisation and kind; audit trail only lengthened; legal hold (ADR-0051)                                |
| SEC-008 | Artifact access control              | P0  | ✅     | `artifacts:read`, organisation-scoped (404 across organisations), isolation matrix rows                                |
| SEC-009 | Secure device reset between sessions | P0  | 🟡     | ADR-0013: user apps wiped (iOS: dev-signed or library builds); Android system apps, accounts ⬜; iOS keychain: cannot  |
| SEC-010 | Customer-managed keys                | P2  | ⬜     |                                                                                                                        |
| SEC-011 | Data residency                       | P2  | ⬜     |                                                                                                                        |
| SEC-012 | Private device pools                 | P1  | ⬜     |                                                                                                                        |
| SEC-013 | Vulnerability / dependency scanning  | P1  | 🟡     | npm, Cargo, Hub image gated on HIGH+ in CI, triage with expiry (XEN-157); Gradle: Renovate only ⬜                     |
| SEC-014 | SBOM                                 | P1  | 🟡     | CycloneDX per Node archive (Rust) and image, provenance attested; APK contents ⬜                                      |
| SEC-015 | Security event monitoring            | P1  | ⬜     |                                                                                                                        |
| SEC-016 | Audit export                         | P1  | ✅     | `GET /xenon/api/v1/audit/export` (NDJSON, `audit:read`, own organisation only); retention `XENON_AUDIT_RETENTION_DAYS` |
| SEC-017 | Compliance evidence and reporting    | P1  | ⬜     | features support audits; certification needs processes and assessors                                                   |
| SEC-018 | Backup and disaster recovery         | P1  | 🟡     | database: verified hourly dumps, whole restore drilled in CI; bucket by its own replication (ADR-0050)                 |

## 17. Analytics and administration

| Id      | Feature                   | Pri | Status |
| ------- | ------------------------- | --- | ------ | --------------------------------------------------------------------------------------- |
| ANA-001 | Device utilisation        | P1  | ✅     | time in use, available, offline, maintenance per device from `device_events` (ADR-0033) |
| ANA-002 | Node utilisation          | P1  | 🟡     | the sum of a Node's devices (ADR-0033); a Node's own uptime history ⬜                  |
| ANA-003 | Success / failure trends  | P0  | 🟡     | pass rate against the period before on the Sessions page (XEN-184); trend chart ⬜      |
| ANA-004 | Duration analytics        | P1  | ⬜     |
| ANA-005 | Availability analytics    | P1  | ✅     | availability per device and Node (ADR-0033)                                             |
| ANA-006 | Device failure rates      | P1  | ✅     | sessions and failure rate per device and Node (ADR-0033)                                |
| ANA-007 | Flaky-test trends         | P2  | ⬜     |
| ANA-008 | Team usage                | P1  | ⬜     |
| ANA-009 | Parallel utilisation      | P1  | ⬜     |
| ANA-010 | Cost and capacity         | P1  | ⬜     |
| ANA-011 | Custom dashboards         | P2  | ⬜     |
| ANA-012 | Scheduled reports         | P1  | ⬜     |
| ANA-013 | Usage and quota reports   | P1  | ⬜     |
| ANA-014 | Platform health dashboard | P0  | ✅     | the Lab page and `/xenon/api/v1/lab/health` (ADR-0033)                                  |

## 18. Operations and support

| Id      | Feature                     | Pri | Status | Notes                                                                                                                                                                                                  |
| ------- | --------------------------- | --- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| OPS-001 | Platform status dashboard   | P0  | 🟡     | the Lab page: Nodes, devices, queue, alerts (ADR-0033); the Hub's own dependencies ⬜                                                                                                                  |
| OPS-002 | Health and readiness checks | P0  | ✅     | `/xenon/health/live`, `/ready` (database, wiring, storage)                                                                                                                                             |
| OPS-003 | Metrics, logs, tracing      | P0  | 🟡     | Prometheus `/xenon/api/v1/metrics` (ADR-0033); session, lease and command spans, Node spans over OTLP when configured, opt-in OTLP logs, live events with heals, heal and recording metrics (ADR-0040) |
| OPS-004 | Alerting                    | P1  | 🟡     | Node offline, device offline, queue stalled through webhooks and Slack (ADR-0033); email, paging ⬜                                                                                                    |
| OPS-005 | Automated backup            | P1  | ✅     | `scripts/backup/xenon-backup.sh`: verified `pg_dump`, checksum, pruning, S3 copy, staleness metric; bucket by its own replication (ADR-0050)                                                           |
| OPS-006 | Disaster recovery           | P1  | 🟡     | `xenon-restore.sh`, runbook `docs/backup-and-restore.md` (RPO 1 h, RTO about 1 h), drill in CI; bucket restore not drilled; no point-in-time                                                           |
| OPS-007 | Hub HA                      | P2  | 🟡     | ownership logic is multi-process safe; deployment ⬜                                                                                                                                                   |
| OPS-008 | Database failover           | P2  | ⬜     |                                                                                                                                                                                                        |
| OPS-009 | Rolling Node upgrades       | P1  | ⬜     |                                                                                                                                                                                                        |
| OPS-010 | Version compatibility       | P1  | 🟡     | protocol version checked; negotiation ⬜                                                                                                                                                               |
| OPS-011 | Support bundles             | P1  | ⬜     |                                                                                                                                                                                                        |
| OPS-012 | Configuration validation    | P0  | 🟡     | at startup                                                                                                                                                                                             |
| OPS-013 | Operational audit history   | P1  | ⬜     |                                                                                                                                                                                                        |
| OPS-014 | Support workflows           | P2  | ⬜     |                                                                                                                                                                                                        |
| OPS-015 | Branding / white-labelling  | P2  | ⬜     |                                                                                                                                                                                                        |
| OPS-016 | Public status page          | P2  | ⬜     | Hub, Node and stream uptime; incident history                                                                                                                                                          |

## 19. Further capabilities (tracked as epics)

| Epic                           | Contents                                                                                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LAB — physical lab management  | USB hub/port discovery and mapping, disconnect detection, power/charging, host health, USB bandwidth diagnostics, reboot and recovery, lab inventory, replacement workflows, capacity                                     |
| ADV — advanced device testing  | foldables, multi-window, tablets, accessibility and screen readers, camera/QR, NFC, Bluetooth, movement simulation, background/foreground, push notifications, deep and universal links, calls and SMS, upgrade/migration |
| INTEL — test intelligence      | failure patterns, cross-device comparison, device-specific failures, flaky tests, coverage advice, performance regressions, backend trace correlation, failure summaries, app vs infrastructure classification            |
| DX — developer experience      | element hierarchy inspector, live interaction, command history, request inspection, failure bundles, CLI device operations, SDK, IDE extension, local agent, interactive debugging, PR-triggered runs                     |
| DEPLOY — enterprise deployment | self-hosted, customer Nodes, private pools, multi-DC and multi-region, HA, DR, customer storage, air-gapped, customer certificates and secrets, cross-org administration                                                  |

Each epic is broken into ids when it is scheduled.

## Prior art in the original Xenon plugin

The original Appium plugin (`@xenon-device-management/xenon`, 2.39, a sibling checkout named `xenon`;
read-only reference, see `AGENTS.md`) already ships many ⬜ features below. Port its logic and
lessons, not its Appium-coupled code: in Xenon each one runs on protocol v1, the Rust Node,
organisation scoping and the lease model. Retiring the legacy path (XEN-070) recorded what it
dropped without a port as ⬜ rows above (CTRL-016, APP-018, NOD-019, NOD-020, DBG-026, EXE-021);
everything else it removed is listed in `CHANGELOG.md`.

| Catalogue ids             | In the plugin                                                                 | Plugin module (`src/…`)                          | Limits there                                                               |
| ------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------- |
| STR-010, DBG-002, MLT-010 | Session video; several phones recorded side by side                           | `services/recording`                             |                                                                            |
| STR-019                   | Marks drawn on screens while recording; downloadable proof bundle             | `services/recording`                             |                                                                            |
| DBG-004, DBG-005, DBG-006 | Live, filtered device logs per session                                        | `services/logcat`                                | built: ADR-0029; iOS from syslog, not os_trace                             |
| DBG-009–011, DBG-025      | Network capture through a proxy, request mocks, HAR export, live view, timing | `services/interceptor`                           | Android and set-up iPhones (not simulators)                                |
| CFG-005–CFG-009           | Network profiles from added latency to offline; airplane mode and Wi-Fi radio | `services/network`, `NetworkConditioningService` | built: XEN-133; phones by the agent VPN (ADR-0049)                         |
| PERF-004, PERF-005        | CPU and memory per session                                                    | `services/metrics`                               | iOS: no device memory; thresholds: Xenon's own                             |
| DBG-016, DBG-022          | Failure categories with a runbook; likely cause from an AI provider           | `services/ai`, session insights                  |                                                                            |
| DBG-019                   | One-click bug report bundling a session's evidence                            | `services/bug-report`                            |                                                                            |
| AUT-031, AUT-034          | Six-step self-healing on a failed find; Selector health page with fixes       | `services/healing`, `services/selector-health`   | built: XEN-186 (all but Resilio, ADR-0047)                                 |
| AUT-032                   | Locators by on-screen text (OCR) or an AI description                         | `services/omni-vision`, `services/ocr`           | built: XEN-186 (ADR-0041)                                                  |
| AUT-005                   | Inspector: element tree, suggested locators, generated test code              | `services/inspector`                             | built: ADR-0042; recorder in Java only                                     |
| AUT-013                   | Auto-wait and smart tap (`xe:smartTap`)                                       | `services/autowait`                              | built: `xe:smartTap` (ADR-0041), autowait (XEN-186, ADR-0027)              |
| CTRL-014                  | Read the device clipboard remotely                                            | `app/routers/control.ts`                         | built for Android and iPhone: ADR-0029                                     |
| STR-014, STR-015          | Single-use, short-lived stream and download tickets                           | `services/token`                                 | built: ADR-0015                                                            |
| IAM-013                   | Audit records, event and request logs                                         | `app/routers/audit.ts`, `EventLogService`        | built: ADR-0014                                                            |
| IAM-004                   | Teams and projects deciding who may use which device                          | `services/device-access`, `TeamService`          | built: ADR-0038 (teams on pools); no projects                              |
| INT-018                   | MCP server for AI agents with OAuth-scoped tokens                             | `mcp`, `services/oauth`                          | built: ADR-0030 (keys), ADR-0045 (OAuth), on-demand recording (ADR-0048)   |
| INT-002, INT-010          | Webhooks and Slack on device, session and selector events                     | `app/routers/webhook.ts`, `NotificationService`  | built: ADR-0028; healing event and digest                                  |
| INT-019                   | `xe:` capabilities, `xe:options`, `xenon: setSessionStatus` and siblings      | `XenonCapabilityManager`, `commands`             | built: ADR-0027; `xenon://` ids from Xenon's own library (ADR-0060)        |
| SCH-008, MLT-001          | SDK leases: several phones leased with a heartbeat, sessions run on a lease   | `services/lease`, `app/routers/sdk-leases.ts`    | built: ADR-0030                                                            |
| SCH-003                   | Device filters `minSDK`, `maxSDK`, `filterByHost`, `iPhoneOnly`, `iPadOnly`   | `XenonCapabilityManager`                         | built: ADR-0020 selectors                                                  |
| DEV-001, DEV-002          | iOS simulators and cloud-provider devices as lab devices                      | `device-managers`, `device-managers/cloud`       | simulators: ADR-0039 (library builds install, XEN-188); cloud: won't build |
| EXE-019, ANA-003          | Sessions and builds pages: totals, build page, CSV export, copy failed tests  | `app/routers/build-export.ts`, `dashboard`       | built: XEN-184; no trend chart                                             |
| CTRL                      | Shell terminal on a controlled phone                                          | `app/routers/control.ts`                         | constitution 15: no shell                                                  |
| OPS-003                   | OpenTelemetry traces and metrics, Prometheus endpoint, real-time event stream | `services/telemetry`, `services/tracing`         | built: ADR-0040 (Hub and Node spans, logs, `/v1/events`, heals)            |
| SEC-007, ART-006          | Retention of builds and recordings, with a Maintenance page                   | `services/CleanupService`                        | built: ADR-0051 (Data retention page); app builds kept until deleted       |
| IAM-012                   | Password-reset email                                                          | `services/EmailService`                          | built: SMTP, forgot-password (XEN-188)                                     |
| —                         | Xenon Control, the macOS app that installs and runs a server                  | `mac-app`                                        | Node installer: ADR-0021                                                   |

Features neither the plugin nor Xenon has today are the ⬜ rows without a plugin module above, among
them GPS, locale and time zone, biometrics, camera and media injection, appearance and font
scaling, visual regression (DBG-023), accessibility audits (DBG-024), the flow recorder (AUT-033),
iOS network conditioning and capture, and the status page (OPS-016). Push notifications, deep and
universal links, calls and SMS, camera/QR and screen readers stay in the ADV epic until scheduled;
mobile browser testing is a later expansion (product boundaries below).

## Product boundaries

| Area                               | Decision                                             |
| ---------------------------------- | ---------------------------------------------------- |
| Native Android and iOS app testing | core                                                 |
| Real-device manual testing         | core                                                 |
| Native automation engine           | core                                                 |
| Distributed device farm            | core                                                 |
| Multi-device testing               | core differentiator                                  |
| Mobile browser testing             | later expansion                                      |
| Desktop browser testing            | separate product decision                            |
| Apple TV, Android TV, OTT          | later expansion                                      |
| Simulators and emulators           | iOS simulators opt-in per Node (ADR-0039); emulators |
| AI test generation                 | later expansion                                      |

## Summary

Counts are maintained by hand; recount when statuses change.

| Area                | Features | ✅      | 🟡      | ⬜      |
| ------------------- | -------- | ------- | ------- | ------- |
| 1 Devices           | 18       | 10      | 3       | 5       |
| 2 Nodes             | 20       | 9       | 4       | 7       |
| 3 Scheduling        | 18       | 15      | 1       | 2       |
| 4 Streaming         | 19       | 9       | 6       | 4       |
| 5 Control           | 17       | 9       | 4       | 4       |
| 6 Automation engine | 34       | 2       | 20      | 12      |
| 7 Apps              | 19       | 7       | 2       | 10      |
| 8 Configuration     | 21       | 3       | 12      | 6       |
| 9 Execution         | 21       | 5       | 5       | 11      |
| 10 Diagnostics      | 26       | 7       | 12      | 7       |
| 11 Multi-device     | 15       | 1       | 9       | 5       |
| 12 Performance      | 14       | 4       | 0       | 10      |
| 13 Artifacts        | 13       | 3       | 5       | 5       |
| 14 Integrations     | 19       | 3       | 6       | 10      |
| 15 IAM              | 16       | 8       | 5       | 3       |
| 16 Security         | 18       | 7       | 6       | 5       |
| 17 Analytics        | 14       | 4       | 2       | 8       |
| 18 Operations       | 16       | 2       | 7       | 7       |
| **Total**           | **338**  | **108** | **109** | **121** |
