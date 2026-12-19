# AGENTS.md

Instructions for anyone, human or AI agent, changing this repository. This is the single source of
working notes; `CLAUDE.md` only imports it. What changed in each release, breaking changes first,
is in `CHANGELOG.md` (0.2.0 retired the legacy TypeScript path, XEN-070).

## What this repository is

Xenon is a mobile device farm: a **Hub** (control plane, TypeScript) decides which device a user or
test gets; **Nodes** (Rust agents on the machines the phones are plugged into) talk to the devices.
Specifications live in `docs/spec/` (`feature-catalogue.md` is the master list of what Xenon must
do, with status); decisions in `docs/adr/`. Read `docs/spec/constitution.md` before your first
change.

| Path                      | What it is                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/core`           | Shared TypeScript: Prisma schema and migrations, device state machine, protocol v1 types                 |
| `packages/hub`            | Hub: REST, WebSocket gateways, leases, queue, stream relay, WebDriver endpoint, dashboard (`web/`)       |
| `packages/cli`            | `xenon` command-line client and the OpenAPI document of `/xenon/api/v1` (`docs/cli.md`)                  |
| `crates/xenon-node`       | Rust Node agent (the device agent going forward); see its README                                         |
| `crates/xenon-proto`      | Rust protocol v1 types                                                                                   |
| `crates/xenon-shaper`     | On-phone network shaping engine (smoltcp) for the Android agent VPN, ADR-0049                            |
| `proto/node-v1`           | Protocol v1 JSON Schema and shared fixtures — the source of truth for Hub↔Node                           |
| `native/ios-capture`      | macOS helper app that captures iPhone screens (CoreMediaIO)                                              |
| `native/ios-input-runner` | Build script for the iOS input runner (XCTest)                                                           |
| `native/ios-wda`          | Build script for the WebDriverAgent iOS WebDriver sessions run on (XEN-051)                              |
| `native/ios-agent`        | Xenon iOS automation agent (Swift XCTest, XcodeGen); `build.sh` prints its xctestrun                     |
| `native/android-agent`    | Xenon Android automation agent (Kotlin instrumentation); `gradle assembleDebug assembleDebugAndroidTest` |
| `examples/xenon-tests`    | Xenon tests for the native runtime: `xenon-node run-test <file> --udid <udid>`                           |
| `examples/kotest-appium`  | Kotest example that reports test cases to the Hub: `gradle -p examples/kotest-appium test`               |
| `scripts/`                | Node installer (`install-node.sh`), release packaging, Hub backup/restore (`scripts/backup/`, ADR-0050)  |
| `spikes/`                 | Throwaway experiments; never imported by product code                                                    |

pnpm + Turborepo for TypeScript (build order `core` → `hub`; `cli` and `tunnel` stand alone); a Cargo workspace at the root
for Rust. The original monolithic plugin (`@xenon-device-management/xenon`, a sibling checkout named
`xenon`) is read-only reference material: port from it, never edit it.

## Before you change anything

1. Find the spec for the area (`docs/spec/`) and the ADRs it cites. If your change contradicts a
   spec or ADR, update that document in the same change or stop and ask.
2. Device ownership, fencing, the device state machine and the Hub↔Node protocol are load-bearing.
   Changes there need tests that exercise a real Postgres (`*.pg.spec.ts`).

## How the current system fits together

- **Nodes** connect outbound to `/ws/nodes` (`packages/hub/src/node-gateway/NodeGateway.ts`), always
  served (the v1 path needs no Node token). A Node enrolls once with a single-use
  organisation token (`xne_…`, `NodeEnrollment.ts`, `POST /xenon/api/v1/node-enrollment-tokens`) and
  joins that organisation, or, when the Hub sets one, with the shared `XENON_NODE_TOKEN` into
  `org_default`; it gets
  its own credential. Admins issue, list and revoke tokens on the dashboard's Nodes page
  (`web/src/screens/NodeEnrollment.tsx`), which shows a token once and never in a command. Media (`/ws/nodes/media/:id`) and WebDriver tunnels (`/ws/nodes/tunnel/:id`)
  and network tunnels (`/ws/nodes/net/:id`, ADR-0025) and live device logs (`/ws/nodes/logs/:id`,
  ADR-0029) are further Node-opened channels. With
  `XENON_NODE_TLS_PORT/_CERT/_KEY` all five are served only
  on a mutual-TLS listener and each Node's self-signed certificate is pinned (`NodeTls.ts`,
  ADR-0016); every Node-channel upgrade goes through `admitNodeChannel`.
- **Drain and revoke** (ADR-0063, `node-gateway/NodeAdminService.ts`): a draining or revoked
  Node's devices are granted to no one, by the one condition `nodeTakesWork`
  (`node-gateway/nodeAvailability.ts`): a new path that grants a device, or asks whether it could,
  uses it. Revoke removes the credential, pin, capture CA and any drain, ends the leases through
  `LeaseService` (its sweep ends any that land later), drops the connection, and refuses the name's
  enrollment until restored. Routes need `nodes:enroll`.
- **Devices** are persisted by `DeviceRegistry` and change state only through `DeviceStateMachine`
  (`packages/core/src/device/`).
  A device has a lifecycle state and, separately, a `connection_state` (`CONNECTED`, `NOT_READY`,
  `DISCONNECTED`) driven by Node reports (a Node may say why not ready, `not_ready_reason`, which
  the dashboard words in `web/src/notReady.ts`); it is leasable only when `CONNECTED` and `AVAILABLE` (or
  `RESERVED` for its owner). Every change of either is a `device_events` row, written by a trigger;
  name the cause with `deviceCauseTx` (`packages/hub/src/device/deviceHistory.ts`).
- **Ownership** is a Postgres lease with a fencing token (`LeaseService`): kind `OWNERSHIP` for a
  running session, `RESERVATION` for a reservation (`/xenon/api/reservation`), separate from each
  other. A reserved device sits in `RESERVED`; only the reserving actor's sessions can take it
  (`xenon:reservedBy`, if sent, must be the caller).
- **Bookings** (ADR-0057, `packages/hub/src/booking/`, `routers/v1-booking.router.ts`): a future
  slot on one `Device.id` in `device_bookings` (never a future-dated `device_leases` row). From
  `XENON_BOOKING_QUIET_MINUTES` (15, 0 to 120) before it, `LeaseService.candidatesTx` and
  `reserveForSdkLeaseTx` grant the device to no one (the booker's sessions too), `reserve` and the
  extend paths refuse to reach into the window (`booked`), and a device booked within 2 hours sorts
  last for others. `BookingSweeper` (30 s, every Hub, `SKIP LOCKED`) turns a due booking into a
  `RESERVATION` through `LeaseService.reserve` with an `onReserved` callback, or marks it `delayed`
  with a reason, `missed` at its end, and `ended` once its lease is no longer active; a running
  test is never ended for a booking. Cancelling an active one releases by lease id through
  `ReservationManager`. Overlap is checked under the device row lock.
- **Sessions**: `POST /xenon/api/v1/sessions` (`LeasedSessionService`). Every request is stored in
  `session_requests` first (`SessionQueue`) and served by priority, then its place in the fair
  line (`fair_at`, ADR-0056: one second behind its team's last waiting request, so teams
  interleave), then arrival; every "ahead of me" query uses that one order, so waiting
  requests survive a Hub restart. A pass over the queue takes only what was queued when it began,
  so it always ends (a later arrival, of any priority, is the next pass's); nobody waits for the
  queue to go quiet. Clients poll `GET /xenon/api/v1/sessions/:id` or pass `waitMs`.
  `SessionHistory` records runs in the dashboard's `Session` table; end one as failed with
  `DELETE /xenon/api/v1/sessions/:id?result=failed&reason=...`. A person's take control is a
  manual session (`manual: true`, ADR-0059, `session/manualSessions.ts`): no session webhooks or
  `onFailed`, listed only in its creator's `GET .../sessions/recent-manual` until they keep it
  (`POST .../keep`, or a screenshot,
  recording, mark or bookmark of theirs; anyone else's is `409 manual_not_kept`), and purged by
  `ManualSessionSweeper` a grace after it ends. Listing or counting `"Session"` splices
  `UNKEPT_MANUAL_SQL` and treats `origin = 'manual'` as no verdict; storing under a session calls
  `beforeStore` after the route's own checks.
- **Session groups** (ADR-0022): `POST /xenon/api/v1/session-groups` asks for several devices,
  all or none. Each member is its own `session_requests` row and session (shared `group_id`); the
  queue moves members together, and `LeaseService.acquireGroup` grants all leases in one
  transaction (shared `device_leases.group_id`: renewed, released and expired together). A
  waiting group holds the free devices it could use (`held_device_id`) against requests behind it.
- **SDK leases and MCP** (ADR-0030, `lease/SdkLeaseService.ts`, `mcp/`): the plugin's
  `/sdk/leases` at `/xenon/api/v1/sdk` and `/xenon/api/sdk`. A lease's 1 to 8 devices are
  RESERVATION rows owned by the lease (`owner_type` `sdk_lease`, `owner_id` = `group_id` = the
  lease id), so no plain reservation owner matches them; `sdk_leases` keeps its token hash,
  heartbeats and end. A waiting lease keeps its place in `session_requests` as a group of kind
  `sdk_lease`, served in one line with sessions; session reads take kind `session` only. A session
  names a lease with `xenon:lease` (pluginCompat translates `xe:options.leaseId`) and runs only
  for the lease's creator, pinned to the member's `Device.id`. `/xenon/mcp` (outside `/xenon/api`)
  takes an API key or an agent's OAuth access token, never the cookie; its
  `xenon_session_capabilities` puts a WebDriver token (`xwd1.`, `/wd/hub` only, re-resolved from
  the minting key or grant) in `remoteServerUrl` (signed with `XENON_STREAM_TOKEN_SECRET`: unset,
  it ends at a restart). appium-mcp sends it with the create only, so that create answers
  `appium:directConnect*` naming `/wd/hub/direct/<xwc1 secret>`, which stands for the token on
  that session alone and is re-resolved per command (`automation/commandAddress.ts`); these two are
  the secrets the Hub writes into a URL. Test agent sessions with no credential after the create.
  Only an MCP call takes a
  heartbeat-free lease; session intake drops `leaseToken`.
- **Agent sign-in (OAuth 2.1)** (ADR-0045, `packages/hub/src/oauth/`,
  `routers/v1-oauth.router.ts`, dashboard `web/src/screens/OAuthConsent.tsx`): MCP clients find
  `/.well-known/oauth-protected-resource/xenon/mcp` from `/xenon/mcp`'s 401, register themselves
  (RFC 7591; `oauth_clients` is global, https or loopback redirects only) and get consent on the
  dashboard (`#/oauth/consent/:id`, the cookie only; the request binds to its first viewer and
  their session's organisation). PKCE S256, single-use 60 s codes (a replay revokes the grant).
  `xoa_` access tokens (an hour, hashed, checked every request) are a credential only as Bearer on
  `/xenon/mcp` (`credentials.ts`: anywhere else an invalid credential, never open dev mode);
  `xor_` refresh tokens rotate, and reuse revokes the grant. A grant is the person's membership:
  role read every use ∩ scopes (`devices:read`, `reservations:own`, `sessions:create`, `artifacts:read`), no team,
  never platform admin. Revoking it ends its WebDriver tokens (`g:<id>`) and agent leases
  (`sdk_leases.grant_id`, `grant_revoked`); a person who leaves an organisation or is disabled
  loses their grants and agent leases there (`OAuthService.reconcileUser`). Public routes
  (register, authorize, token, revoke) sit before the guard like `/login`.
  `xenon_execute_script` runs only the scripts the Hub answers itself (`XENON_SCRIPT_KINDS` in
  `pluginCompat.ts`, one list with `/wd/hub`) through `AutomationService.command`, never one that
  would reach Appium; the two recording tools record the caller's own session on each phone
  named, mid-session, never another person's (ADR-0048: `groupId` is those session ids).
  `xenon_build_report` and `xenon_session_report` (both `artifacts:read`,
  `mcp/runReports.ts`) tell an agent how a suite run went, read as the caller, bounded, no URLs.
  `xenon_list_apps` (`artifacts:read`, only where the app library is) lists the library as the
  caller with each build's `xenon://<id>`, so an agent tests its own app (ADR-0060); no checksum,
  artifact id or URL, and no upload (that stays with `xenon apps upload`).
