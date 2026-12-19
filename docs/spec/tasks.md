# Tasks

The delivery plan towards the full feature catalogue (`feature-catalogue.md`). Tasks reference
catalogue ids; a task is done when its acceptance criteria and the definition of done (bottom) hold.
Status: ✅ done · 🟡 partial · ⬜ not started.

Phases follow the catalogue's delivery roadmap. Enterprise-grade architecture (leases, fencing,
outbound Nodes, organisation-scoped data) is in from the start; functionality lands in milestones.

## Done so far

| Id          | Task                                                                                                                                                                              | Catalogue                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| XEN-001–003 | Spikes: Android scrcpy from Rust, iOS capture without WDA, iOS input runner (ADR-0005–0007)                                                                                       | STR-001/002, CTRL-001/002                                                     |
| XEN-010–020 | Hub control plane: state machine, leases with fencing, protocol v1, gateway, registry, persisted queue, reservations, maintenance/quarantine, history, FakeNode + Postgres suites | DEV-001–003/011/012, SCH-001/002/005/006/009/010/014/016, NOD-002/008/009/014 |
| XEN-030–034 | Rust Node: enrollment, fencing state, Android + iOS discovery, lease commands, clean shutdown                                                                                     | NOD-004/005/008/009                                                           |
| XEN-040–043 | Remote control: media channel, relay, Android + iOS streams and input, dashboard screen                                                                                           | STR-001–004/009, CTRL-001–006/008/009                                         |
| XEN-050     | WebDriver compatibility adapter over a Node tunnel (ADR-0008)                                                                                                                     | AUT-023/024 (partial)                                                         |
| XEN-052     | Artifact storage: `artifacts` table, S3/MinIO with SSE, Node upload over the control channel, signed downloads, isolation rows (ADR-0012)                                         | ART-005, SEC-003/008, ART-001–004/009 (partial)                               |
| XEN-060–063 | Organisations, users, password sign-in, roles, scoped API keys and service accounts, organisation scoping on every v1 surface, isolation matrix (ADR-0011)                        | IAM-001 (partial), IAM-002/003/010/011, SEC-005, IAM-012/016 (partial)        |
| XEN-064     | Audit log: append-only, organisation-scoped `audit_events` emitted by services, read and NDJSON export with `audit:read`, retention sweep (ADR-0014)                              | IAM-013, SEC-006/016, CTRL-012                                                |

## Next up (recommended order)