- **Self-healing and Selector Health** (ADR-0031, ADR-0047, `packages/hub/src/healing/`): the
  Hub, not the Node, heals a root `find element` that answers `no such element` on `/wd/hub`,
  tier by tier, fetching the page source and screenshot once: Fuzzy XML from a fingerprint the
  same locator learnt earlier (per organisation and app), then OCR, Visual AI and LLM
  (`healingTiers.ts`). OCR and Visual AI look for the fingerprint's words or the text a locator
  names outright, and answer the real element under what they found or else a virtual
  `omni_heal_*` element (the vision commands' store); the LLM gets a page source rebuilt from an
  attribute allow-list (`redactedSource`) and its XPath must select exactly one element. The
  plugin's `healingTiers` is `xenon:healingTiers` (unreadable: local tiers only; none: 1 to 4,
  tier 5 only when named). `X-Xenon-Healed` names the tier. Its own tunnel requests carry
  `evidence: false`, so the Node takes no failure screenshot for them. Fingerprints never hold
  `value` or an editable field's text. A heal is bounded (`HEAL_BUDGET_MS`). Heals, selector
  states (`active`, `pending`, `resolved`, `muted`) and clean finds per build are in Postgres;
  routes at `/xenon/api/v1/healing` and the plugin's `/xenon/api/healing`, plus two MCP tools. Hotspots and the CI gate are one SQL query that
  leaves out heals on hidden devices inside it; the digest is the `selector_health_digest`
  webhook, queued only through `xenon_webhook_enqueue`.
  Whether a session that does not say heals: `xenon:selfHealing`, else the organisation's
  `healing_settings` (`/xenon/api/v1/healing/settings`, v1 only, `healing:manage` to change,
  `HealingSettings.ts`, cached 30 s per organisation), else `XENON_SELF_HEALING`.
- **AI provider** (ADR-0043, `packages/hub/src/ai/`): each organisation chooses Anthropic, OpenAI or
  compatible, Gemini or Ollama on the dashboard's AI settings (`/xenon/api/v1/ai`, `ai:manage`),
  else the Hub's `XENON_AI_PROVIDER` environment applies. Its key is stored encrypted
  (`XENON_SECRETS_KEY`, bound to the organisation), never returned or audited, and dropped when the
  provider or address changes. Calls go through `ai/providers.ts`; address checks are the webhook
  guard's, and private addresses need `XENON_AI_ALLOW_PRIVATE=1`. Diagnosis, vision and healing
  ask `AiSettingsService.resolve(orgId)` per call. Three switches decide what may be sent:
  diagnosis, "send screenshots" (vision commands, Visual AI healing) and "send page source" (off
  by default; LLM healing only, ADR-0047).
- **OCR and AI vision** (ADR-0041, `packages/hub/src/vision/`): the Hub answers the plugin's
  `xe:smartTap`, `omniClick`, `visualTap`, `uiInventory`, `analyzeScreen`, `assertVisualState`,
  the `-custom:ai-text` / `-custom:ai-icon` locators (virtual `omni_*` elements kept with the
  session) and `verify-locator` itself, through the session's tunnel (`evidence: false`). OCR is
  tesseract.js in the Hub with the vendored data in `packages/hub/vendor/` (SHA-256 checked,
  never downloaded). Anything that sends a screenshot to a model needs a provider (ADR-0043) and
  the organisation's "send screenshots" (or `XENON_AI_SCREENSHOTS=send`); `xenon:aiVision: false` withholds a session. Each AI call is
  audited (`session.ai_vision`). The dashboard's live inspector (ADR-0042, Remote control,
  `web/src/screens/Inspector.tsx`) starts its own Appium session through `/wd/hub` with the
  viewer's sign-in, checks locators with `verify-locator`, finds by text or description with
  `test-locator`, and installs library apps under that session's Xenon id. Attached to a running test instead
  (ADR-0042 amended, `automation/SessionInspector.ts`) it only reads, through
  `/xenon/api/v1/sessions/:id/inspect/source|window|find` on the test's own tunnel
  (`evidence: false`, never on its timeline, no lease renewal, find never acts): the creator or an
  admin with `devices:control`, audited `session.inspector_attach`, one read per session at a
  time and rate-limited per viewer. Every inspector call that would act refuses an attached
  session in `web/src/inspector/client.ts`.
- **Network profiles** (ADR-0032, `automation/networkProfiles.ts`,
  `crates/xenon-node/src/network_profile.rs`): `xenon:networkProfile` (the plugin's
  `xe:networkProfile`) delays every forwarded `/wd/hub` command by the profile's latency;
  `device.network` takes an Android device over USB offline with `svc` (capability
  `network.offline`) or throttles an emulator through its console (`network.shaping`).
  `xenon:airplaneMode` and `xenon: setAirplaneMode {enabled}` switch airplane mode
  (`device.network {airplane}`, `cmd connectivity airplane-mode`, Android 11+ over USB, capability
  `network.airplane`; refused on iOS, wireless adb, with a tunnel or capture). Radio and airplane
  state is recorded at the grant with the other settings and put back by cleanup, airplane mode
  first; nothing is switched off that was not recorded, and while airplane mode the session
  turned on is on, profiles leave the radios alone (`Offline` is refused). A real phone's app traffic is never routed through the lab: on an
  Android 10+ phone over USB, `4G`/`3G`/`Edge` shape the session's `app_package` through the
  Android agent's VPN (ADR-0049, `crates/xenon-node/src/vpn_shaping.rs`, engine
  `crates/xenon-shaper`), answered `via: vpn`; the Node drives the agent only through its guarded
  control service and status provider, never prepares a VPN while another is up, holds VPN
  consent only while shaping, stops it before airplane mode goes on, and cleanup stops it and
  checks. A lease-only session (the dashboard's take control) changes its held device's network
  with `POST /xenon/api/v1/sessions/:id/network` (`session/NetworkControlService.ts`); an Appium
  session there is refused. `xenon:packetLoss` (percent, at most 50, only with `4G`/`3G`/`Edge`; `packetLoss` in
  `xenon: setNetworkProfile`) drops UDP only, never TCP, on that VPN (Node capability
  `network.loss`); the answer's `packetLoss` is what the agent reports running, never the request.
- **Session CPU and memory** (ADR-0035, `crates/xenon-node/src/metrics.rs`,
  `session/SessionMetricsService.ts`): `automation.start` carries `metrics {app_package?}` only to
  a Node listing `session.metrics`, unless `xenon:metrics: false`. The Node samples every 2 s
  (Android `/proc`; iOS `sysmontap`: device CPU, and the app's CPU and footprint when the
  session names `appium:bundleId`, its pid from process control) and sends `session.metrics` batches; the Hub
  believes one only from the device's Node for a session holding (or just ended) its lease, shifts
  it by `sent_at`, and serves `GET /xenon/api/v1/sessions/:id/metrics` in the plugin's shape.
  Package names pass a strict check on both sides before any shell. Thresholds and trends
  (`session/SessionPerformance.ts`): a session's batches are rolled up into one
  `session_performance` row when its last batch arrives (or a sweep once they go quiet), with its
  verdict against `xenon:performanceThresholds` (Xenon's own; the plugin has none). A verdict
  flags a session, never rewrites its result; `xenon: assertPerformance` fails a test while it
  runs. Trends (`GET /xenon/api/v1/sessions/performance-trends`) read those rows, never the raw
  batches.
- **Failures and bug reports** (ADR-0036, `packages/hub/src/failures/`): a failed v1 session is
  filed under the plugin's categories (ported unchanged; the Hub's own end reasons matched whole
  first) after its end commits (`SessionHistory.onFailed`), into `Session.failure_category`.
  A provider (ADR-0043) adds a likely cause (`ai_analysis`, plain text) from
  redacted reasons and command names only; a key alone turns nothing on. `GET .../failure` and
  `POST .../bug-report?mode=full|slice` (a ZIP, `artifacts:read`; the HAR needs
  `devices:control`, via `hiddenKindsFor`; never capabilities). Full carries every recording part
  in clock order; a slice cuts each part the window touches in the Hub (`recordings/mp4Cut.ts`:
  an index rewrite over the Node's `mp4.rs` layout from the keyframe at or before the window, read
  by ranges, no ffmpeg); a part it cannot parse is named with a warning, never fails the report.
  Its tests read `packages/hub/test/fixtures/recording/xenon-gops.mp4`, which `mp4.rs`'s own test
  checks byte for byte (`XENON_REGEN_FIXTURES=1 cargo test -p xenon-node mp4` regenerates it).
- **Recording marks and proof bundles** (ADR-0037, `packages/hub/src/recordings/`): everything
  on the Hub's clock. A recording part starts at its first frame (`artifact.upload_request`
  `media_started_at` + `sent_at`, stored as `artifacts.media_started_at`; an older Node's part is
  `approximate`). Marks (0..1 shapes, `recording_marks`) and bookmarks (`recording_bookmarks`,
  also `xenon: bookmark` from tests) per session; `GET .../recording`, a session group's
  recordings side by side, and proof-bundle ZIPs through `artifacts/zipStream.ts` (shared with
  bug reports). Recording can also start and stop mid-session (ADR-0048,
  `recordings/RecordingControl.ts`: `POST .../recording/start|stop`, `xenon: startRecording` /
  `stopRecording`, the MCP tools; Node `recording.start`/`recording.stop`, each take its own
  upload ids), always as the real caller (scripts too): `devices:control`, and the session's
  creator or a role acting on others', while it holds its device. The recording limits hold per
  session (seconds of takes kept in the Hub process, bytes from stored videos), with at most 20
  takes and one start every 5 s. Burn-in (`recordings/BurnIn.ts`, the `recording/burned` route)
  draws marks on a copy: the Hub renders PNG overlays itself (sharp) and runs ffmpeg from an argument array in a private temp dir, reading the part only as MP4 from
  the local file (`-f mov`, `-protocol_whitelist file`: never let ffmpeg pick a demuxer from
  stored bytes); no ffmpeg, 501.
- **Tracing and live events** (ADR-0040, `packages/hub/src/telemetry/tracing.ts`,
  `events/LiveEvents.ts`): `/wd/hub` session creates, sessions and every command are spans, joined
  to the request's W3C `traceparent` (read by OpenTelemetry's propagator; nothing unreadable refuses
  a request); the session's trace id goes to `Session.trace_id`. Lease-only sessions (`POST /v1/sessions`, `/session-groups`) hold no span in memory: the request stores its normalised `traceparent` (`session_requests.traced`, `trace_parent`), `xenon.session.create` is written when it settles and `xenon.session` when its end commits (`SessionHistory`, from `Session.trace_parent`; never for a manual session, which has no result and no end count), by whichever Hub does it; `/wd/hub` passes no `trace` and traces its own. Session metrics carry `path` (`lease`, `webdriver`). Span and metric names are in
  `ATTR`/`METRIC` only; metrics never carry an id. Heals the tiers ran (`xenon.healing.attempts`, `.duration_ms`, by outcome and tier) and recording parts a Node completed (`xenon.recordings.parts`, `xenon.recordings.bytes`, by outcome and exact or approximate timing) are OTLP metrics only, not on Prometheus. The Hub hands the Node its create and command spans' context (`trace` on `automation.start` and tunnel requests, Nodes only); the Node (`crates/xenon-node/src/telemetry.rs`) exports its own spans under them over OTLP HTTP only when its `OTEL_EXPORTER_OTLP_ENDPOINT` is set, only spans of target `xenon_node::otel`, with attributes set one by one, never params, URLs or messages. `GET /xenon/api/v1/events` streams NDJSON
  device-state, session, Node (`node.online`/`node.offline`, by `nodeIsUp` against each poll's
  remembered state) and heal (`healing.healed`, from `healing_events`, read 5 s behind the newest
  heal, never later than now, so a commit up to 5 s late is not lost) events per organisation from
  Postgres (one 1 s poll per organisation with viewers), re-checking the credential every 10 s (not
  as use, and ending the stream when what it grants changed); `auth/Revocation.ts` ends a stream at
  once for every revocation made through this Hub (in-process only: the CLI and other Hubs wait for
  the re-check). The dashboard's live activity reads it.
- **Lab operations** (ADR-0033, `packages/hub/src/lab/`): `/xenon/api/v1/lab/health`,
  `/utilisation`, `/alerts`, `/alert-settings` and Prometheus text at `/xenon/api/v1/metrics`,
  per organisation, from what Postgres already holds (`device_events`, `nodes`,
  `session_requests`, `Session`). A Node is offline by one rule (`nodeIsUp`: row `ONLINE` and a
  heartbeat within 2 minutes) everywhere. `AlertService` sweeps every 30 s after a 3-minute grace
  from start, opening and resolving `lab_alerts` rows in place and queuing the `lab_alert`
  webhook in the same transaction. Metrics never label by udid or name. Stream health (STR-012,
  `stream/StreamHealth.ts`) is the exception to "from Postgres": the relay's own memory, per Hub
  and reset at restart, in `lab/health` `streams` and the `xenon_stream*` gauges.
- **Pools** (ADR-0020): a device in a pool is granted, by session or reservation, only to a user or
  service account listed on it; the rule is a condition in `LeaseService.acquire` and `reserve`, so
  every caller must pass the request's creator (`creator`, `reservedByType`), or no pooled device is
  ever granted. Pool and group membership is keyed by `(organization_id, udid)`, not `Device.id`.
  Selectors (`xenon:model`, `xenon:manufacturer`, `xenon:group`, `xenon:pool`,
  `xenon:capabilities`, `xenon:tags`, `xenon:udids`, `xenon:minVersion`, `xenon:maxVersion`,
  `xenon:node`, `xenon:nodeHost`, `xenon:deviceClass`, `xenon:team`) are read once by
  `device/selection.ts`.
- **Teams** (ADR-0038, `packages/hub/src/teams/`): sets of users and service accounts at
  `/xenon/api/v1/teams`. A pool member may be a team (`{ type: 'team' }`); the one pool rule is
  `poolAllows` (`teams/access.ts`), used by leases, reservations, `xenon:pool` and visibility. A
  pool that lists a team hides its devices, and what ran on them (sessions, artifacts, heals,
  leases, lab items), from everyone it does not let in below org admin, as 404: `TeamVisibility`,
  read per request, checked once per route family (`router.param` on `sessionId` and `groupId`).
  A session's creator always sees their own. `xenon:team` (the plugin's `xe:options.team`) and a
  key limited to a team (`api_keys.team_id`, `Principal.teamId`) make only that team count; the
  request is stored with the team's id. Library apps may belong to a team. A new surface that
  names a device must ask `TeamVisibility` too. A team's `max_devices` (ADR-0046) caps the devices
  charged to it (`device_leases.team_id`, rule `chargedTeam` beside `poolAllows`), checked inside
  `LeaseService`'s grant under a per-team advisory lock, never by a count beforehand.
- **Maintenance**: `POST /xenon/api/v1/devices/:id/block` (by `Device.id`; also `unblock`, `quarantine`,
  `unquarantine`, `GET|PUT .../tags`; `devices:maintain`) → `MAINTENANCE` (`DeviceAdminService`), 409
  while leased or reserved. Three failed grants in a row → `QUARANTINED`; Node failures don't count
  against the device.
- **Cleanup** (ADR-0013): every ended ownership lease leaves the device in `CLEANUP` with
  `cleanup_id` set; `DeviceCleanupService` sends `device.cleanup` to the Node and moves it to
  `AVAILABLE` on success, `QUARANTINED` on failure or timeout. `cleanup_id` stays set until a cleanup
  succeeds, so an unplugged or unquarantined device comes back through `CLEANUP`. A Node answering
  `device_unreachable` (gone mid-cleanup) is retried under a new `cleanup_id`, quarantined at the third. A device whose Node
  does not list `device.cleanup` (or has no Node) is quarantined, never returned unwiped
  (ADR-0013, amended 2026-12-18); one whose Node is revoked, has no row or is unset is quarantined
  whatever its connection, while an offline Node's devices wait for it. During a
  round a Node may ask for an app-library build to reinstall an iPhone app whose data it cannot
  clear in place (`app.reinstall_request`, `apps/CleanupReinstall.ts`); the Hub answers only for the
  cleaning device's organisation and exact version.