**v0.6 Test Intelligence** — [implementation plan](../plans/v0.6-test-intelligence.md),
[ADR-0064](../adr/0064-build-comparison.md). Steps 1 (verdict and visibility contracts), 2
(`GET /builds/comparison`) and 3 (the Insights tab of a build's page, EXE-019) are done. Next are
automatic baselines and test history (XEN-161), then failure and device analysis, and CI summaries.
The plan tracks the proposed work separately from shipped catalogue entries.

| #   | Id             | Task                                                                               | Why now                                                                                                                             |
| --- | -------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1   | XEN-110 ✅     | Device cleanup and secure reset (built, ADR-0013)                                  | done 2026-11-25; reinstall not run with an ad-hoc/enterprise build; limits (store apps, keychain) in ADR-0013                       |
| —   | XEN-065 ✅     | Signed short-lived stream tokens (done 2026-11-22, ADR-0015)                       | —                                                                                                                                   |
| —   | XEN-066 ✅     | mTLS for Nodes; single-use, per-organisation enrollment (ADR-0016)                 | left: pin rotation and Node revocation routes (enrollment tokens are on the dashboard's Nodes page)                                 |
| —   | XEN-064 ✅     | Audit log and export (done 2026-11-22, ADR-0014)                                   | per-organisation retention done (XEN-067, ADR-0051); left: sweep-ended leases and reservations                                      |
| —   | XEN-052 ✅     | Artifact storage (done 2026-11-22, ADR-0012)                                       | left: producers (XEN-053, XEN-113, XEN-123); retention done (XEN-067, ADR-0051)                                                     |
| —   | XEN-123 🟡     | Evidence of Appium sessions: timeline, failure screenshots, device logs (ADR-0026) | re-scoped from native executions to `/wd/hub`; left: native-runtime timeline (needs XEN-122), live log view, recording on failure   |
| —   | XEN-100 ✅     | Native automation proof (done 2026-11-21, ADR-0010)                                | —                                                                                                                                   |
| —   | XEN-060–063 ✅ | Identity, roles, scoped keys, tenant isolation (done 2026-11-21, ADR-0011)         | left: projects (teams done, XEN-150), SAML/SCIM (XEN-061; OIDC and MFA built, see there), Node-to-organisation assignment (XEN-066) |

## Plugin parity (ADR-0027)

What a team moving from the Xenon plugin (2.39) still misses, in the order to build it. The map of
plugin modules is "Prior art" in `feature-catalogue.md`. Each task ends by turning its refusal or
gap in `automation/pluginCompat.ts` into a translation.

| #   | Id         | Task                                                                                                                                                                                                                          | Catalogue               | Needs                               |
| --- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- | ----------------------------------- |
| 1   | XEN-180 ✅ | Plugin capabilities and session commands at `/wd/hub` (done 2026-11-26)                                                                                                                                                       | INT-019, EXE-012        | —                                   |
| 2   | XEN-181 ✅ | Device filters: OS range, Node, iPhone or iPad, several UDIDs (done 2026-11-26)                                                                                                                                               | SCH-003                 | —                                   |
| 3   | XEN-182 ✅ | v1 webhooks and Slack on device and session events (done 2026-11-26, ADR-0028)                                                                                                                                                | INT-002, INT-010        | —                                   |
| 4   | XEN-183 ✅ | Live device-log view; clipboard read (done 2026-11-26, ADR-0029)                                                                                                                                                              | DBG-004–006, CTRL-014   | protocol, Node, device run          |
| 5   | XEN-184 ✅ | Sessions and builds pages: totals, build page, CSV export, tags (done 2026-11-26)                                                                                                                                             | EXE-012/019             | Hub and dashboard                   |
| 6   | XEN-185 ✅ | MCP server, SDK leases (ADR-0030), OAuth sign-in for agents (2026-11-29, ADR-0045); on-demand recording: XEN-187                                                                                                              | INT-018, SCH-008        | Hub only                            |
| 7   | XEN-186 🟡 | Self-healing, all tiers (ADR-0031, 0047), Selector Health, hotspots, digest, org switch; OCR/AI vision (ADR-0041); inspector, finds, apps, read-only attach to a running test (ADR-0042); autowait                            | AUT-005/013/031/032/034 | page source and screenshot per find |
| 8   | XEN-133 🟡 | Network profiles, airplane mode (ADR-0032); real phones shaped by the agent's VPN (ADR-0049), from the app's first connection, run through the Hub with Chrome, UDP packet loss (2026-12-01); TCP loss not offered (ADR-0049) | CFG-005–009             | Node, device run                    |
| 9   | XEN-136 🟡 | Network capture, mocks, HAR, live view, timings, emulator CA below API 34 (2026-11-29, ADR-0034); left: iOS                                                                                                                   | DBG-009–011/025         | XEN-142 proxy path, device run      |
| 10  | XEN-138 ✅ | CPU and memory, iOS app figures, thresholds, trends (2026-11-29, ADR-0035); iOS device memory not read                                                                                                                        | PERF-004/005/011/012    | Node, device run                    |
| 11  | XEN-137 ✅ | Failure categories, AI analysis, bug report with the recording cut to its window (2026-11-29, ADR-0036); app crash and ANR detection from logcat and iPhone crash reports (2026-12-02, DBG-007/008, ADR-0058)                 | DBG-007/008/016/019/022 | XEN-123                             |
| 12  | XEN-187 🟡 | Marks, bookmarks, proof bundle, side-by-side (ADR-0037); on-demand, burn-in (2026-11-29, ADR-0048), run on a Galaxy S9 and an iPhone, the Hub image's ffmpeg checked in CI (2026-12-01)                                       | STR-019, MLT-010        | XEN-053                             |
| 13  | XEN-150 ✅ | Teams on pools, hidden devices, team keys, apps (2026-11-27, ADR-0038); projects wait, quotas XEN-132                                                                                                                         | IAM-004/005             | —                                   |
| 14  | XEN-188 🟡 | Simulators with locale and library app installs (ADR-0039); reset email; OTel spans on Hub and Node (lease too), OTLP logs, heal and recording metrics, live events with heals (ADR-0040). No cloud devices                   | DEV-001/002, OPS-003    | Node                                |

## Phase 1 — Core device farm (remaining)

| Id         | Task                                                                            | Catalogue                     | Depends on | Acceptance                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------- | ----------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| XEN-004    | Multi-device capture on one Mac; USB replug recovery                            | STR-002, DEV-005              | —          | 3 iPhones + 3 Android streaming on one host; replug recovers without restart                                                                               |
| XEN-035 🟡 | Node installer and service units (launchd, systemd), bundled helpers            | NOD-001                       | —          | install on a clean Mac and Linux box in one command; survives reboot (built, ADR-0021; left: real reboot)                                                  |
| XEN-044 ✅ | Orientation handling                                                            | STR-007                       | —          | stream and touches follow a rotation (done 2026-11-24); CTRL-007 and CFG-004 are `docs/superpowers/specs/2026-12-06-device-rotation-design.md`             |
| XEN-046 🟡 | Signed capture helper and input runner                                          | STR-002, CTRL                 | —          | no permission re-prompt after upgrade (built for a free team, ADR-0022; left: watch an upgrade keep the camera permission; Developer ID needs a paid team) |
| XEN-101 ✅ | Connection vs operational state split                                           | DEV-005, DEV-010              | —          | `connection_state` + history table; `device-lifecycle.md` updated                                                                                          |
| XEN-102 ✅ | Capability detection and matrix                                                 | DEV-007, NOD-013              | XEN-101    | Nodes report device capabilities; unsupported operations return `unsupported`                                                                              |
| XEN-103 ✅ | Groups, pools, metadata; allocate by model, manufacturer, capability            | DEV-008/009, SCH-003/004      | XEN-102    | request by group and capability; pools restrict who can allocate (ADR-0020; managed over the API)                                                          |
| XEN-104 ✅ | Duplicate identity detection                                                    | DEV-013                       | —          | same UDID on two Nodes flagged, not double-allocated (done 2026-11-24)                                                                                     |
| XEN-105 ✅ | Health monitoring: battery, storage, memory, temperature                        | DEV-006, NOD-006/007          | —          | metrics in device detail; `degraded` Node state (done, ADR-0023; iOS has no memory or temperature)                                                         |
| XEN-110 ✅ | Device cleanup and secure reset after every lease                               | SCH-007/015, SEC-009, CFG-020 | —          | app data cleared (iOS: dev-signed, or reinstalled from the library), home, forwards; failure quarantines                                                   |
| XEN-111 ✅ | App library on v1; install, uninstall, launch, terminate via Node commands      | APP-001/003–006/008           | XEN-052    | upload APK/IPA once, install on any leased device (done; iOS launch/terminate unsupported)                                                                 |
| XEN-112 ✅ | App signing and provisioning validation                                         | APP-014                       | XEN-111    | unsigned or wrongly provisioned IPA rejected with a clear reason (done; profile CMS signature not verified)                                                |
| XEN-052 ✅ | Object storage (S3/MinIO), `artifacts` table, presigned upload, signed download | ART-001–005, SEC-003/008      | —          | upload from Node, download via short-lived URL, encrypted at rest (done, Rust Node uploader included)                                                      |
| XEN-053 🟡 | Session recording                                                               | STR-010, DBG-002              | XEN-052    | MP4 per session playable in the dashboard (built, ADR-0018; opt-in)                                                                                        |
| XEN-113 ✅ | Screenshot from the dashboard                                                   | STR-011                       | XEN-052    | saved as an artifact (done 2026-11-24; iOS through the open stream's input runner)                                                                         |
| XEN-066 ✅ | mTLS for Nodes; single-use enrollment tokens                                    | NOD-003, SEC-002              | —          | Node without a valid client certificate refused (done, ADR-0016)                                                                                           |
| XEN-060 ✅ | Organisations, users, memberships                                               | IAM-001/002, SEC-005          | —          | isolation tests on every surface (done; Nodes move between organisations by database update until XEN-066)                                                 |
| XEN-062 ✅ | Scoped API keys, service accounts, expiry, revocation                           | IAM-010/011                   | XEN-060    | scopes enforced; `xenon:reservedBy` bound to the caller (done)                                                                                             |
| XEN-063 ✅ | RBAC on leases, streams, control, automation                                    | IAM-003, STR-014              | XEN-060    | viewer cannot control; engineer limited to own sessions (done; policies are XEN-150)                                                                       |
| XEN-065 ✅ | Signed short-lived stream tokens                                                | STR-014, STR-015              | XEN-062    | no API key in viewer URLs; shareable time-limited view links (ADR-0015)                                                                                    |
| XEN-070 ✅ | Retire the legacy path (audit and design 2026-11-29)                            | —                             | XEN-063    | dashboard and APIs use v1 only (done 2026-11-29, 0.2.0: `CHANGELOG.md`; gaps left as ⬜ catalogue rows)                                                    |
| XEN-071 ✅ | CI with Postgres and Rust tests                                                 | OPS                           | —          | red PR on any failure (all jobs pass locally; first GitHub run pending)                                                                                    |

## Phase 2 — Native automation platform

| Id         | Task                                                                                                         | Catalogue                            | Depends on       | Acceptance                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| XEN-100 ✅ | **Native proof:** Android instrumentation agent + iOS XCTest agent + command protocol + minimal Node runtime | AUT-001–004/006/007/010/011/015      | —                | the `automation-runtime.md` example passes on a Pixel and an iPhone without Appium; step timeline produced; latency measured; ADR written                     |
| XEN-120    | Locators, waits, assertions, state checks                                                                    | AUT-005–008/012–014                  | XEN-100          | conformance suite passes on both platforms                                                                                                                    |
| XEN-121    | Test format (YAML) and execution submission API                                                              | AUT-018–021, EXE-001/003             | XEN-100          | run a test file from the CLI and API                                                                                                                          |
| XEN-122    | Execution manager: `executions`, cancellation, timeouts, cleanup, history                                    | EXE-001/008–010/019/020, AUT-023/026 | XEN-121          | executions listed with status and evidence                                                                                                                    |
| XEN-123 🟡 | Timeline and evidence: command timeline, step screenshots, video, logcat, iOS logs                           | DBG-001–006/014/017/018, AUT-027     | XEN-052, XEN-122 | one correlated timeline per execution in the dashboard (Appium sessions done first, ADR-0026; executions wait for XEN-122)                                    |
| XEN-124    | Element inspector                                                                                            | AUT-005, DX                          | XEN-120          | click on screen → locator suggestion                                                                                                                          |
| XEN-125    | Parallel execution and suites                                                                                | AUT-024, EXE-002–004                 | XEN-122          | suite across 5 devices in parallel                                                                                                                            |
| XEN-126    | Retry and recovery policies                                                                                  | AUT-022, EXE-011                     | XEN-122          | configurable step and test retries                                                                                                                            |
| XEN-127    | WebDriver on the native runtime                                                                              | AUT-001                              | XEN-120          | `/wd/hub` suites run without Appium installed                                                                                                                 |
| XEN-056 ✅ | Kill Appium's child processes with the session (while the adapter uses Appium)                               | —                                    | —                | no orphaned helpers after quit (done 2026-11-23: process group + watchdog; quit, Node SIGTERM and `kill -9` verified on a Pixel, and on an iPhone by XEN-051) |
| XEN-051 ✅ | iOS sessions through the WebDriver adapter                                                                   | —                                    | —                | XCUITest session through `/wd/hub` (done 2026-11-24: Node-started WebDriverAgent, ADR-0008; verified on an iPhone 17 Pro Max, iOS 27.2.1)                     |

## Phase 3 — Enterprise testing capabilities

| Id         | Task                                                                                                                                                                                                                                                                              | Catalogue                        | Depends on       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ---------------- |
| XEN-130 ✅ | Atomic multi-device allocation (done 2026-11-25, ADR-0022)                                                                                                                                                                                                                        | SCH-008, MLT-001                 | —                |
| XEN-131 🟡 | Multi-device executions: roles, barriers, shared data, group reporting (runtime part done 2026-11-26; left: Hub-driven runs after XEN-122, MLT-002/014)                                                                                                                           | MLT-002–009/011/012/014, AUT-025 | XEN-130, XEN-122 |
| XEN-132 ✅ | Quotas, fair scheduling, reservation calendar (team device limits built 2026-11-29, SCH-012, ADR-0046; fair scheduling across teams built 2026-12-02, SCH-013, ADR-0056; reservation calendar built 2026-12-02, SCH-011, ADR-0057; project quotas stay with SCH-012: no projects) | SCH-011–013                      | XEN-060          |
| XEN-133    | Network conditions: switching, throttling, latency, loss, offline                                                                                                                                                                                                                 | CFG-005–009                      | XEN-102          |
| XEN-134 ✅ | Device settings: locale, time zone, appearance, font scale, date/time, location (ADR-0024; left: dark mode)                                                                                                                                                                       | CFG-001–003/017–019              | XEN-102          |
| XEN-135 🟡 | Camera, biometrics, passcode, notifications, permissions (2026-12-02, ADR-0055): Android screen-lock PIN built; the rest through Appium; PIN run on a Galaxy S9                                                                                                                   | CFG-011/014–016                  | XEN-102          |
| XEN-136    | Network inspection and HAR; request mocks                                                                                                                                                                                                                                         | DBG-009–011/025                  | XEN-123          |
| XEN-137    | Crash and ANR detection (✅ 2026-12-02, ADR-0058); failure classification                                                                                                                                                                                                         | DBG-007/008/016                  | XEN-123          |
| XEN-138    | Performance metrics and thresholds                                                                                                                                                                                                                                                | PERF-001–005/007–009/011/014     | XEN-123          |
| XEN-139 🟡 | CLI ✅ and OpenAPI of v1 ✅ (2026-11-27, `docs/cli.md`); left: SDKs (TypeScript, Java/Kotlin), test-file submission (XEN-121), Hub-served spec                                                                                                                                    | INT-003/012/013/015              | XEN-121          |
| XEN-140    | CI integrations (GitHub Actions, Jenkins, GitLab, Azure DevOps), build traceability                                                                                                                                                                                               | INT-004–008/016                  | XEN-139          |
| XEN-141    | Webhooks on v1 ✅, Slack ✅ (XEN-182) and the dashboard page ✅; Teams, Jira ⬜                                                                                                                                                                                                   | INT-002/009–011                  | XEN-122          |
| XEN-142    | Private-network tunnel 🟡 Android under Appium (ADR-0025); iOS ⬜                                                                                                                                                                                                                 | INT-017                          | —                |
| XEN-143    | Manual takeover with automation pause                                                                                                                                                                                                                                             | CTRL-010/013                     | XEN-122          |

## Phase 4 — Enterprise management

| Id         | Task                                                                                                                             | Catalogue                      |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| XEN-061 🟡 | Entra and generic OIDC built (ADR-0044, ADR-0054), fake IdPs only; MFA built (ADR-0052); SAML deferred (ADR-0054), sessions left | IAM-006/007/009/012            |
| XEN-064 ✅ | Audit log and export (ADR-0014)                                                                                                  | IAM-013, SEC-006/016, CTRL-012 |
| XEN-150    | Project and device-group permissions, fine-grained policies (IP allowlists built, ADR-0053)                                      | IAM-004/005/014/015            |
| XEN-151    | SCIM provisioning                                                                                                                | IAM-008                        |
| XEN-152    | Private device pools; multiple tenants                                                                                           | SEC-012, IAM-016               |
| XEN-067 ✅ | Retention policies and artifact lifecycle (ADR-0051)                                                                             | SEC-007, ART-006/007           |
| XEN-153    | Analytics: utilisation, trends, failure rates, usage, cost, scheduled reports                                                    | ANA-001–006/008–010/012/013    |
| XEN-154    | Platform health dashboard, alerting, support bundles                                                                             | ANA-014, OPS-001/004/011       |
| XEN-072 🟡 | Backups, restore runbook and drill done (ADR-0050); Hub HA, failover left                                                        | OPS-005–008, SEC-018           |
| XEN-155    | Node draining, remote configuration, rolling upgrades, version negotiation                                                       | NOD-010–012, OPS-009/010       |
| XEN-156    | Customer-managed storage                                                                                                         | ART-013                        |
| XEN-157 🟡 | Scanning gated in CI, release SBOMs + provenance; Gradle scan, APK SBOM left                                                     | SEC-013/014                    |
| XEN-073    | Observability: traces Hub → Node → agent, metrics, central Node logs                                                             | OPS-003, DBG-013               |
| XEN-074    | Load and soak (100 → 500 simulated devices; 24 h real-device)                                                                    | NFR                            |
| XEN-075    | Fault-injection suite (blueprint §13)                                                                                            | NFR                            |
| XEN-076    | Hosted Hub (hybrid): isolation review, monitoring, on-call                                                                       | —                              |
| XEN-077    | Billing and plans                                                                                                                | —                              |

## Phase 5 — Advanced and differentiation

| Id      | Task                                                                        | Catalogue                |
| ------- | --------------------------------------------------------------------------- | ------------------------ |
| XEN-160 | AI failure diagnosis and summaries                                          | DBG-022, INTEL           |
| XEN-161 | Flaky-test identification and trends                                        | DBG-021, ANA-007         |
| XEN-162 | Device health scoring, predictive failure, health-aware allocation          | DEV-017/018, SCH-017     |
| XEN-163 | Advanced performance profiling, battery, temperature                        | PERF-006/010/012/013     |
| XEN-164 | Smart test distribution, cost-aware scheduling                              | SCH-018                  |
| XEN-165 | Advanced multi-device: synchronised recordings, video conferencing          | MLT-010/013, STR-017/018 |
| XEN-166 | Air-gapped and multi-region deployment, customer keys, data residency       | DEPLOY, SEC-010/011      |
| XEN-167 | Audio streaming and injection; video injection; SIM                         | STR-013, CFG-010/012/013 |
| XEN-168 | IDE extension, AI-assisted authoring                                        | AUT-029/030, DX          |
| XEN-169 | Lab management epic (USB port mapping, power, bandwidth)                    | LAB                      |
| XEN-170 | Advanced device testing epic (foldables, NFC, Bluetooth, deep links, calls) | ADV                      |

## Realistic scale

The catalogue is several years of work for a single builder and roughly 18–30 months for a small
team. The order above front-loads what is P0 and what is riskiest (the native engine), so the
product is credible and usable at each phase rather than complete only at the end.

## Definition of done (every task)

- Unit tests for rules; Postgres tests for anything touching ownership, queueing or channels;
  three consecutive green runs.
- Real-device run for device I/O, with what was not covered written down.
- Failure and reconnect paths tested, not just the happy path.
- Structured logs; no secrets.
- `feature-catalogue.md` statuses, the area spec and ADRs updated in the same change.
- `pnpm lint`, `pnpm test`, `cargo test`, `cargo clippy` clean.