- **Remote control**: the Node streams H.264 over the media channel; `StreamRelay`
  (`packages/hub/src/stream/`) fans it out at `/xenon/api/v1/devices/:udid/screen`. Input is forwarded
  only for the session holding the lease. The relay ends a Node's streams when the Node's control
  connection goes or is replaced (the Node has closed them itself, and a cut network may never say
  so on the media channel). Browser elements that cannot send headers use signed,
  view-only stream tokens (`POST /xenon/api/v1/stream-tokens`, ADR-0015), also behind share links
  (`/xenon/#/watch/<token>`). Live screens need a secure page (HTTPS or `localhost`), since only
  those get WebCodecs; a plain-HTTP page says so (`web/src/liveVideo.ts`). A decoder that fails is
  not rebuilt in place: `decodeScreen` says so and closes the viewer socket, and the screen's own
  back-off reopens it (reset only once a stream stayed up `STREAM_STABLE_MS`); a `NotSupportedError`
  is not reopened by itself. Live devices (`web/src/screens/LiveGrid.tsx`) shows chosen devices'
  streams in a grid, view only; its Record composes the tiles, drawings (Annotate: draw, rectangle, circle,
  arrow) and marks (Mark
  error, M) into a video in the browser and never uploads it. Device list: `GET /xenon/api/v1/devices`, one device's state history
  `GET /xenon/api/v1/devices/:id/history`; Node list:
  `GET /xenon/api/v1/nodes` (the dashboard's Devices, Nodes and Overview read both).
- **iOS on the Node** (macOS only): discovery polls `idevice_id`, never `xcrun devicectl` (it makes
  macOS drop the capture device, ADR-0006); video from `native/ios-capture`; input from the input
  runner (ADR-0007). The first capture of a real iPhone to open and the last to close re-enumerate
  it on usbmuxd (new device id, open connections cut): whoever opens the first or closes the last
  (a recording, a viewer stream, the held capture) holds `ios_usb::GATE` across it, and anything
  new that talks to the phone waits on `ios_usb::wait_settled` first. So that nothing during a
  lease is first or last, the Node holds a small capture for every real-iPhone lease, from the
  grant (before the session's WebDriverAgent) until the end of cleanup's work (`ios_hold.rs`,
  `XENON_IOS_HOLD_CAPTURE=0` off); viewers and recordings wait for it to be up, then join it. A phone whose screen is off sends
  no frames, so before the lease's held capture opens (and only then: a viewer's stream is shared
  with view-only ones, ADR-0015) the Node reads its display state over CoreDevice and presses Home
  twice only when it is off or inactive (`ios_wake.rs`). Simulators (ADR-0039) only when `XENON_IOS_SIMULATORS` names them: every
  simulator path asks `simulator::is_simulator(udid)` and goes through `xcrun simctl`; sessions
  let XCUITest build WebDriverAgent on Node-chosen ports; the live picture is the session's
  WebDriverAgent MJPEG sent as `codec: jpeg` frames, so there is none without a session. A
  simulator's locale is its global `defaults` plus a home-screen restart that kills every app,
  so it is refused (`device_busy`) under a session. Its appearance and locale are recorded at the
  grant in the Cleaner's settings file and put back by cleanup.
  `xenon:deviceType` selects real, emulator or simulator. Cloud-provider devices are never built.
- **WebDriver**: `/wd/hub` (`AutomationService`, `routers/webdriver.router.ts`) leases a device, the
  Node starts Appium and tunnels traffic (ADR-0008). For iOS the Node also starts WebDriverAgent
  itself and the Hub drops a client's `webDriverAgentUrl` (XEN-051). `/wd/hub` parses its own
  bodies (64 MB); the global JSON parser skips it. The Xenon plugin's `xe:` capabilities and
  `xenon: setSessionStatus`-style commands are translated in `automation/pluginCompat.ts` only
  (ADR-0027): translate, ignore or refuse, never fake; autowait (`xenon:autowait`) polls with
  the Hub's own requests (`evidence: false`). Evidence (ADR-0026): every command is a
  `session_commands` row (`automation/CommandTimeline.ts`, never a body), read at
  `GET /xenon/api/v1/sessions/:id/commands`; `xenon: step` / `xenon: status` scripts are answered by
  the Hub. The Node (`crates/xenon-node/src/evidence.rs`) screenshots a failed command before it
  replies and uploads the session's logcat or iOS syslog as a `device_log` artifact at its end, and on a real iPhone the crash reports written during the session (`crash_reports.rs`).
  The Node also scans that logcat live for app crashes and ANRs (`crash_watch.rs`) and, for an
  iPhone, reads the new crash reports (`bug_type` 309/109), reporting each as `session.crash` (ADR-0058, only when
  `automation.start` carries `evidence.crashes`); the Hub keeps them in `session_crashes`
  (`session/SessionCrashService.ts`, accepted until 15 minutes after the lease ends), files a failed
  session under `APP_CRASH` or `APP_NOT_RESPONDING` (the Hub's own end reasons win), and serves
  `GET /xenon/api/v1/sessions/:id/crashes` and `crashes.json` in the bug report.
  `xenon:screenshotOnEveryCommand` makes the Hub ask for a screenshot after each command that
  changes the screen, filed on its timeline entry (`StepShots`); `xenon:debugLog` makes the Node
  upload Appium's own log, masked, as a second `device_log` named `appium-server.log`.
  `xenon:actionEffect` (ADR-0062, `automation/actionEffect.ts` pure,
  `automation/ActionEffectChecker.ts` per session) reads the page source through the tunnel
  (`evidence: false`) before and after a click, value, clear, actions or back and records
  `changed`, `no_effect` or `unknown` (with a reason) on the timeline entry and in
  `X-Xenon-Effect`; the reply is always Appium's, and typed text and source are never kept. A
  diagnostic mode: slower, native context on UiAutomator2 and XCUITest only; it is removed before
  the capabilities go to Appium, other `xenon:` keys (such as `xenon:build`) still reach it.
- **Private-network tunnels** (ADR-0025, `packages/hub/src/network/`,
  `crates/xenon-node/src/net_tunnel.rs`, client `packages/tunnel`): a tester's `xenon-tunnel`
  attaches to `/xenon/api/v1/network-tunnels/:id/connect` with its key and dials only its own
  `--allow` list; an Appium session of the tunnel's creator (no admin exception) passes
  `xenon:networkTunnel` (and `xenon:networkPorts`), and the Android phone's `http_proxy` and
  `adb reverse` point at per-session Node listeners relayed over `/ws/nodes/net/:id`. The Hub
  never dials a target; the Node does only for a capturing session (below). An iPhone set up for
  capture gets the proxy (ADR-0025, amended), never ports.
- **Network capture** (ADR-0034, `crates/xenon-node/src/capture.rs`,
  `automation/networkCapture.ts`): `xenon:networkCapture` (the plugin's `xe:interceptor`) puts a
  hyper-based proxy behind the phone's proxy port, the tunnel's records restoring it. HTTPS is
  decrypted with the Node's own CA (`<state>.capture-ca.key`, 0600; the certificate is in
  `node.hello`), upstream TLS is always verified, and a host whose client refuses our certificate
  is passed through untouched from then on. Upstreams go through the session's tunnel, or from
  the Node to public addresses only (the webhook guard, ported). Credential headers are redacted
  at capture. The HAR is a `network_capture` artifact readable with `devices:control` only; the
  dashboard reads it through `/xenon/api/v1/artifacts/:id/har` (50 MiB at most), and while the
  session runs polls `/xenon/api/v1/sessions/:id/network/requests` (`NetworkLiveService`, the
  clipboard's rule; a cursor of the Node's change sequence; never stored). On an Android
  emulator below API 34 with root that costs nothing (adbd already root, or `su`; never
  `adb root`), the Node mounts a tmpfs copy of the system trust store with its CA added before
  Appium starts (`crates/xenon-node/src/emulator_ca.rs`), recorded as `ca_mount` in the tunnel's
  records and taken down with the proxy; never on a real phone (on a real Android phone set up
  with `xenon-node android-capture-setup`, Chrome and apps that trust user CAs are read:
  `reason: user_ca`). The start answers `capture {ca, reason?}` and the audit says
  `caInstalled`. A real iPhone is captured through a
  per-phone proxy set once on the phone (ADR-0034, amendment 2026-12-13;
  `crates/xenon-node/src/ios_proxy.rs`, `ios_listener.rs`): `XENON_IOS_CAPTURE_BIND` turns it on,
  one port per phone, a PAC at `/ios/<udid>/<token>.pac` (the token, made by each setup, is a
  secret in a URL like ADR-0030's two: never logged; a wrong one is 404; Apple's services, the
  Mac mini's names and addresses, loopback and link-local `DIRECT`; private hosts proxied, and
  with `_PRIVATE` off only private literals, plain names and `*.local` go `DIRECT`; ends
  `; DIRECT`, fallback not yet measured on a phone), `xenon-node ios-capture-setup --udid <udid>` (run as the Node's user with its
  environment, after the Node has started once; works while it runs) writes the CA profile and
  the record. `network.capture` is listed only while the PAC server and the phone's port are up
  and the phone fetched its PAC under the current CA (key hash; the certificate is kept in
  `<state>.capture-ca.pem`; records neither fetched nor used 30 days are pruned, use stamped at
  most hourly). Idle traffic is passed through untouched, never decrypted, recorded or logged,
  closed after 10 quiet minutes and capped at 256 connections per phone; the Node's own addresses and loopback are
  always refused, private ones dialled unless `_PRIVATE=0`. Attaching ends the phone's idle
  connections; the HAR says connections opened before are missing, or that nothing reached the
  proxy. The Hub matches on `network.capture`; a simulator never lists it; with no iPhone of the
  organisation listing it an iOS capture is refused 400 at once. Not built: HTTP/2 to the
  phone, QUIC, cellular. The only
  other artifact route that serves bytes is `/log`: a `device_log`'s last 2 MiB as text, cut at a
  line, for the session page's log viewer (`web/src/screens/DeviceLogViewer.tsx`).
- **Native automation** (ADR-0009, ADR-0010): on-device agents answer JSON-line commands;
  `xenon-node run-test` runs YAML tests against them (`crates/xenon-node/src/native`). Agents never
  wait; waits, retries and assertions live in the runtime. Not yet driven by the Hub. Tests may
  have several roles (one lane each, `--device role=udid`, `barrier`, `teardown` after all lanes),
  share values (`data`, `set`, `storeText`, `${vars.name}` resolved when a step runs; never
  written to the timeline) and signals (`signal` / `awaitSignal`); `timeline.json` has a `group`
  report naming the step that stopped the run.
- **Call audio** (ADR-0017, Android 11+): the Node probes capture sources on attach
  (`ReportedDevice.audio`); the runtime's `listen` / `expectHeard` / `play` record a role through an
  audio-only scrcpy-server 5.0.1 session (`voice-call-downlink` in a call, `playback` otherwise),
  match marker, DTMF and whisper.cpp words (`crates/xenon-node/src/audio`), and inject only through
  a test-declared app-side `audioHook`. Example: `examples/xenon-tests/call-audio/run.sh`.
- **Auth and tenancy** (ADR-0011, `packages/hub/src/auth/`): every surface resolves a `Principal`
  (organisation, actor, role, scopes) through one `PrincipalResolver`; no principal → 401. People
  sign in at `POST /xenon/api/v1/auth/login` and get the `xenon_session` cookie (`Path=/`, `Secure`
  over HTTPS or when `XENON_PUBLIC_URL` is `https://`); machines use `xk_…` API keys owned by a user or service account of one
  organisation. Cookie `POST/PUT/PATCH/DELETE` need `X-Xenon-CSRF`, cookie upgrades an allowed
  `Origin`; keys are exempt. Roles `viewer` < `engineer` < `org_admin` per membership, plus a
  `platform_admin` user flag; the permission table is `auth/principal.ts`, checked by
  `requirePermission` and again in services. Every v1 service takes the organisation as a required
  argument; another organisation's resource is **404**, a missing permission 403. The legacy routes are gone
  (XEN-070); any `/xenon/api` path outside `/v1` and the plugin-compatible prefixes needs
  `legacy:access` (platform admins and the bootstrap key) via `auth/legacyGuard.ts`, so a router
  added there later is restricted by default. `XENON_API_KEY` is the bootstrap principal (platform admin of
  `org_default`), so old installs keep working. A new `/xenon/api/v1` route must get a row in
  `test/integration/isolation-matrix.pg.spec.ts` (its guard fails otherwise) and stay covered by
  `test/auth/route-inventory.spec.ts`.
- **Entra sign-in and HTTPS** (ADR-0044, `packages/hub/src/sso/`, `http/enforceHttps.ts`,
  `routers/v1-sso.router.ts`, dashboard `web/src/screens/SsoSettings.tsx`): per organisation
  (`sso_configs`, `sso:manage`, org admins), OIDC code + PKCE with `jose`, one Entra tenant (a GUID,
  unique) per organisation, secret sealed like the AI key. `GET /xenon/api/v1/auth/sso/options|start|callback`
  are public (like `POST /login`; a binding cookie ties a `sso_login_states` row to the starting
  browser); `GET|PUT /sso/config`, `POST /sso/config/enable|disable|test` need the permission. The
  `roles` claim of the ID token is the only source of access (App Roles through the stored map, the
  highest wins, never `platform_admin`); no role is a denial, never a default. People are keyed on
  `(tenant, oid)` (`user_identities`), never on email (unverified claims; an existing account with the
  address is `email_taken`); an `sso` membership follows the claim at every sign-in, and a role
  removed in Entra is felt at that user's next sign-in only. A session is an ordinary one capped at
  the organisation's `sessionMaxMinutes` (8 h); a user-owned key of an SSO member expires within
  `apiKeyMaxDays`. With SSO enabled and local passwords off (`sso/localPasswords.ts`, the one
  rule), only a `break_glass` member (`PUT /users/:userId/break-glass`) can use a password; at
  least one usable one must always exist (checked under the organisation's lock); invitations are
  refused 409 `sso_only`. SSO has its own `LoginRateLimiter` (20 probes per address, not
  `/login`'s; people signing in are never counted) and a bound of 60 starts a minute per address;
  a limited navigation goes to `#/sso-denied`. SSO's membership changes clean pools and teams and
  are audited as `member.*`; `email_taken` is cleared with `admin set-email`.
  `XENON_PUBLIC_URL` must be `https://` (or a local host) to save, enable or start SSO and is where
  the redirect URI comes from; with it https and `XENON_TRUST_PROXY` on, and once a request has
  carried `X-Forwarded-Proto` (`ProxyWatch`, else it would loop), `enforceHttps` redirects plain
  `GET`/`HEAD` (308) and refuses other methods (403), health, `/wd/hub`, `/xenon/mcp` and
  `/ws/nodes*` excepted; cookies are `Secure` and HSTS is sent. Plain-HTTP WebSocket upgrades bypass
  it. Only Entra, and only against a fake in tests (`test/support/FakeEntra.ts`); a real tenant is
  `docs/sso-manual-acceptance.md`. Any other OpenID Connect provider by its issuer (ADR-0054,
  `sso/genericOidc.ts`, `sso/guardedHttp.ts`): `sso_configs.provider` `oidc`, the issuer kept
  exactly in `tenant_id` (identities are `(issuer, sub)`), endpoints from discovery at save, every
  fetch through the webhook guard with no redirects (`XENON_SSO_ALLOW_PRIVATE` for a LAN
  provider), asymmetric algorithms only, roles from `roles_claim`. SAML is deferred (IAM-007).
- **Two-step sign-in** (ADR-0052, `auth/MfaService.ts`, `auth/totp.ts`, `routers/v1-mfa.router.ts`,
  dashboard `web/src/MfaStep.tsx`): TOTP (RFC 6238 over `crypto`) and ten SHA-256-stored recovery
  codes per person (users are global, so the factor is too), the secret sealed with
  `XENON_SECRETS_KEY` bound to `user:<id>`. A right password (or accepted invitation) that needs a
  second factor answers `{ mfa: { challenge, kind } }`, never a cookie or a `user_sessions` row:
  `mfa_challenges` (hashed, single use, 5 minutes, 5 codes), finished at the public
  `POST /auth/login/mfa`, which checks the account again before `signIn`. `kind: enroll` when an
  organisation the sign-in may land in requires one (`org_security_settings.mfa_required`,
  `/xenon/api/v1/security/settings`, `security:manage`) and the person has none. Sessions record
  `method` and `mfa_verified_at`; `selectOrganization` refuses an unverified password session
  into a requiring organisation, and turning the rule on ends those sessions. Each TOTP step is
  accepted once (`last_used_step`). Only the person's own browser session manages a factor;
  `DELETE /members/:userId/mfa` follows the reset link's rule; `admin reset-mfa` is the CLI. SSO,
  keys, agents and tokens never pass a second factor.
- **IP allowlists** (ADR-0053, `auth/ipAllowlist.ts`): `org_security_settings.ip_allowlist(_enabled)`.
  `extractCredential` stamps the client address on every credential (`req.ip`; for WebSocket
  upgrades the server stamps the same one-hop trust-proxy value before any channel), and
  `PrincipalResolver.resolveOutcome` refuses a principal whose organisation's list does not hold
  it: `{ denied: 'ip_not_allowed' }`, answered 403 (never 401) and audited `auth.ip_denied`. A
  credential built by hand must carry `address` or it is refused there. Only the bootstrap key is
  exempt. Sign-in, the MFA step, accept-invite and the SSO callback land only in organisations
  that allow the address; `POST /session/organization` refuses one that does not. Saving a list
  without the caller's address is 409 `would_lock_out`; `admin ip-allowlist-off` recovers.
- **OpenAPI and the `xenon` CLI** (XEN-139, `packages/cli`, `docs/cli.md`):
  `packages/cli/openapi/xenon-v1.yaml` describes every `/xenon/api/v1` route and the reservation
  routes, with each operation's permissions in `x-xenon-permissions`; it is a file, not served by
  the Hub. `packages/hub/test/openapi/openapi-routes.spec.ts` walks a real Hub's routes (no
  database) and fails on a route without an operation or the reverse. The CLI calls only
  operations listed in `OPERATIONS` (`src/client.ts`), each checked against the document
  (`xenon builds info|report|tests` send build information and reports, ADR-0061). CI runs it
  through `ci/xenon-run.sh`, wrapped by `.github/actions/xenon-test` (`docs/ci.md`; inputs reach
  the shell only through the environment; `ci-step.yml` runs the action against a Hub). Its key
  comes from `XENON_API_KEY` or a 0600 key file, never the command line or the Hub address, goes
  only to the Hub's origin (no redirects, never to object storage), and neither it nor a signed
  URL is printed. The Hub's `admin` command stays separate: it works on the database, before any
  key exists.
- **Artifacts** (ADR-0012, `packages/hub/src/artifacts/`): rows in `artifacts`, bytes in one
  S3/MinIO bucket under `orgs/<organization_id>/artifacts/<id>`. A Node asks for an upload over
  `/ws/nodes` (`artifact.upload_request`), PUTs to the presigned URL (size, checksum and SSE are
  signed), then sends `artifact.upload_complete`; the Hub verifies the object before it is
  `AVAILABLE`. People read through `/xenon/api/v1/artifacts` (`artifacts:read`); downloads are 60 s
  presigned GETs. Signed URLs are bearer secrets: never log them. Uploads only read leases. The
  Rust Node uploads through `artifacts::Uploads` (`crates/xenon-node/src/artifacts.rs`).
  Retention (ADR-0051, `packages/hub/src/retention/`): `expires_at` is a PENDING upload's
  abandonment (moved on every URL issued), an AVAILABLE artifact's retention (stamped when it is
  stored, restamped when the organisation changes the kind at `/xenon/api/v1/retention`,
  `retention:manage`) or a FAILED row's removal (7 days). `ArtifactRetentionSweeper` (every Hub,
  `FOR UPDATE SKIP LOCKED`) deletes the object before the row, never under a legal hold
  (AVAILABLE only) or an app-library reference; `app` never expires by age.
- **App library** (XEN-111, `packages/hub/src/apps/AppLibraryService.ts`): `/xenon/api/v1/apps`.
  Uploads are `app` artifacts (presigned PUT, then `complete`); the Hub reads package/bundle id and
  version from the stored file with ranged reads (`apps/appIdentity.ts`), never from the name,
  and refuses builds no test device can install (`apps/appSigning.ts`, XEN-112). A zipped
  `X.app/` built for the simulator is a simulator build (`library_apps.build_target`, ADR-0039):
  installed only on iOS simulators, and an IPA only on iPhones (409 `wrong_target`).
  `POST /:appId/install|uninstall|launch|terminate {sessionId}` sends the Node `app.*` commands with
  the session's lease token; the Rust side is `crates/xenon-node/src/apps.rs` (on a simulator
  `sim_install.rs` checks every entry and unpacks it itself, never through `ditto`, then runs `simctl install`; only with `XENON_SIMULATOR_APP_INSTALL=1`). Farm app ids are refused `protected_app` by both. The legacy `App`
  table and `/xenon/api/apps` were removed (XEN-070). A `/wd/hub` session may name a build as
  `appium:app: xenon://<id>` or the bare id (ADR-0060, `automation/libraryAppRef.ts`): checked
  before the lease (`AppLibraryService.resolveForSession`; `artifacts:read`, not
  `devices:control`), stored as the Hub's own `xenon:libraryApp` (a client's is dropped), sent
  with a 600 s URL to a Node listing `automation.app`, which fetches it into `session-apps/`; the
  path it answers goes to Appium and is scrubbed from every reply. `session/sessionApp.ts` is the
  one answer to "this session's app".
- **Device configuration** (ADR-0024): `POST /xenon/api/v1/sessions/:id/device-config`
  (`DeviceConfigService`) sends the Node `device.configure` (`crates/xenon-node/src/device_config.rs`)
  with the lease token. Each setting is a capability of its own (`device.locale`, `device.time_zone`,
  ...); a request with one the device lacks is refused whole. Android locale and mock location go
  through Appium Settings; iOS language and region through lockdown, GPS through the developer
  location service (`ios_location.rs`, a held connection). Cleanup records all of it at the grant
  and puts it back (`cleanup.rs`). `screenLock: { pin }` sets an Android screen-lock PIN
  (ADR-0055, `screen_lock.rs`) only on a device with no lock: the PIN is written to a 0600 file
  before it is set and removed by cleanup's first step, and `cmd lock_settings` output (which
  echoes it) is never read. The Hub refuses emulator-only `mobile:` scripts on a real Android
  phone (`emulatorOnlyScript`); biometrics, camera injection and permissions are Appium's.
  `orientation` (`device.orientation`, CFG-004): on Android adb turns auto-rotate off, sets
  `user_rotation` from the natural display shape and reads the shape back; on a real iPhone it goes
  through the stream's input runner (`no_runner` when none is up; WebDriverAgent's
  `Unable To Rotate Device` is read back, not failed). The answer's `orientation {requested, current}` says
  what the device shows. An Appium session is refused `appium_session`, and every real-iPhone
  cleanup puts the phone back to portrait (ADR-0013).
- **Session history** (XEN-184, `session/RunHistory.ts`): the Sessions and Builds pages read
  `GET /xenon/api/v1/sessions` (filters, `(startTime, id)` cursor), `/sessions/summary`,
  `/sessions/export` and `/xenon/api/v1/builds` (a build by `?name=`, never in the path). Counts
  are SQL over the whole range; statuses go through `STATUS_BUCKETS`, since older rows written by the
  retired legacy path carry other statuses. Exports never carry capabilities; CSV cells are formula-neutralised.
  `origin` (`test` default, `manual`, `all`) brings in kept manual sessions; builds are test runs only.
  A build's page has its own address (`#/builds?name=<name>`, `web/src/routing.ts`; a missing
  build drops the name), shows its source (`info`) and, when `tests` is not null, a Tests tab
  (first, before Sessions) read from
  `GET /xenon/api/v1/builds/test-cases`, each test opening its sessions at its window
  (`SessionEvidence` `at`); its Insights tab (`screens/BuildInsights.tsx`, words and rules in
  `testInsightsModel.ts`) compares it with a chosen baseline (ADR-0064) and is in the address
  (`&tab=insights&baseline=<name>&change=<change>`); `GET /builds` also lists
  builds with only test cases or information.
- **Test cases and build traceability** (ADR-0061, `packages/hub/src/testcases/`,
  `routers/v1-build.router.ts`): a `Build` carries its commit, branch, pull request, repository and
  CI run (`xenon:buildInfo` or `PUT /builds/info`); a test case (`test_cases`) is one attempt of a
  test id and variant (default: the sessions' platform) in a build, linked to the `Session` rows it
  used (`test_case_sessions`, a role, a window), never a copy of them. Three ways in: `xenon:testCase`
  / `xenon:suite` / `xenon:role` / `xenon:testVariant` at a session's start (`SessionHistory`, a bad
  value dropped and noted, never a failed start); `xenon: startTest` / `endTest` scripts
  (`XENON_SCRIPT_KINDS`, timeline kind `test`) or `POST /sessions/:id/test-cases/start|end`; and a
  JUnit XML or JSON report at `POST /builds/test-results` (`junit.ts`, deduped by SHA-256 of the
  variant and bytes, limits in the ADR; a test with several variants and none named is left out
  and answered in `ambiguous`, the rest stored; only a testcase's own timestamp is matched). A new
  link joins the key's newest attempt while it runs, else starts the next; one naming no variant
  first joins a running attempt of its test id under another variant (`lockVariant`). A report's
  verdict wins for the attempts it names (`source = 'report'`, never settled again) and never
  changes a `Session`; writing one (or build information) to a build whose sessions the caller
  cannot see is 404. A session in which a test's last `endTest` (per test id and variant) said
  `failed` ends `failed` / `test_failed` unless the test declared its own verdict or the DELETE
  names a `result` (`TestCaseService.failedForEnd`); crashes may still re-file it
  (`keepsHubCategory`). Text from a test goes through `testcases/text.ts` (NUL, surrogates, cuts).
  Whether a caller may see a build is `buildSeen`.
  `GET /builds/comparison` (ADR-0064, `TestInsights.ts`, rules in `comparison.ts`) compares two
  builds' newest visible attempts by exact test id and variant, in one read-only `RepeatableRead`
  transaction: a read added to it takes the transaction's client. Its cursor and `/test-cases`'
  (`listCursor.ts`) carry a fingerprint of the list, and a list that has moved is 409, since the
  order follows live verdicts and a test could otherwise be on no page. Wording: a key with no
  visible attempt is "not observed", never "missing" or "not run".
  Every read of test cases goes through `visibleTestCases` (`RunHistory.ts`): a new surface that
  names a test case's device or session link must ask `TeamVisibility` the same way. Lock order:
  the `Build` row (`FOR NO KEY UPDATE`, since `FOR UPDATE` deadlocks with the foreign key's
  `KEY SHARE`), then `Session` and link rows, then every advisory key sorted in one statement; the
  session paths run inside `SAVEPOINT test_case` with `lock_timeout` 2 s, so a held key never
  holds up a session's start or end. A session's start links first and merges `xenon:buildInfo`
  last, taking the `Build` row `NOWAIT` (a wait there, holding a key, deadlocks with a report), so
  that information is skipped while the row is held. `notRun` sets the same timeout and writes
  nothing without a build. A new route family here still needs its OpenAPI
  operations and isolation-matrix rows.
- **Live device logs and clipboard** (ADR-0029): `GET /xenon/api/v1/sessions/:id/device-log/live`
  (`DeviceLogService`) is a streamed NDJSON response, not a WebSocket, so it goes through the normal
  auth; `GET .../clipboard` (`ClipboardService`). Both need `devices:control`, the session's creator
  and its lease token (`device.logs.open`, `device.clipboard`); the Hub re-checks a live view every
  2 s and the Node ends a lease's views at the next grant, the lease's end or cleanup
  (`crates/xenon-node/src/live_logs.rs`, `clipboard.rs`). Filters run on the Node. Lines and
  clipboard text are never stored, logged or audited. An iPhone's (iOS 17.4+, a Node with a
  runner configured) is read through CoreDevice (`ios_pasteboard.rs`), only under a lease the Node
  emptied it for at the grant, so it survives no lease.
  Remote control also pastes (Android, a stream input event). Every Android cleanup overwrites the
  clipboard, whoever filled it, and reads that back or fails (`scrcpy::clear_clipboard`; a device
  locked with a PIN answers no read, so there the write is enough; a keyboard's own history is not
  cleared).
- **Webhooks** (ADR-0028, `packages/hub/src/webhooks/v1/`): `/xenon/api/v1/webhooks`
  (`webhooks:manage`). Events go into the `webhook_deliveries` outbox through
  `xenon_webhook_enqueue`, in the transaction of the change: the `device_events_webhooks` trigger
  for device events, `SessionHistory` for session events. Never enqueue outside that function or
  update an endpoint row from a producer (it would lock it inside lease transactions).
  `WebhookWorker` sends (claim, commit, then POST), signed; `outbound.ts` checks the address
  actually connected to. The plugin's event and field names are a contract: add, never rename.
  The legacy `/xenon/api/webhooks` and its `EventBus` dispatcher are gone (XEN-070). The dashboard's
  Webhooks page (`web/src/screens/Webhooks.tsx`) manages v1 only, takes event names from
  `GET /events`, and never sends the redacted address back in a PATCH (`web/src/webhookModel.ts`).
- **Audit** (ADR-0014, `packages/hub/src/audit/`): services call `audit.record(...)` (or the
  `audited(...)` helper) next to the change they make, never routers; the actor and address come
  from the request's `AsyncLocalStorage` context (`audit/context.ts`), set on `/xenon/api` and
  `/wd/hub`. `audit_events` is append-only (a trigger); reading and export
  (`/xenon/api/v1/audit`) need `audit:read`. Never pass a secret, capabilities or a query string.
- **Backup and restore** (ADR-0050, `scripts/backup/`, runbook `docs/backup-and-restore.md`):
  `xenon-backup.sh` takes a verified custom-format `pg_dump` through the Postgres container;
  `xenon-restore.sh` restores one whole into an empty database only, then runs
  `after-restore.sql`: a large gap added to every lease's fencing token and the sequence (Nodes
  keep the newest token they saw), and every device marked as owing a cleanup, which
  `DeviceCleanupService` opens from AVAILABLE or RESERVED (`cleanup.owed`). A
  new table needs nothing; a new monotonic value a Node or client remembers needs the same
  treatment there. `restore-drill.sh` (CI, `postgres-suites`) proves a restored Hub starts and
  takes a pre-backup key. The artifact bucket is the store's own job (replication or a copy).
- **Health** (ADR-0023, XEN-105): the Node samples host resources and each ready device's battery,
  storage, memory and thermal status in the background (`crates/xenon-node/src/health.rs`; iOS
  battery and storage only, through lockdown) and puts the newest sample on a `node.heartbeat`.
  The gateway keeps the latest only (`nodes.host_health`, `Device.health`, raw SQL so `updatedAt`
  stays put); `node-gateway/health.ts` works out a Node's `degraded` status and a device's warnings
  when read. Degraded is information only: nothing is granted differently.

## How to work

- **Route changes:** a `/xenon/api/v1` route added, renamed or removed changes
  `packages/cli/openapi/xenon-v1.yaml` in the same change, written from the router and the types
  it answers with (`pnpm --filter @xenon-device-management/hub exec mocha --no-config -r ts-node/register test/openapi/openapi-routes.spec.ts`).
- **Protocol changes:** edit `proto/node-v1/protocol.schema.json`, run
  `pnpm --filter @xenon-device-management/core proto:gen`, update the Rust types in `crates/xenon-proto`, add a
  fixture to `proto/node-v1/fixtures/`. Never edit `v1.generated.ts` by hand (a core test fails if
  it is stale). New message types and fields must be optional or versioned
  (`docs/spec/node-protocol.md`).
- **Schema changes:** edit `packages/core/prisma/schema.prisma`, add a migration under
  `packages/core/prisma/migrations/`, and check drift is empty (command below).
- **Dependency changes:** `supply-chain.yml` fails on a HIGH or CRITICAL advisory (npm, Cargo,
  the Hub image). Fix it within the major (a bump, or a range-scoped `pnpm.overrides` entry), or
  triage it in `.trivyignore.yaml` / `deny.toml` with a reason and an expiry
  (`docs/security-supply-chain.md`). New actions are pinned by commit SHA.
- **Device lifecycle changes:** go through `DeviceStateMachine`. Never write `lifecycle_state`
  without a transition from it.
- **Ownership:** only `LeaseService` creates, renews or ends leases. Nothing else decides who owns a
  device.
- Exercise the Hub without a real agent through `packages/hub/test/support/FakeNode.ts`.
- **UI changes** (`packages/hub/web`, or any page the Hub serves): follow
  `docs/spec/design-system.md` and run its checklist. Chrome is ink and grey in light and dark
  themes; color only for data or state, always beside a word or shape; Geist Sans, with Geist Mono
  only for identifiers; borders before shadows; no gradients, glows, eyebrows or label pills. Use
  tokens, never hard-coded colors. Never use Vercel's logos, wordmark or brand stylesheet.
  The theme is the person's choice (`web/src/theme.ts`: Light, Dark or System, `data-theme` on
  `<html>`, set from the account menu); System follows `prefers-color-scheme`. The brand role
  (`--brand*`) is ink, with no hue. The sidebar uses `--nav*` (the page's own surfaces); `--rail*`
  stays dark in both themes for the Live devices wall. Admin pages (Account, Organisation,
  Webhooks, AI settings, Audit log) are in the account menu, not the sidebar (`shell.tsx`,
  `ROUTES` group `admin`). The top bar's bell reads the lab's open alerts; side panels close on
  Escape through `useEscapeToClose`, which leaves a dialog opened from them alone.

## Commands

Run from the repository root.

```bash
pnpm install
pnpm build                      # turbo build, all packages
pnpm test                       # turbo test (never cached)
pnpm lint                       # ESLint 9 flat config (src only; test files are not linted)
pnpm --filter @xenon-device-management/hub test   # one package
pnpm --filter @xenon-device-management/hub exec mocha --no-config -r ts-node/register -r ./test/support/supertestLoopback.ts --exit test/config.spec.ts   # one file (--no-config: the mocharc globs every spec)

pnpm --filter @xenon-device-management/core exec prisma migrate dev
pnpm --filter @xenon-device-management/core exec prisma generate
SHADOW_DATABASE_URL=postgresql://... pnpm --filter @xenon-device-management/core run prisma:drift-check

cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check
cargo build --release -p xenon-node
```

The Android agent's APK carries `libxenon_shaper.so` (ADR-0049), so building it needs
`cargo install cargo-ndk`, NDK 27.1.12297006 (`~/Library/Android/sdk/ndk/27.1.12297006` on a Mac)
and `rustup target add aarch64-linux-android x86_64-linux-android`; `-PxenonShaperAbis=arm64-v8a`
builds one ABI, `-PxenonShaper=none` none (the Node then shapes no real phone).

Real-Postgres suites (`*.pg.spec.ts`) are skipped unless `XENON_TEST_DATABASE_URL` is set; the
artifact suite also needs MinIO (`XENON_TEST_S3_ENDPOINT`; the upstream `minio/minio` image is no
longer published, so use Chainguard's, with a KMS key for SSE-S3):

```bash
docker run -d --rm --name xenon-test-pg -e POSTGRES_PASSWORD=test -p 54329:5432 postgres:16-alpine
docker run -d --rm --name xenon-test-minio -p 59000:9000 -e MINIO_ROOT_USER=xenontest \
  -e MINIO_ROOT_PASSWORD=xenontest-secret -e MINIO_KMS_SECRET_KEY="xenon-key:$(head -c32 /dev/urandom | base64)" \
  cgr.dev/chainguard/minio server /data
cargo build -p xenon-node --example upload_artifact   # the real Node, for the end-to-end upload case
XENON_TEST_DATABASE_URL=postgresql://postgres:test@127.0.0.1:54329/postgres \
  XENON_TEST_S3_ENDPOINT=http://127.0.0.1:59000 \
  XENON_TEST_NODE_UPLOAD_BIN=$PWD/target/debug/examples/upload_artifact pnpm --filter @xenon-device-management/hub test
```

Load and soak runs (`packages/hub/test/load`, `docs/load-testing.md`) start their own Hub on a
throwaway schema of `XENON_TEST_DATABASE_URL`: `pnpm --filter @xenon-device-management/hub load -- --minutes 15 --churn 30`.
Run one for a change to how the queue or leases are served, and compare with the doc's numbers.

Hub admin CLI (needs `DATABASE_URL`; prints the secret or link once):

```bash
node packages/hub/dist/index.js admin create-key --org <id> --role <org_admin|engineer|viewer> --name <n> [--scopes a,b]
node packages/hub/dist/index.js admin create-user --email <e> --org <id> --role <role> [--platform-admin] [--name <n>]
node packages/hub/dist/index.js admin reset-link --email <e>     # needs XENON_PUBLIC_URL
node packages/hub/dist/index.js admin set-email --email <current> --new-email <new>  # clears an SSO email_taken
```

`create-user` prompts for the password, or reads `XENON_ADMIN_PASSWORD` when stdin is not a
terminal. CLI changes reach the running Hub's open connections at their next periodic re-check
(about 2 s), not at once. Before unsetting `XENON_API_KEY` once real credentials exist, set
`NODE_ENV=production` (the Hub image does): outside production a Hub with no `XENON_API_KEY` treats
anonymous requests as the default organisation's admin until the first admin key or admin user
exists (then it refuses them for the rest of the process).

Hub environment beyond `DATABASE_URL`: `XENON_API_KEY` (bootstrap credential; without it production
refuses to start unless an admin key or user exists, and dev mode is open until one exists),
`NODE_ENV` (`production` turns dev mode off; set it whenever `XENON_API_KEY` is unset), `XENON_NODE_TOKEN` (optional shared Node
enrollment into the default organisation; unset, Nodes enroll only with an organisation's `xne_`
token), `XENON_NODE_TLS_PORT` /
`XENON_NODE_TLS_CERT` / `XENON_NODE_TLS_KEY` / `XENON_NODE_TLS_HOST` (mutual-TLS Node listener,
ADR-0016), `XENON_ALLOWED_ORIGINS`, `XENON_TRUST_PROXY` (believe `X-Forwarded-*` from one proxy
hop: client address for rate limiting, HTTPS for the cookie; with an https public URL also the plain-HTTP redirect and HSTS; default off), `XENON_PUBLIC_URL` (base of invite, reset and share links, and of the Entra
redirect URI; an `https://` value makes cookies `Secure` and, with `XENON_TRUST_PROXY`, turns on the
plain-HTTP redirect/refusal and HSTS, ADR-0044), `XENON_STREAM_TOKEN_SECRET` (signs stream tokens, comma-separated
for rotation, each ≥ 32 characters; unset, a random one per process and share links end at
restart). Artifact storage (ADR-0012), on when `XENON_S3_BUCKET` is set:
`XENON_S3_ENDPOINT` (the Hub's own address for the store; unset for AWS),
`XENON_S3_PUBLIC_ENDPOINT` (the address signed into URLs, reached by Nodes and browsers),
`XENON_S3_REGION`, `XENON_S3_ACCESS_KEY_ID` / `XENON_S3_SECRET_ACCESS_KEY` (else the AWS credential
chain), `XENON_S3_FORCE_PATH_STYLE`, `XENON_S3_SSE` (`AES256` or `aws:kms` with
`XENON_S3_KMS_KEY_ID`), `XENON_S3_CREATE_BUCKET` (development), `XENON_ARTIFACT_UPLOAD_TTL_S` (900),
`XENON_ARTIFACT_DOWNLOAD_TTL_S` (60), `XENON_ARTIFACT_MAX_BYTES` (2 GiB).
`XENON_SMTP_URL` (`smtp://user:pass@host:587`, a secret) and `XENON_SMTP_FROM`: with
`XENON_PUBLIC_URL` also set, invitation and reset links are emailed (`auth/LinkMailer.ts`) instead
of handed to the admin (`deliver: "link"` still hands one back), and the sign-in page offers
`POST /xenon/api/v1/auth/forgot-password`, which answers the same for any address. A link is never
logged; there is no log fallback.
`XENON_AUDIT_RETENTION_DAYS` (default 365; 0 keeps audit records forever; an organisation may
only lengthen it, ADR-0051). `XENON_ARTIFACT_RETENTION_DAYS` and
`XENON_ARTIFACT_RETENTION_<KIND>_DAYS` (`SCREENSHOT`, `VIDEO`, `DEVICE_LOG`, `NETWORK_CAPTURE`,
`OTHER`): the Hub's default days an artifact is kept (0, the default, keeps forever; an
organisation's own value wins).
`XENON_BOOKING_QUIET_MINUTES` (minutes before a booking's start that its device is granted to no
one else, default 15, 0 to 120, ADR-0057; every Hub must use the same value).
`XENON_COMPARISON_TIMEOUT_MS` (how long comparing two builds may take in the database, default
10000, 100 to 60000) and `XENON_COMPARISON_CONCURRENCY` (comparisons read at once per Hub, default
4, 1 to 50); past either the answer is 503 (ADR-0064).
`XENON_CLEANUP_TIMEOUT_MS` (how long a Node may take to clean a device, default 180000).
`XENON_MANUAL_SESSION_GRACE_HOURS` (how long an ended manual session its tester has not kept stays
before it is purged, whole hours 0 to 168, default 24, ADR-0059; every Hub should use the same value).
`XENON_SSO_ALLOW_PRIVATE` (a generic OpenID Connect provider may be at a loopback or private
address, ADR-0054; off). `XENON_WEBHOOK_ALLOW_PRIVATE` (v1 webhooks may reach loopback and private networks; off) and
`XENON_WEBHOOK_RETENTION_DAYS` (finished webhook deliveries kept, default 7).
`XENON_AI_PROVIDER` (`anthropic`, `openai`, `gemini` or `ollama`) with the provider's key
(`XENON_ANTHROPIC_API_KEY`, `XENON_OPENAI_API_KEY`, `XENON_GEMINI_API_KEY`, or the usual
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`; Ollama needs none), optional
`XENON_AI_MODEL` and `XENON_AI_BASE_URL` set the Hub's own provider for failure diagnosis
(ADR-0036; off otherwise); with `XENON_AI_PAGE_SOURCE=send`, LLM healing may send a redacted page
source (ADR-0047); with `XENON_AI_SCREENSHOTS=send` as well, the vision commands may send
screenshots (ADR-0041). Organisations can choose their own on the dashboard (ADR-0043):
`XENON_SECRETS_KEY` (32 characters or more, comma-separated to rotate) encrypts the keys they
store, and `XENON_AI_ALLOW_PRIVATE=1` lets the Hub call a local or private address (an Ollama on
the LAN).
`XENON_METRICS_RETENTION_DAYS` (session CPU and memory, default 30; 0 keeps forever).
`XENON_MCP_REFRESH_IDLE_DAYS` (30) and `XENON_MCP_REFRESH_MAX_DAYS` (90): an agent's OAuth sign-in
ends when its refresh token goes unused that long, or that long after it began (ADR-0045; an SSO
member's at most the organisation's `apiKeyMaxDays`).
`OTEL_EXPORTER_OTLP_ENDPOINT` sends traces and metrics to a collector; with `otlp` in
`OTEL_LOGS_EXPORTER` (a comma list) as well, the Hub's redacted log lines go there too (ADR-0040;
off otherwise, never from `admin`; `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` is not read).
`XENON_SELF_HEALING=0` makes self-healing off by default (ADR-0031; on otherwise; an
organisation's own setting on Selector Health wins over it, and a session's `xenon:selfHealing`
true or false over both) and
`XENON_HEALING_RETENTION_DAYS` keeps heals that long (90; 0 forever).
`XENON_CLEANUP_REINSTALL=0` stops the Hub offering app-library builds to reinstall iPhone apps
during cleanup (on by default when artifact storage is configured).
Session recording (ADR-0018), limits sent to the Node: `XENON_RECORDING_MAX_BYTES` (1 GiB, never
above the artifact limit), `XENON_RECORDING_MAX_SECONDS` (3600), `XENON_RECORDING_MAX_SIZE` (1280), `XENON_RECORDING_BIT_RATE`
(an Android recording's encoder, bits per second, default 2000000, 250000 to 20000000; raise it
with a larger `XENON_RECORDING_MAX_SIZE`).
`XENON_FFMPEG` (absolute path of the ffmpeg that burns marks into recordings, ADR-0048; else
`ffmpeg` on PATH; without one with overlay, concat, png and H.264, burn-in answers 501).

Node-side extras: `XENON_IOS_CAPTURE_BIND` (the Mac mini's LAN address; unset, iPhone network
capture is off) with `XENON_IOS_CAPTURE_ALLOW` (comma list of CIDRs or single addresses of the phones' network, required with
`_BIND`), `XENON_IOS_CAPTURE_PORTS` (`19100-19199`, one port per phone),
`XENON_IOS_CAPTURE_PAC_PORT` (19099) and `XENON_IOS_CAPTURE_PRIVATE` (on with `_BIND`; `0`,
`false`, `off` or `no` sends private literals, plain names and `*.local` `DIRECT` and refuses
private upstreams; any other word than those and `1`/`true`/`on`/`yes` stops the Node); `XENON_SIMULATOR_APP_INSTALL=1` (library builds may be installed on this
Node's iOS simulators; off by default: a simulator app runs as the Node's macOS user, so run
such a Node under a dedicated user, ADR-0039); `XENON_IOS_WDA_XCTESTRUN` (WebDriverAgent for iOS `/wd/hub` sessions, built by
`native/ios-wda/build.sh`; unset, iOS sessions are refused) and `XENON_IPROXY`;
`XENON_ANDROID_SETTINGS_APK` (Appium Settings, for Android locale and mock location; default:
the copy under `~/.appium`); `XENON_AUDIO_PROBE=0` skips the audio probe on attach;
`XENON_IOS_WAKE=0` leaves an iPhone's screen alone when a lease is granted;
`XENON_DEVICE_LOG_MAX_BYTES` (64 MiB) and `XENON_IDEVICESYSLOG` for Appium session device logs
(ADR-0026); `XENON_HEALTH_INTERVAL_S` (60; 0 off)
sets how often device and host health is sampled (ADR-0023); `XENON_NET_PROXY_DEVICE_PORT`
(18765) is the phone port of a tunnel session's proxy; `OTEL_EXPORTER_OTLP_ENDPOINT` (unset: no
spans) exports the Node's spans to that collector, with the other standard `OTEL_*` variables
(ADR-0040); `XENON_WHISPER_MODEL` /
`XENON_WHISPER_CLI` enable speech checks in `run-test`. `XENON_ANDROID_AGENT` (the agent APKs'
directory, for `run-test` and on-phone shaping) and `XENON_ANDROID_VPN_EMULATORS=1` (tests only:
emulators shaped by the agent's VPN instead of their console). On personal phones, run a local Hub + Node
with `XENON_CLEANUP_KEEP='*'`: ending a lease otherwise clears the data of every third-party app.

Running things locally:

- Hub: `node packages/hub/dist/index.js` (needs `DATABASE_URL`; Nodes enroll with a token from the Nodes
  page, or the shared `XENON_NODE_TOKEN`).
- Rust Node: `XENON_HUB_URL=http://localhost:4723 XENON_ENROLLMENT_TOKEN=... ./target/release/xenon-node`
  (environment documented in `crates/xenon-node/src/main.rs` and its README). As a service:
  `scripts/install-node.sh --binary target/release/xenon-node --hub-url ...`. The release asset
  names `xenon-node-<platform>.tar.gz` are the installer's contract with `release.yml` (layout:
  ADR-0021); each carries the Android agent's two APKs under `android-agent/`, built once per
  release (`release.yml` `android-agent`, signed with the `ANDROID_AGENT_KEYSTORE` secret when
  set), which the installer puts in `~/.xenon/android-agent` or
  `/usr/local/share/xenon/android-agent` and names in `XENON_ANDROID_AGENT`. `package-node.sh`
  needs them (`XENON_ANDROID_AGENT_APKS`, or `none`). `--dry-run` prints the plan and files without changing anything. Test the installer
  with `scripts/test-install-node-dry-run.sh` (anywhere), `scripts/test-install-node-macos.sh`
  (sandboxed `HOME`, registers nothing) and `scripts/test-install-node.sh <linux archive>`, which
  needs Docker.
- Dashboard dev loop: `pnpm --filter @xenon-device-management/hub dev:web` (Vite on 5173, proxying `/xenon/api`
  and `/wd/hub` to 4723, or to the Hub named by `XENON_DEV_HUB`).
- Docker: `docker/docker-compose.yml` (single machine), `docker/docker-compose.multi.yml` (Hub plus
  Nodes), `bash docker/smoke-test.sh`. `docker/hub-entrypoint.sh` runs `prisma migrate deploy` first.
  Both files run the images `docker.yml` pushes to GHCR on a release tag (`XENON_HUB_IMAGE` /
  `XENON_NODE_IMAGE` override them). `scripts/install-hub.sh` installs a release's single-machine
  file with generated secrets; test it with `scripts/test-install-hub.sh`, and keep every variable
  that file reads in the script's `compose()` unset list.

## Checks before you say a change is done

```bash
pnpm lint
pnpm test                                   # what the pre-push hook runs
cargo test && cargo clippy --all-targets    # the pre-push hook runs cargo test when cargo is installed
```

Hooks: `pre-commit` runs lint-staged (ESLint + Prettier on staged TS, Prettier on JSON/MD/YAML);
`pre-push` runs the full test suite, so expect it to take a while. CI additionally runs the
Postgres suites, clippy with `-D warnings`, and the macOS native builds.

Run the Postgres suites for any change to leases, queueing, the gateway, streams or automation.
Anything touching device I/O (scrcpy, capture, input runner, agents, Appium) also needs a run on a
real device; say so if you could not do one.

## Gotchas

- **Prisma provider is hardcoded `postgresql`**, though `HubConfig` defaults
  `XENON_DB_PROVIDER=sqlite`. Postgres is the only supported database.
- **`Device`'s primary key is `(udid, host)`**; the unique `id` column is what leases and v1 code
  reference. The `Session` table stores device fields inline, with no foreign key. Never join on
  `udid` alone.
- **Lazy dynamic imports in `createHubServer`**: router wiring is wrapped in
  `try { await import(...) } catch { log.warn(...) }` so a missing subsystem degrades instead of
  crashing. Don't turn these into top-level imports without checking every transitive dependency.
- **Tailwind content discovery** fails silently unless `packages/hub/web/postcss.config.mjs` resolves
  the config by absolute path. Symptom: utilities like `bg-card` are missing.
- **Wide tables and sideways page scroll**: `tokens.css` makes every `table` `position: relative`.
  A visually hidden label (`sr-only` is absolutely positioned) in a wide table's cell otherwise
  sits at the table's far edge and the whole page scrolls sideways on a phone. After a layout
  change, compare `document.documentElement.scrollWidth` with the viewport at 375 and 768 px.
- **Dashboard caching**: the Hub serves `/xenon/` HTML with `Cache-Control: no-store` and no ETag;
  otherwise browsers keep HTML pointing at bundle hashes that no longer exist.
- **Auth** is mounted once on `/xenon/api` in `createHubServer`, before and outside the lazy-import
  try blocks; don't add per-router key checks. An explicit credential (key header, Bearer, Basic)
  wins over the session cookie everywhere, and a failing one is 401 with no
  cookie fallback. No API key is ever read from a URL. A URL carries a narrower credential in two
  places: the command address `/wd/hub/direct/<secret>` (ADR-0030), and the media paths in
  `STREAM_TOKEN_PATHS` (`auth/credentials.ts`: the device screen WebSocket only), which take a
  signed view-only `?token=` bound to that exact path (ADR-0015); never log either. A token principal
  (`via: 'stream_token'`) holds `streams:view` only and the relay never gives it input. Session
  renew/end, `/wd/hub` commands and stream input are
  bound to the session's creator (`auth/sessionOwnership.ts`). Sign-in rate
  limiting and the closing of live connections on revocation are in-process: one Hub only (`docs/spec/security.md` gaps).
- **WebSocket upgrades** are refused with 404 unless a channel claims them: every upgrade listener
  calls `claimUpgrade(req)` (`http/upgradeClaim.ts`) synchronously as soon as the path is its own,
  before anything async. A new channel that forgets it is refused, and a claimed upgrade that
  answers nothing within 10 s is closed.
- **iOS App IDs**: the iOS agent and input runner share `dev.xenon.InputAgent` (free teams get ten
  App IDs a week), so they take turns on a device.
- **`run-test` and on-phone shaping** force-stop each other's agent: `run-test` force-stops
  `dev.xenon.agent` and `install -r` kills it, ending a shaping VPN. Never run both on one device.
- `@typescript-eslint/no-explicit-any` is off on purpose (`any` at DI boundaries); don't re-enable it
  without discussion.

## Conventions

- TypeScript: Prettier (100 cols, single quotes, semicolons, trailing commas, LF), ESLint 9 flat
  config. Rust: `cargo fmt`, clippy clean.
- Comments say why, not what. Tests describe behaviour in their names.
- Secrets never go in logs, URLs you construct (the two `/wd/hub` exceptions of ADR-0030 and an
  iPhone's PAC URL token, ADR-0034, aside),
  commits or test fixtures. Node credentials are stored
  hashed on the Hub and mode 0600 on the Node.
- Commit messages: `type(scope): summary`, body explaining the change and anything not verified.
