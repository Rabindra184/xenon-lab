# Changelog

All published packages (`@xenon-device-management/core`, `/hub`, `/cli`, `/tunnel`) share one
version, set from the release tag (`.github/workflows/release.yml`).

## Unreleased

### Added

- **Compare two builds**: `GET /xenon/api/v1/builds/comparison?name=&baseline=` answers what changed
  for every test and variant (new failures, still failing, recovered, added, not observed and so
  on), with totals, pass rates over the tests both builds have a verdict for, and filters (ADR-0064).
  What a team pool hides is left out, as in the Tests list. `XENON_COMPARISON_TIMEOUT_MS` (10000) and
  `XENON_COMPARISON_CONCURRENCY` (4) bound it.
- **Insights on a build's page**: choose another build as the baseline and see which tests need
  attention, which were not observed or newly skipped, and which recovered. A test opens on its
  attempts in both builds and the sessions they ran on. The comparison is in the page's address,
  so it can be linked and reloaded.
- `GET /xenon/api/v1/builds/test-cases` takes `testCase`, one test id exactly.

### Changed

- `GET /xenon/api/v1/builds/test-cases` answers `409 tests_changed` when a test moved in the list
  since the cursor was given; start again without it. The dashboard does, and so does
  `xenon builds tests` (at most five times). Upgrade the CLI with the Hub: an older one reports the
  409 as an error and exits 1.

### Fixed

- **`xenon builds tests` no longer passes a build with a failed test it never read.** A test that
  failed while the list was being read could move to a page already passed, and the command exited 0.

- **A build's Tests list no longer stops at a page that ends on a very long test id** (near 512
  characters, in a script such as Japanese or Chinese). The Hub refused the cursor it had just given,
  so the dashboard and `xenon builds tests` could not read the next page.
- `GET /xenon/api/v1/builds/by-name` answers 400, not 500, for a name holding a NUL.

## 0.5.1 (2026-12-19)

**Upgrading from 0.5.0.** No database migration and no new setting. Upgrade the Hub and its Nodes
both: cleaning a phone that was unplugged mid-cleanup needs the two.

### Fixed

- **Text a test copied on an Android phone is cleared when its session ends** (ADR-0029, amended
  2026-12-19). Before, only text pasted through Remote control was, and the next user could read the
  rest. A phone whose clipboard cannot be cleared is quarantined; on one locked with a PIN, which
  nothing may read, the overwrite is not read back. The phone owner's own copied text goes too,
  whatever `XENON_CLEANUP_KEEP` says.
- **A phone unplugged while it is being cleaned is cleaned when it comes back**, not quarantined
  (ADR-0013, amended 2026-12-19). A phone that stays listed but unreachable is quarantined after three
  tries. With only the Hub or only the Node upgraded, it is quarantined as before.
- **An iPhone is no longer quarantined because its input runner did not know the screen size at
  first**: the Node asks again for up to 15 s, and names the phone's last answer if it never comes.
- **An iPhone waiting for its passcode is named as that.** iOS asks for the passcode on the phone
  ("Enable UI Automation") before it lets WebDriverAgent or the input runner work. When nobody
  entered it, the error suggested an expired profile or a locked phone; it now says to start again
  and enter the passcode.

## 0.5.0 (2026-12-19)

**Upgrading from 0.4.1.** Back up the database first (`docs/backup-and-restore.md`). The Hub applies
one migration when it starts: a new nullable column, `Session.capture_ca`; 0.4.1 still starts on the
upgraded database. Upgrade the Nodes soon after: the new capture and tunnel features need them.

### Breaking changes

- **Node.js 22.12 or later** (`engines` of the workspace, `@xenon-device-management/cli` and
  `xenon-tunnel`, was 20.9, 18 and none). Node 20 reached end of life in April 2026, and Vite 8
  needs 22.12. A Hub run from source, a `xenon` CLI or a `xenon-tunnel` on an older Node must be
  upgraded first; the Hub image is unaffected. The `xenon-test` GitHub Action builds the client
  with the runner's own Node: on an older one it still works, with an "Unsupported engine"
  warning, until the workflow sets up Node 22.12 or later.
- **Cleanup is never skipped** (ADR-0013, amended 2026-12-18). A device whose Node does not run
  `device.cleanup`, or that has no Node, used to go back to the pool unwiped after a session; it
  is now quarantined (`cleanup failed: its Node does not run device.cleanup; upgrade the Node,
  then unquarantine`), with its cleanup round left open, so it returns only once a Node cleans it.
  Every Rust Node since 0.2.0 runs the command; upgrade any older Node before the Hub. A grant the
  client never received still returns the device at once.

### Added

- **Network capture on real iPhones** (DBG-009, ADR-0034 amended 2026-12-13). A session asks as
  on Android (`xenon:networkCapture`, the plugin's `xe:interceptor`) and gets the same HAR, live
  view and scripts. Each iPhone is set up once: `xenon-node ios-capture-setup --udid <udid>`
  prints its PAC URL (with a secret made for that phone) and writes the CA profile; the phone's
  Wi-Fi proxy is set to Automatic with that URL and the profile trusted. The Node serves the PAC
  and one proxy port per phone on `XENON_IOS_CAPTURE_BIND` (only to `XENON_IOS_CAPTURE_ALLOW`);
  between sessions a phone's traffic passes through untouched. An iOS session asking for capture
  where no iPhone is set up is refused at once, naming the setup command. The PAC's fallback to a
  direct connection with the Node down is not yet measured on a real iPhone.
- **Private-network tunnels on real iPhones** (INT-017, ADR-0025 amended 2026-12-15).
  `xenon:networkTunnel` works on an iPhone set up with `xenon-node ios-capture-setup`, with or
  without a capture. It goes through the phone's proxy only: `xenon:networkPorts` is refused, and a
  request no set-up iPhone can serve is refused before a phone is taken.
- **HTTPS in network captures on real Android phones** (ADR-0034). Run
  `xenon-node android-capture-setup --serial <serial>` once per phone; Chrome and apps that trust
  user certificates are then decrypted, and other apps still pass through unread.
- **The Network panel says why HTTPS was not decrypted**, for that phone, with the step that fixes
  it. Undecrypted hosts are counted apart from failed requests. Sessions carry the reason as
  `captureCa`; sessions from before the upgrade have none.
- **The session page is redesigned, and a failure explains itself.** Sessions, Builds and a build's
  page lead with counts that are also the filters, with the failure reasons under Failed. An open
  session shows where the run stopped, why it failed with the failed test's own message, and
  opens as a full page; tabs show their counts. A session open while it runs now follows it to its
  end (it stayed "Running"), and a crash of one of the lab's own helpers, such as WebDriverAgent,
  is named as that and no longer raises the crash alert. `GET /xenon/api/v1/sessions/:id/test-cases`
  also answers each test's `message` and `windowStatus`.
- **A test's own log on the session page.** `xenon: debug` takes an optional level
  (`{ message, level }`: `debug`, `info`, `warn` or `error`; `warning` reads as `warn`, any other
  word is refused), kept in the note's `detail`. The Logs tab lists every line the test wrote as a
  Test log, with its time, level and the test it belongs to; `debug` and `info` lines leave the
  Timeline, warnings, errors and lines naming no level stay on it. A line's text now goes through
  the shared cleaner, so a NUL no longer loses the timeline batch it was in.
- **AI agents can test the team's own app** (`xenon_list_apps`, INT-018, ADR-0030 amended). An
  agent could lease a phone and start a session over `/xenon/mcp`, but no tool named a build in
  the app library, so it could only drive apps already on the phone. The new tool lists the
  library as the caller (a team's builds only to its members), newest first, each with the
  `xenon://<id>` to pass as `appium:app` (ADR-0060), its build target and, for an iPhone build,
  whether its provisioning profile has expired or lists only some phones. It needs
  `artifacts:read` and is served only where artifact storage is configured;
  `xenon_session_capabilities` and the server's instructions now say how to name a build.
  Uploading stays with `xenon apps upload`.
  An agent's WebDriver token (`xwd1.`) now carries its minter's `artifacts:read`, without which
  every session naming a library build through MCP was refused 403.
- **Readiness probe** (OPS-002): `GET /xenon/health/ready` answers 200 when the database answers,
  the API is wired and the Hub is accepting connections, 503 otherwise, and `degraded` (still
  200) while artifact storage is unreachable. `GET /xenon/health/live` joins `/xenon/health`,
  which is unchanged and still checks nothing. Open routes: each check's name and `ok` or
  `failing`, never an error, address or bucket; one run per 2 seconds, each check bounded at 2 s.

### Changed

- **The Hub image is about a third smaller** (1.17 GB, was 1.74 GB, on arm64). A `chown -R` of `/app`
  in its own layer stored the whole app twice; files now get their owner as they are added. The
  copy of Prisma's engines left in a download cache is gone too. The files in `/app` and their
  owner are unchanged.
- **Node 24, the active LTS, everywhere Xenon is built or shipped.** CI, the release and the
  integration workflows set up Node 24 (they were still on Node 20, past its end of life), and
  the Hub image builds and runs on `node:24-slim` (was `node:22-slim`). `@types/node` follows (24).
  TypeScript's `lib` is now ES2023 for the packages and ES2022 for the dashboard (it was ES2020,
  and `@types/node` 24 no longer declares `Array.prototype.at` for older libs); `target` stays
  ES2020, so the emitted JavaScript is unchanged.
- **Prisma 6.19** (was 5.22), the Hub's database client and migration tool. The move itself
  needs no migration. The Prisma CLI now brings `effect`, held at 3.22.1 or later by an
  override, and `deepmerge-ts` 7, whose advisory (CVE-2026-40345) is triaged in
  `.trivyignore.yaml`: only a local `prisma.config` file reaches it, and Xenon has none.
- **pnpm 10, OpenTelemetry 2.x and zod 4.** pnpm is pinned at 10.34.10
  (`packageManager`, the image build, the `xenon-test` action; was 9.0.0, whose advisories are
  fixed only from 10). pnpm 10 runs a dependency's install script only when the root
  `package.json` allows it: Prisma's is allowed; protobufjs's and tesseract.js's (a version check
  and a donation message) are not. OpenTelemetry moves to one 2.x set (2.12.2 and 0.223.3),
  which fixes CVE-2026-59892 in the Jaeger propagator; the 2.x SDK would export what libraries
  log through the logs API, unredacted, so the Hub gives it no log processors (its own redacted
  log export is unchanged). zod 4 fixes GHSA-mrhx-c7xc-m3w5; the MCP tools' schemas no longer
  say `additionalProperties: false`, and unknown keys are still stripped. `.trivyignore.yaml`
  loses those two entries and the nine for npm's bundled packages, which the image has not
  shipped since it calls Prisma directly.
- **The dashboard builds with Vite 8** (Rolldown) and `@vitejs/plugin-react` 6 (was 5.4.21
  and 4.7). Its configuration files are ES modules now (`web/vite.config.mts`,
  `web/postcss.config.mjs`), which Vite 8 and Node 24 load natively without a warning; nothing
  else in them changed. Vite is a build tool of `packages/hub/web` only, never in the Hub image.
  The move fixes CVE-2026-140097 (remote code execution through Vite's
  `__vite-browser-external` module) and CVE-2026-112942.
- **The iPhone runners are built for iOS 15 or later** (`native/ios-wda/build.sh`,
  `native/ios-input-runner/build.sh`; was 13.0). Xcode 27.3 refuses anything lower, so building or
  renewing them failed. `XENON_IOS_DEPLOYMENT_TARGET` sets another version; an older iPhone needs
  an older Xcode.

### Fixed

- **Selector Health counts right when the Hub's clock runs ahead of Postgres's.** Clean builds just
  after a selector was marked fixed did not count towards verifying it, and the newest heals were
  missing from the summary's current window. Marking fixed now uses Postgres's clock, as the finds
  do, and a window that reaches today has no upper bound.
- **Redelivering a webhook works when the Hub's clock runs ahead of Postgres's.** The delivery was
  not due yet by Postgres's clock and waited; turning a webhook off could also fail a delivery
  still being sent. Both now go by Postgres's clock.
- **A revoked Node's devices are quarantined, not left in cleanup** (ADR-0013). A device whose
  session was running when its Node was revoked used to stay in `CLEANUP` for good, unusable and
  with no reason shown, and so did an unreachable one whose Node row is missing or that has none.
  It is now quarantined with a reason that names the cause, and listed under "Needs attention".
  After a Node is restored and reconnects, unquarantine its devices to have them cleaned (before,
  they were cleaned on reconnect with no step). A device whose Node is only offline still waits.
- **A phone moved to another Node with a cleanup still owed is cleaned there first** (ADR-0013).
  Its new Node's row used to start free, so the next session got the previous one's apps and data.
- **Plain-HTTP pages on a port other than 80 load during a capture.** The capture accepted the
  phone's TLS before knowing that the server speaks none, so a browser that tries HTTPS first got
  a 502 instead of falling back. It now checks the server first and records `not_tls`. The fallback
  in Safari on a real iPhone is not yet checked.
- **The CI step works with a key file** (`packages/cli/ci/xenon-run.sh`, INT-016, found on its
  first run on a real phone). With `XENON_API_KEY_FILE` the test command got no key, so the Kotest
  example stopped at its start: it now reads the same file (as the client does: it wins over
  `XENON_API_KEY` and must be its owner's alone), and the script hands the test command the
  file's absolute path. Outside a CI it recognises, the script no longer asks for build
  information and prints a usage error for it. `docs/ci.md` now says not to upload a report for
  tests the suite already reports, which showed every test twice.
- **The Hub and the Node report their release.** v0.4.1's Node said `0.1.0` and its Hub image
  `0.2.0`, on the Nodes page, in `node.hello`, in logs and in spans: neither the crate nor the
  Hub's `package.json` is bumped by a release. The Node now takes the version it was packaged as
  (`XENON_NODE_VERSION`, set by `scripts/package-node.sh` and the Node image), and both images take
  the tag as `XENON_VERSION`; the Hub's OpenTelemetry resource, which said `0.0.0` in the image,
  reports the same version. A plain `cargo build`, a package built between tags or a local image
  still says the crate's or `package.json`'s number.
- **`install-node.sh --uninstall --purge` deletes everything the Node kept.** It left the capture
  CA's private key, cleanup records, spooled recordings and device logs beside the deleted
  credential on macOS. It now deletes every `node-<name>.*` file and folder, never another Node's
  (one named `mac.local` beside `mac` is kept).
- **`install-node.sh --prefix` on macOS keeps the credential under the prefix**, not in `~/.xenon`,
  so a second install stays apart from the first. An existing install keeps the path in its config;
  without `--prefix` nothing changes. Such an install no longer takes over a Node run by hand from
  `~/.xenon`.
- **The Node installer keeps the identity of a Node that already ran.** It counted the Node's own
  `node-<name>.cleanup.json` and siblings as other credentials, so "exactly one credential" never
  held and an install without `--name` fell back to the host name.
- **The Node installer warns about a missing Appium driver.** On macOS it lists the installing
  user's Appium drivers and names `appium driver install uiautomator2` or `xcuitest` when one is
  missing; before, it checked only that `appium` was on `PATH`.
- **The Node installer warns about XCUITest drivers 10.9.0 to 10.13.0**, which fail every Safari
  session on a real iPhone, and names the version to install.

## 0.4.1 (2026-12-12)

### Fixed

- **The Node image is published** at `ghcr.io/rabindra184/xenon-lab/node` for `linux/amd64` and
  `linux/arm64`. v0.4.0 published only the Hub image: the Node image's two architectures shared one
  cargo cache and the build failed. Its build stage now cross-compiles for each architecture
  instead of running under emulation, so building `docker/node-rust.Dockerfile` needs BuildKit
  (buildx), like the Hub's.

## 0.4.0 (2026-12-12)

### Breaking changes

- **Renamed to Xenon Lab.** The repository is now `Rabindra184/xenon-lab` (GitHub redirects the old
  `MobiDash` URLs) and the packages are `@xenon-device-management/core`, `hub`, `cli` and `tunnel`
  (were `@xenon/*`, never published). Update `pnpm --filter` commands and imports. The `xenon`
  command keeps its name. Docker images move with the repository, to `ghcr.io/<owner>/xenon-lab/`.

### Added

- **One-command install**: `scripts/install-hub.sh` sets up the Hub, PostgreSQL and MinIO from
  published images with generated secrets (see the README).
- **Published images** at `ghcr.io/rabindra184/xenon-lab/hub` and `/node` for `linux/amd64` and
  `linux/arm64`, tagged with the release and `latest` (not for pre-releases). The workflow that
  should have pushed them failed on every earlier release.
- **A logo and community files**: the Xe tile (`assets/`), drawn in the README, the dashboard's
  header and sign-in page and the browser tab; `SECURITY.md`, `CONTRIBUTING.md` and a code of
  conduct. The dashboard now says Xenon Lab.
- **Licence**: Xenon is now under the Apache License 2.0 (`LICENSE`, `NOTICE`). Before this the
  README said proprietary.
- **Drain and revoke a Node** (ADR-0063) from the Nodes page or
  `/xenon/api/v1/nodes/:nodeId/drain|revoke|restore`, with `nodes:enroll`. Needs the migration
  `20261208100000_node_drain_revoke`. A revoked Node's name cannot enroll until it is restored.
- **A ready-made CI step** (`docs/ci.md`): `packages/cli/ci/xenon-run.sh` and the GitHub action
  `.github/actions/xenon-test` upload an app, run the tests and send the Hub their reports.

### Behaviour changes

- **The compose files run the published images** instead of building `xenon/hub:latest` and
  `xenon/node:latest`. An install that builds its own must add `XENON_HUB_IMAGE=xenon/hub:latest`
  (and `XENON_NODE_IMAGE` with the multi-node file) to its env file before its next `up`.
  `docker-compose.yml` also takes `XENON_HUB_PORT` and `MINIO_PORT`, and its PostgreSQL now
  restarts with the machine.
- **Uploaded device logs hide what the automation typed or read** (ADR-0026): iOS's `testmanagerd`
  logged every typed string, passwords in secure fields included, and Android's on-device Appium
  server logged a field's text read back. Those lines now read `[hidden]` in `ios-syslog.txt` and
  `logcat.txt`; a log that cannot be masked is not uploaded. Logs stored before are unchanged,
  and the live log view is not masked. Only a Node built after this change masks them.
- **The uploaded Appium log hides what a script returned** (`xenon:debugLog`, ADR-0026): the
  `driver.execute()` line now shows `result: [hidden]` unless the result is `true`, `false`,
  `null` or a number, and the on-device server's replies logged while a script runs are hidden.
  A sensitive number is still logged. Logs stored before are unchanged. Only a Node built after
  this change masks them.
- **An iPhone's uploaded Appium log no longer holds the page source** (`xenon:debugLog`,
  ADR-0026): the driver's proxied reply was not hidden when the path had a query, as
  WebDriverAgent's `/source?format=xml&...` does, so about the first 1 KB of the screen's source
  was stored. The reply to a proxied script and the drivers' own clipboard calls are hidden now
  too. Logs stored before are unchanged. Only a Node built after this change masks them.
- **The Appium log a session uploads (`xenon:debugLog`) hides more** (ADR-0026, ADR-0062): the
  UiAutomator2 driver's own `Got response with status ...` line after a proxied read of the
  screen (page source, text, attributes, properties, screenshot, clipboard, a script's result) is
  now `[reply hidden: ...]`. It held a field's read-back text, which the action effect check reads
  after typing. Every line is kept. Only a Node built after this change masks it.
- **Every real-iPhone cleanup presses Home and turns the phone back to portrait** (ADR-0013,
  CFG-004) through the input runner, starting one if none is running. A runner that cannot start
  is skipped with a warning (the cleanup still succeeds); a phone that stays landscape fails the
  cleanup. iPads are left as they are.
- **A build's verdict comes from its tests** (ADR-0061 amended): a build with test cases is
  `failed` if a test's newest attempt failed, `passed` if one passed and none failed (skipped
  and not-run tests say nothing: the sessions decide), `running` while a session runs, instead of from its sessions, so a suite that fails
  a session on purpose is no longer a failed build in the list and its Failed filter. Builds without test cases, and
  every session count, are unchanged; a report-only build now carries its tests' verdict.
- **Manual sessions send no session webhooks** (ADR-0059, amends ADR-0028): a person's take
  control on the dashboard (cookie sign-in or their own key) is now a manual session and queues
  no `session_started`, `session_failed` or `session_stopped`, kept or not. No event or field is
  renamed; test sessions, and take control by the bootstrap key, a service account or open dev
  mode, send them as before.
- **Sessions lists default to test runs** (`origin=test`): `GET /xenon/api/v1/sessions`,
  `/summary`, `/export` and `/sessions/performance-trends` take `origin` (`test`, `manual`,
  `all`); builds and the lab's session counts (`last24h`, `xenon_sessions_running`,
  `xenon_sessions_last_24h`, utilisation's per-device counts) are test runs only. A manual session
  is never passed, failed or running (it is `other`). Existing `Manual control` rows without
  commands are backfilled as kept manual sessions, so they leave the default lists and totals but
  are never deleted. Listed sessions carry `origin`, the CSV export gains an `origin` column (last),
  and live session events carry `origin`.
- **`GET /xenon/api/v1/events` sends an unkept manual session's `session.started` and
  `session.ended` to its creator only**; once kept, what follows reaches everyone allowed.
- **Sessions opened by the Apps page's install dialog are manual sessions** for a person signed
  in: they leave no history and are purged `XENON_MANUAL_SESSION_GRACE_HOURS` after they end
  unless the tester keeps them.
- **Upgrade every Hub sharing a database together**: an older Hub allocating a manual request
  writes an ordinary test row that queues session webhooks, and its lists show unkept manual
  rows.
- **A manual session's end writes no `xenon.session` span** and is not counted in
  `xenon.sessions.ended` (OTLP): it never passed or failed. Its `xenon.session.create` span and
  start count stay, since they record how the request settled.
- **A bare UUID in `appium:app` is now a library app reference** (ADR-0060): it is refused when
  the library does not hold it, or the Hub has no app library, instead of being passed to Appium
  as a file name.
- **A session's app is read in every spelling Appium reads**: `appPackage` / `bundleId` bare or
  prefixed, at the top level or inside `appium:options` or `options` (only `appium:appPackage` and
  `appium:bundleId` at the top level before). Metrics, `appCpu` / `appMemMb` limits, crash filing
  and the app the Node stops at the end now see an app named those ways.
- **Every `/wd/hub` start renews its lease** every 60 s until Appium has the session; a lease lost
  meanwhile ends the create (500 `session not created`).
- **A failed test fails its session** (ADR-0061): a session in which a test's last
  `xenon: endTest` (or `POST /xenon/api/v1/sessions/:id/test-cases/end`) said `failed` ends
  `failed` with reason `test_failed`, unless the test set the session's own verdict
  (`xenon: status` / `setSessionStatus`) or the lease-only `DELETE` names a `result`. A test that
  failed and then passed on a retry in the same session does not fail it. It is filed `UNKNOWN`, and an app
  crash or ANR during it still re-files it. A suite that sends none of this ends as before.
- **Build reads gain `info` and `tests`** (`GET /xenon/api/v1/builds`, `/builds/by-name`): both
  `null` for a build with no information or test cases. `/builds/by-name` now also finds a build
  that has only test cases or information (from a report or `PUT /builds/info`). `GET /builds`
  now also lists them, ordered by their newest test case's start.

### Added

- **Load and soak test tool** (`pnpm --filter @xenon/hub load`, `docs/load-testing.md`): starts
  its own Hub on a throwaway schema with fake Nodes, runs sessions against it and fails on an
  error, a device two clients were told they hold, or anything still held afterwards.
- **`orientation` device setting** (`portrait` or `landscape`, CFG-004, CTRL-007): in
  `POST /xenon/api/v1/sessions/:id/device-config` and `device.configure`, with the Node capability
  `device.orientation` (Android through adb, a real iPhone through the stream's input runner) and
  a Rotate button on the dashboard's device screen. The answer carries
  `orientation {requested, current}`; an iPhone with no running input runner is refused
  `no_runner`.
- **Action effect** (ADR-0062, DBG-027): with the capability `xenon:actionEffect`, the Hub reads
  the page source before and after each click, typing, clear, actions or back command on `/wd/hub`
  and records on the command's timeline entry whether the screen changed (`changed`, `no_effect`,
  `unknown` with a reason), and after typing whether the field held the text. Additive: one
  migration adds four nullable columns to `session_commands` (`effect`, `effect_reason`,
  `typed_check`, `effect_ms`), one capability, two reply headers (`X-Xenon-Effect`,
  `X-Xenon-Typed`) and one field on `GET /xenon/api/v1/sessions/:id/commands` (`effect`); the
  dashboard's timeline shows it. A diagnostic mode that makes each checked action slower, tested
  with `FakeNode` and Postgres only, not yet on a device. A checked command has its `durationMs` (and its span and
  metrics) leave out the check's time, also when it failed and carries no `effect`.

- **Test results on the History page** (INT-016): a build's page shows its commit, branch, pull
  request, repository and CI run, its test counts and a Tests list (verdict per variant, attempts,
  flaky, suite; filter, search, paging); a test expands to its sessions side by side by role, each
  opening the session's timeline at the test's start; earlier attempts with their failure text.
  Timeline entries of kind `test` read as a test's start and end.

- **Test cases and build traceability** (ADR-0061, INT-016): a build knows its commit, branch, pull
  request, repository and CI run (`xenon:buildInfo` on any session, or
  `PUT /xenon/api/v1/builds/info?name=`), and lists its test cases, each attempt with a verdict and
  the sessions it used, side by side by role. A test names itself with `xenon:testCase`,
  `xenon:suite`, `xenon:role`, `xenon:testVariant` at a session's start, or with the scripts
  `xenon: startTest` / `xenon: endTest` during a session (REST
  `POST /xenon/api/v1/sessions/:id/test-cases/start|end`); a JUnit XML or JSON report uploaded to
  `POST /xenon/api/v1/builds/test-results?name=` sets the real verdicts and adds the tests that never
  opened a session (10 MiB, 5000 tests, 30 uploads a minute per organisation per Hub; the same file
  again changes nothing). A test with several variants and none named is left out and named in
  `ambiguous`, the rest stored; a build that ran on more than one platform uploads once per
  platform with `--variant`. Writing a report or build information to a build whose sessions are
  all hidden from the caller (team pools) is 404, as reading it. Reads: `GET /xenon/api/v1/builds/test-cases` and
  `GET /xenon/api/v1/sessions/:id/test-cases`; `xenon_build_report` (MCP) adds test counts and failed
  test ids. Timeline entries of kind `test`; audit actions `build.report` and `build.info`. CLI:
  `xenon builds info [--from-ci]`, `xenon builds report <file>...`, `xenon builds tests`. Migrations
  `20261206100000_test_cases` (three tables, six nullable `Build` columns, no backfill) and
  `20261206200000_test_report_ambiguous` (one column). Not run on a real device (no device I/O
  changed).

- **Name a library app in an Appium session's capabilities** (ADR-0060): `appium:app:
xenon://<app id>`, or the bare id, on `/wd/hub`. The Hub refuses an app the caller cannot see or
  use (`artifacts:read`, not `devices:control`), or one that cannot run where the test asks, before
  a phone is leased; narrows the choice of device to what the build runs on; and sends the phone's
  Node a signed URL, which never reaches Appium, the test, a log or the database. The Node fetches
  and checks the build and gives Appium its local path, which the Hub replaces with the reference
  in every reply. **Needs upgraded Nodes**: a request naming a library app waits for a device whose
  Node lists `automation.app` (a simulator only with `XENON_SIMULATOR_APP_INSTALL=1`). Not in
  `otherApps`, `mobile: installApp` or lease-only sessions. Not yet run on a real device.
- **Read an iPhone's clipboard** from Remote control and
  `GET /xenon/api/v1/sessions/:id/clipboard` (iOS 17.4 or later, on a Node with an iOS runner
  configured; ADR-0029, amended). **The Node now empties such an iPhone's clipboard every time a
  lease starts**, so a read does not return what was there before the lease; if it cannot, that
  lease reads nothing.
- **More of the keyboard, the wheel and paste in Remote control** (Android): arrows, Tab, Escape,
  forward Delete, Home, End and paging keys are sent to the phone (Shift+Tab still leaves the
  screen); the mouse wheel and trackpad scroll it; Ctrl or Cmd+V pastes text of up to 5,000
  characters, emoji and other scripts included. Scrolling and pasting need a Node that lists
  `screen.scroll` and `screen.paste`. A phone that was pasted into has its clipboard overwritten at
  cleanup; an overwrite that fails quarantines it (ADR-0029, amended). A keyboard's own clipboard
  history (Samsung's) is not cleared and still lists what was pasted. Cleanup's new step is
  `clear_pasted_clipboard`.
- **A watched Android screen stays awake**: live views start scrcpy with `keep_active`, which
  changes no phone setting. Recordings do not.

- **Builds pages show less at once** (`packages/hub/web`): a build's page has its own address
  (`#/builds?name=<name>`), so it can be linked, reloaded and left with Back, and the top bar
  names it. Its header is three labelled lines (tests, sessions, what the failures were) and a
  result bar; Tests and Sessions are tabs of one panel, Tests first; the device list and the
  status tabs are filters in the Sessions toolbar; the performance trend is one line until
  opened. A test row shows the test's own words (what follows `#`), its whole id when opened, and
  a variant only when the tests shown did not all run as the same one. The Builds list starts
  with one line of figures (the day chart opens on demand) and drops "Needs attention", which
  repeated the list's first rows; on a phone it shows the build, status and results.

### Fixed

- **Starting and ending sessions could stop answering under a long queue**: `POST` and `DELETE`
  on `/xenon/api/v1/sessions` (and session groups) waited for the queue to go quiet, which it
  never did once serving it once took longer than the 2 s timer that serves it again. A call now
  waits only for the next pass over the queue, a pass takes only what was queued when it began
  (a request arriving during one, of any priority, is served by the next), and ending a session
  waits at most half a second for the queue.
- **Cancelling a waiting session while the queue was serving it**: `DELETE
  /xenon/api/v1/sessions/:id` (or `/session-groups/:id`) answered `404` and left the request
  queued, or, once its device was leased, answered `204` and then recorded the session as
  allocated and later `lease expired`. The request is now cancelled either way, and a lease
  taken for it is given back with no cleanup, as no client ever held it. `/wd/hub` giving up on a
  request (`no_device`) goes the same way. A request cancelled before its Node was told is now
  never sent to it.
- **A session ended just as it was granted stayed `running` in history** until the Hub restarted.
  It is now closed with the result the end gave (migration
  `20261208110000_session_request_end_result`).
- **An iPhone session could run on another WebDriverAgent** (`crates/xenon-node/src/wda.rs`): the
  Node took the first ready `/status` on the phone's port as its own runner, so one left running
  there carried the session even while the phone refused the Node's. A WebDriverAgent or input
  runner is now ready only once its own `xcodebuild` output says it is serving that port, and an
  untrusted developer certificate is named as the reason.
- **A verbose Node log held what the Node carried**: with `RUST_LOG=trace`, every message to the
  Hub was written to the log, the Node's credential, clipboard text and device log lines among
  them; at `debug`, so were an iPhone's messages. `RUST_LOG` now cannot take the WebSocket library
  (`tungstenite`) or the iPhone library (`idevice`) below `info`. Delete logs from a
  Node that ran verbose; if others could read them, enroll that Node again.

- **An AI agent could start a phone session but not drive it** (ADR-0030): appium-mcp's WebDriver
  library sends the URL's credential with the create only, so finds, screenshots and the session
  delete were refused 401. A create made with `xenon_session_capabilities`' token now answers
  `appium:directConnect*`, an address of that session's own that later commands use. A proxy that
  logs request paths will log it; it works for that one session while it runs. Behind a proxy, set
  `XENON_PUBLIC_URL` to the address agents connect to.

- **Remote control's tools were cut off on a 1024 px window**: with the device list open, the
  Tools column was 38 px wide. Below 1280 px the list is now 200 px, the screen's area may narrow
  to 300 px and the tools ask for 240 px; from 1280 px nothing changes. The inspector keeps its
  widths, so opening the list by hand while inspecting below 1280 px still narrows it.

- **A landscape screen overflowed Remote control** (`packages/hub/web/src/stageFit.ts`): from
  1024 px up the stage took its width from the picture as already laid out, so a landscape stream
  grew past its panel, cutting the picture off and pushing the tools out of view. The stage now
  takes its width from the picture's own shape and the stage's height, narrows when the row has
  less room, and the screen keeps its shape at every width.

- **Stale scrcpy port forwards were never removed** (`crates/xenon-node/src/scrcpy.rs`,
  `cleanup.rs`, ADR-0013): lease cleanup kept every `localabstract:scrcpy*` forward, and a
  forward whose guard died with the Node (a service manager ending the whole group) held its
  host port until adb restarted. Cleanup now keeps only the scrcpy forwards the Node holds open,
  and the Node removes at start the forwards an earlier run wrote down in
  `<state>.scrcpy-forwards` and adb still holds exactly; it never removes one it did not write.
- **Android recordings filled their size limit in minutes** (`crates/xenon-node/src/recording.rs`,
  `packages/hub/src/session/recordingConfig.ts`, ADR-0018): the recorder's scrcpy server ran at
  scrcpy's default 8 Mbps, so a busy screen reached the default 1 GiB in under 15 minutes and the
  recording stopped early. It now runs at `XENON_RECORDING_BIT_RATE` (default 2 Mbps), sent as
  `recording.bit_rate`; a Node given none (an older Hub) uses 2 Mbps too. A Hub that raised
  `XENON_RECORDING_MAX_SIZE` should raise the bit rate with it. Live viewing is unchanged. iPhone recordings are unchanged: they join the lease's held capture.

- **Android screens: silent start failures, stale size after a rotation, corrupt late joins**
  (`crates/xenon-node/src/scrcpy.rs`, `stream.rs`, `packages/hub/src/stream/`): scrcpy-server's
  warnings and errors now reach the Node's log; a refused capture or encoder that cannot be
  configured fails the start saying so; a server that never becomes ready fails within 20 s (it
  could outlast the Hub's 45 s open timeout); a stalled control socket ends the stream instead of
  stopping its frames. The Node sends `stream.meta` again after a rotation, so a late viewer is
  told the size it decodes. A frame group that outgrows the Hub's cache no longer hands a late
  viewer its start followed by live frames with a hole; the viewer waits for a keyframe, which
  the Hub asks a Node listing `stream.keyframe` for (new media-channel message, scrcpy
  `RESET_VIDEO`).

- **A viewer closing during an iPhone's cleanup re-enumerated the phone under it**
  (`crates/xenon-node/src/ios_hold.rs`, `hub.rs`, ADR-0006): the lease's held capture closed right
  after Appium stopped, before the cleanup's work, so a viewer still watching then became the
  phone's last capture and its close cut that work. The held capture now stays open through the
  cleanup's work and closes after it; the session's crash reports are still read before that work,
  and the phone settles before the cleanup is answered. Discovery no longer reports an iPhone as
  unplugged while the Node expects it to re-enumerate (a capture closing or opening), which had
  let a cleanup succeed on a phone the Hub showed as disconnected.

- **Live screens blamed the browser over plain HTTP** (`packages/hub/web/src/liveVideo.ts`):
  browsers offer WebCodecs only on HTTPS or `localhost`, so Remote control, Live devices and share
  links opened at the Hub's network address over HTTP showed "use a current Chrome, Edge or
  Safari" in a current Chrome. They now say the page needs HTTPS or `localhost` and name the
  `localhost` address to use. A Copy button that fails on such a page says so too. The single-Mac
  deployment guide lists all three (live screens, app uploads, Copy).

- **An iPhone WebDriverAgent start's log was overwritten by the next start**
  (`crates/xenon-node/src/wda.rs`): every start on a phone wrote the same
  `xenon-wda-<udid>.log`, so a failed start's log, which the error names, was gone once the
  next session began. Each start now writes its own log (`xenon-wda-<udid>-<time>.log` in the
  temp directory), and a phone keeps its newest 10 (older ones at most 64 MiB together),
  oldest by modification time. The single log of earlier builds is removed.

- **iPhone WebDriverAgent starts failing now and then** (`crates/xenon-node/src/wda.rs`): the Node
  picked a port free on its host and asked the runner to listen on the same number on the phone.
  Both pick from the same ephemeral range, so the port was sometimes already taken on the phone and
  WebDriverAgent aborted ("Unable to start web server on port"), failing the session with
  "xcodebuild exited before WebDriverAgent was ready" (2 of 12 starts in one acceptance run). The
  runner now listens on WebDriverAgent's own 8100 (MJPEG 9100) on the phone, or 8101 and 8102 if
  another WebDriverAgent left on the phone holds it; only the host side of the `iproxy` forward is
  picked per session. The input runner likewise always listens on 8200 on the phone;
  `XENON_IOS_INPUT_PORT_BASE` now sets host ports only.

- **iPhone crash reports lost and session starts failing after the held capture**
  (`crates/xenon-node/src/evidence.rs`, `hub.rs`): a session's crash-report read runs a few seconds
  after it ends and took long enough to overlap the next lease, whose held capture re-enumerates
  the phone at its open and close. The read was cut ("crash report service: bad device"), and its
  retry overlapped the next session's WebDriverAgent start, which then failed ("xcodebuild exited
  before WebDriverAgent was ready", three times in two acceptance runs). Cleanup now waits for the
  ended session's crash-report read (30 s at most) before it closes the held capture.

- **A viewer or recording cut a running iPhone session** (`crates/xenon-node/src/ios_hold.rs`,
  ADR-0006): opening an iPhone's first screen capture, or closing its last, re-enumerates the phone
  on usbmuxd, so someone opening its live screen, or a recording started or stopped mid-session,
  failed the session's command in flight ("socket hang up"). The Node now holds a small capture
  for every real-iPhone lease, from the grant, before WebDriverAgent starts, until cleanup, after
  Appium stops; viewers and recordings open theirs beside it, which changes nothing. Every iPhone
  lease now waits a few seconds at its grant and about 10 s more at cleanup, and the capture
  helper runs throughout. `XENON_IOS_HOLD_CAPTURE=0` turns it off. Viewer streams also hold the
  re-enumeration gate when theirs is the phone's first or last capture.

- **Node lease book after a failed save, and commands re-sent while running**
  (`crates/xenon-node/src/leases.rs`, `hub.rs`): a `lease.grant` whose fencing token could not
  be written to the state file was refused `node_storage_error` but stayed the device's current
  lease in memory, so Appium and app commands of a lease the Hub thought refused were let through;
  the Hub's retry of that grant changed no token, skipped the save and was acknowledged without
  the token on disk. The device's current lease is now put back when the save fails, and the next
  fenced command saves again. A command re-sent with the same `command_id` while its first run was
  still going (a `device.cleanup` retried after a reconnect) ran a second time, since results were
  remembered only at the end; it is now acknowledged and answered with the first run's result.

- **Hub image kept fixed Debian advisories** (`docker/hub.Dockerfile`, `.github/workflows/`): the
  image's `apt-get upgrade` layer came from the CI build cache, so a Debian security fix published
  after the cache was written never reached the scanned or published image (libtiff, CVE-2026-12912
  and CVE-2026-52490). CI now passes the day as `APT_REFRESH`, which rebuilds that layer at least
  daily.

- **Appium session going live after its device was cleaned** (`crates/xenon-node/src/automation.rs`,
  ADR-0013): a cleanup, a disconnect or an `automation.stop` stopped only sessions already running,
  so an `automation.start` still launching Appium finished afterwards and opened its tunnel under
  an ended lease, during or after the cleanup. A start now registers itself while it launches; a
  stop of its device or tunnel tells it to give up, and it stops its own Appium. Before going live
  it checks again, under the same lock as the stops, that it was not stopped and that its lease is
  still current (else `lease_not_current`). A second start with a `tunnel_id` in use is refused
  `invalid_params` instead of replacing the first session's entry, which killed the first
  Appium's tree without the rest of its teardown and left its tunnel task running.

- **Dashboard state fixes** (`packages/hub/web`): the live inspector lets go of a session in one
  place (tree, pick, checks, recording and vision results are cleared whichever way it ended), refuses
  a second start or attach while one exists or is starting, and drops a read that lands after the
  session ended or changed; the Live devices recorder shows a "Finishing" state between Stop and the
  finished video, refuses a second start, and starts its timer only once the recorder has started;
  the device log panel forgets its pause and held lines when the session changes; a share-link page
  forgets a refusal when the link changes and "Reconnect now" clears it; Remote control resets its
  reconnect back-off only after a stream has stayed up for 10 s, and clears an old error message when
  the picture returns.

- **A session ended as passed could be filed as failed** (`LeasedSessionService.end`): ending a
  session released its lease and only then marked its request ended, in a separate step. A poll of
  the session (`GET /xenon/api/v1/sessions/:id`) landing in between saw an allocated request with no lease, closed it as `lease expired` and filed the
  session failed; the client's own result then changed nothing. The request is now marked ended
  before the lease is released. A Hub that stops between the two leaves the lease to run out.

- **A Node marked offline by the Hub it had just left** (`NodeGateway`, `DeviceRegistry`): with
  several Hubs, a Node that reconnected to another Hub before the first noticed its old socket
  close was then marked OFFLINE and its devices DISCONNECTED by that late close; it was dropped at
  its next heartbeat and reconnected, every time. A close now marks the Node down only while its
  row still holds the heartbeat this Hub last wrote, and the Node and its devices change in one
  transaction. A Node that really left is still caught by the silent-Node sweep.

- **`xenon sessions wait` and `sessions start --wait` and signals** (`packages/cli`): Ctrl-C
  (exit 130) or SIGTERM (143) during a wait now cancels the queued request instead of leaving it in
  the Hub's queue; a retry after a failed poll no longer runs past the deadline; a cancel that
  finds the request already settled (404, for example timed out by the Hub) reports that outcome
  instead of failing, as does a failed read-back after the cancel (exit 4 with a note); one granted
  in the race is ended, since nobody is waiting for it. Ctrl-C outside a wait still stops a command
  at once.
- **iPhone quarantined after a recorded session** (`crates/xenon-node/src/cleanup.rs`, ADR-0013):
  on a real run the iPhone took a new USB device id as a screen recording stopped, and the
  cleanup's app listing, started at that moment, hung until its 30 s timeout. The Node then fell back to
  `ideviceinstaller -l`, which a current `ideviceinstaller` refuses, and reported only that usage
  error. The cleanup's first listing (not the one verifying uninstalls) is now tried once more
  after 5 s when it times out or finds no device
  ("No device found", lockdown or the installation proxy not answering), and the flag forms
  (`-l`, `-U`, `-l -o xml`) are used only when `ideviceinstaller` answers the subcommand with usage
  text (a version before 1.1.2); a failure of both forms names both.
- **Recorded iPhone sessions failing around the screen capture** (ADR-0006, ADR-0018): starting an
  iPhone's screen capture makes macOS re-enumerate the phone on usbmuxd once, and stopping it twice
  more up to about 10 s later; every connection to the phone in those gaps was cut, so a recorded
  session's WebDriverAgent ("Could not find the expected device", ECONNRESET), `app.install`
  ("Mux error"), CPU sampling and crash reports failed, in the recorded session and the one after
  it. The capture was launched at the grant but not waited for, so WebDriverAgent started just
  before the first re-enumeration. The Node now holds a per-device gate for a real iPhone from the
  capture's launch until usbmuxd lists the phone under its new id, steady, with lockdown answering,
  and again after the capture ends until both later re-enumerations are over (15 s at most); session
  starts, app commands, `device.configure`, cleanup, the grant's app baseline and the crash report
  read wait for it, and a crash report read cut by a re-enumeration (not any other error) is read
  once more. No hold is taken when a viewer's capture of the phone is already running, and a take
  abandoned by a timeout is guarded as after a stop. A recorded iPhone session starts up to about
  8 s later. Not covered: a capture started or stopped mid-session (`recording.start` /
  `recording.stop`, now logged as a warning on a real iPhone with a session running) or a viewer
  stream opened or closed under a session can still cut its open connections.
- **Android sessions on a macOS Node service** (`scripts/install-node.sh`): the launchd service had
  neither `ANDROID_HOME` nor `JAVA_HOME`, so every Android `/wd/hub` session failed with "Neither
  ANDROID*HOME nor ANDROID_SDK_ROOT environment variable was exported". The installer now captures
  `ANDROID_HOME`, `ANDROID_SDK_ROOT` and `JAVA_HOME` from the installing shell into the service
  wrapper, like `PATH`, and `--env` accepts those three keys (winning over the capture); every
  other non-`XENON*\*`key is still refused.`--dry-run` shows the values. Re-run the installer
  from a shell that has them to fix an existing install.

### Added

- **Manual sessions are kept only when the tester keeps them** (CTRL-017, ADR-0059):
  `POST /xenon/api/v1/sessions` takes `manual: true` (a person, one device, lease-only; anything
  else is `400 manual_not_allowed`, as is `manual` on session groups and SDK leases). An unkept
  manual session is in no list, summary, build, lab count or other person's live activity and is
  purged with everything filed under it `XENON_MANUAL_SESSION_GRACE_HOURS` (0 to 168, default 24)
  after it ends, by `ManualSessionSweeper` on every Hub (legal hold respected, one
  `session.manual_purge` audit record per organisation per run). Its creator keeps it with
  `POST /sessions/:id/keep` (audited `session.keep`; anyone else `403 not_session_creator`) or by
  taking a screenshot, starting a recording or adding a mark or bookmark; from anyone else those
  are `409 manual_not_kept` and store nothing, and the Hub refuses Node uploads for it with the
  same code. `GET /sessions/recent-manual` lists the caller's own unkept sessions with `purgeAt`
  and `graceHours`. The audit log and the lease remain the record of who held the device.
  Dashboard: a "Not kept" line and Keep on Remote control, an Origin filter and "Recent manual
  sessions" on Sessions; manual rows read "Ended", never passed or failed, as
  `xenon_session_report` does (`origin: manual`, `status` only `running` or `ended`). Sessions from the Apps
  page's install dialog are manual too.
- **Run reports for agents over MCP** (INT-018, ADR-0030): `xenon_build_report`
  answers how a suite run went, by its exact `xenon:build` name, and `xenon_session_report`
  answers one session's failure, last commands, crashes and ANRs, heals and
  artifact ids. Both need `artifacts:read`, read as the caller (team pools included), are bounded and give no URL or
  capabilities. Agents signing in with OAuth may now be granted `artifacts:read` (ADR-0045
  amended), still only what their person's role holds, and a client that asks for no scope is
  offered it with the others. Existing grants do not gain it: the agent signs in again.
  A breached `xenon: assertPerformance` and a refused recording, network profile, airplane mode
  or network capture script now carry the `status`
  and `error` the test was answered on the session's timeline (`/commands`, bug reports, and
  `xenon sessions commands --failed`).
- **App crashes and ANRs of an Appium session** (XEN-137, DBG-007, DBG-008, ADR-0058): the Node
  reads Android's logcat live for Java and native crashes and ANRs, and an iPhone's new crash
  reports (`bug_type` 309 and 109; a watchdog kill is an ANR) at the session's end, and reports
  each as `session.crash` (new, optional; only when `automation.start` carries `evidence.crashes`,
  at most 50 per session). The Hub stores them in `session_crashes`, accepted from the device's
  own Node until 15 minutes after the lease ends, and serves them at
  `GET /xenon/api/v1/sessions/:id/crashes` (`artifacts:read`) and as `crashes.json` in the bug
  report. A failed session whose own app crashed is filed under `APP_CRASH`, one whose app did not
  respond under the new `APP_NOT_RESPONDING` category, unless a Hub end reason already names the
  cause; a late iPhone report re-files it. The session page has a Crashes section above the
  device log.
- **Reservation calendar** (XEN-132, SCH-011, ADR-0057): book a named device for a slot up to 14
  days ahead (15 minutes to 8 hours, at most 10 upcoming per person) at `/xenon/api/v1/bookings`,
  and see who has booked what on the Reservations page's Calendar view; the Devices page's reserve
  dialog has "Later...". From `XENON_BOOKING_QUIET_MINUTES` (15) before a slot no session, group
  or SDK lease is granted the device, and reservations cannot reach into it; running tests are never
  ended. A sweep (30 s) turns the booking into the booker's reservation at the start, or marks it
  `delayed` with a reason (`in_use`, `offline`, `maintenance`, `quarantined`, `team_limit`,
  `not_allowed`) and `missed` at its end. Audited `booking.*`, live events `booking.*`, webhooks
  `booking_started`, `booking_delayed`, `booking_missed`; devices carry `nextBooking`. Migration adds
  `device_bookings`.
- **Fair scheduling across teams** (XEN-132, SCH-013, ADR-0056): at one priority the queue no
  longer lets a team's burst pass another team's request. Each request waits one second behind the
  last waiting request of its own team and priority (`session_requests.fair_at`), and the queue
  serves by priority, then that place, then arrival; `position`, the devices and team capacity a
  waiting group holds, and the order devices are granted in all use it. A waiting session or group
  whose team holds all the devices it may answers `waitingFor: "team_limit"`. Migration adds
  `fair_at` and `waiting_for`.
- **Screen-lock PIN on Android devices** (XEN-135, CFG-015, ADR-0055): `screenLock: { pin }` (4
  to 16 digits) on `POST /xenon/api/v1/sessions/:id/device-config` sets a PIN on a device with no
  lock (capability `device.screen_lock`, Android 8+), and `null` removes it; cleanup removes it
  first and quarantines a device it cannot unlock. A lock the lab did not set is never touched
  (`409 device_busy`). The PIN is not logged, audited or answered. Protocol: `device.configure`
  `screen_lock`. Run on an Android 13 emulator and a Galaxy S9 (Android 10).
- **Emulator-only Appium scripts refused on real Android phones** (ADR-0055): `mobile: fingerprint`,
  `injectEmulatorCameraImage`, `sendSms`, `gsmCall`, `gsmSignal`, `gsmVoice`, `powerAc`,
  `powerCapacity`, `networkSpeed`, `sensorSet` and `execEmuConsoleCommand` answer
  `unsupported operation` from the Hub instead of Appium's "emulator unexpectedly disconnected".
- **An iPhone session's crash reports** (DBG-006, ADR-0026): the crash reports a real iPhone writes
  between the start and end of an Appium session are stored as `device_log` artifacts of the
  session, next to its syslog, and appear in its bug report; the dashboard labels them crash
  reports. The Node reads only the new files over lockdown (`com.apple.crashreportcopymobile`),
  keeps nothing after the session's end and removes nothing from the phone. Follows
  `xenon:deviceLogs`. Measured on an iPhone 17 Pro Max: a deliberate crash of Settings was stored
  within a minute of the session's end.
- **UDP packet loss on real Android phones** (XEN-133, CFG-007, ADR-0049): `xenon:packetLoss`, a
  percent above 0 and at most 50, beside `xenon:networkProfile` `4G`, `3G` or `Edge`, and
  `packetLoss` in `xenon: setNetworkProfile` (left out, a shaping profile keeps the session's loss;
  `Normal` and `Offline` end it). The agent's VPN drops UDP datagrams each way (DNS, QUIC, WebRTC);
  TCP is never dropped. `getNetworkProfile` answers `packetLoss: {percent, protocol: "udp"}` from
  what the agent reports running, or `packetLossNotApplied` with a reason (`console` on an
  emulator's console, `ios`, `proxied`, `node` for an older Node). Protocol: `device.network`
  `loss_ppm`, `automation.start` `network_loss_ppm`, answers `loss_ppm` / `loss_not_applied`, sent
  only to Nodes that list `network.loss`. Measured on a Galaxy S9: 5 % lost 4.05–5.5 % each way,
  20 % lost 17.3–20.4 %, TCP fetches never failed.
- **Retention and the artifact lifecycle** (XEN-067, SEC-007, ART-006, ART-007, ADR-0051): each
  organisation sets how many days its screenshots, recordings, device logs, network captures and
  other session files are kept (`GET|PUT /xenon/api/v1/retention`, new permission
  `retention:manage` for org admins, the dashboard's Data retention page in the account menu);
  without a value the Hub's `XENON_ARTIFACT_RETENTION_DAYS` or
  `XENON_ARTIFACT_RETENTION_<KIND>_DAYS` applies. 0 keeps forever and is the default, so upgrading
  deletes nothing. `expires_at` is set when an artifact is stored, and a change restamps what is
  already stored. A sweep on every Hub (every 10 minutes, `FOR UPDATE SKIP LOCKED`) deletes
  expired objects and then their rows, marks uploads abandoned an hour after their last URL
  expired, removes failed rows after seven days, and audits one `artifact.retention_purge` count
  per organisation. App-library builds never expire by age, and a row an app-library entry
  references is never deleted. An organisation may keep its audit trail longer than
  `XENON_AUDIT_RETENTION_DAYS`, never shorter, and a legal hold stops all deletion of its
  artifacts and audit records until lifted (`retention.settings_update`). Migration
  `20261201100000_retention_settings`.
- **Backup and restore** (XEN-072, OPS-005, OPS-006, SEC-018, ADR-0050):
  `scripts/backup/xenon-backup.sh` takes a verified custom-format `pg_dump` of the Hub database
  through its Postgres container (or the host's client tools), with a checksum, metadata, pruning
  that never drops the newest dumps, an optional S3 copy and a Prometheus textfile metric for a
  stale-backup alert. `scripts/backup/xenon-restore.sh` restores a dump whole into an empty
  database, then `after-restore.sql` moves every lease's fencing token and the token sequence
  forward (without it Nodes would refuse the restored Hub's leases and cleanups as stale) and
  marks every device as owing a cleanup, since any may have been used after the dump. The Hub's
  cleanup sweep now moves a free or reserved device that owes a cleanup into `CLEANUP`
  (`CLEANUP_REQUIRED` may now leave `RESERVED`; history cause `cleanup.owed`).
  `docs/backup-and-restore.md` is the runbook (RPO 1 hour for the database, RTO about an hour),
  including the bucket copy, the secrets to keep, and replaying revocations made after the dump. `scripts/backup/restore-drill.sh` runs in CI: backup, restore
  into a fresh Postgres, and a production Hub started on the result. The enterprise guide's
  secrets table now says `XENON_SECRETS_KEY` also seals SSO client secrets.
- **Two-step sign-in** (IAM-009, XEN-061, ADR-0052): local password accounts can turn on an
  authenticator app (TOTP) with ten single-use recovery codes, from Account → Two-step sign-in.
  A right password is then followed by a second step (`POST /xenon/api/v1/auth/login/mfa`; the
  login answers `{ mfa: { challenge, kind } }` instead of a session, also after accepting an
  invitation). Org admins can require it (`PUT /xenon/api/v1/security/settings`, new permission
  `security:manage`, Organisation → Sign-in rules), break-glass accounts included: people without
  one set it up at their next sign-in, and live password sessions that passed none end at once.
  Admins reset a member's factor (`DELETE /xenon/api/v1/members/:userId/mfa`), and
  `xenon-hub admin reset-mfa --email` does it from the CLI. Needs `XENON_SECRETS_KEY`. SSO
  sign-ins keep their identity provider's MFA; API keys are unaffected.
- **IP allowlists** (IAM-014, XEN-150, ADR-0053): an organisation's admins can limit where its
  credentials work (`ipAllowlist`, `ipAllowlistEnabled` on `PUT /xenon/api/v1/security/settings`,
  Organisation → Sign-in rules): sign-in sessions, API keys, `/wd/hub`, `/xenon/mcp`, agents,
  stream tokens and share links, from IPv4 or IPv6 CIDRs, with `X-Forwarded-For` believed only
  under `XENON_TRUST_PROXY`. Other addresses get 403 `ip_not_allowed`; live connections end at
  their next re-check. A list that would cut off the admin saving it is refused; only the
  bootstrap key is exempt, and `xenon-hub admin ip-allowlist-off --org <id>` turns a list off.
- **Single sign-on with any OpenID Connect provider** (IAM-006, XEN-061, ADR-0054): besides
  Microsoft Entra, an organisation can sign in with Okta, Ping, Auth0, Keycloak or another
  provider by its issuer (`provider: oidc`, `issuer`, `rolesClaim`, `displayName` on
  `PUT /xenon/api/v1/auth/sso/config`). Roles come only from the configured claim through the role
  map, people are keyed on issuer and subject, and the discovery, token and key fetches go through
  the webhook address guard; a provider on a private network needs `XENON_SSO_ALLOW_PRIVATE=1`.
  The sign-in button names the provider. SAML (IAM-007) stays open: Google Workspace and
  SAML-only IdPs still cannot sign in.

### Changed

- **Node.js 20.9 or later** for the Hub and the TypeScript packages (root `engines`): `sharp`
  0.35 (screenshots, vision, recording burn-in) and `nodemailer` 10 (invitation and reset email)
  need it.
- **The Hub image runs Node 22** (`node:22-slim`, was `node:20-slim`) and applies Debian's
  security updates when it is built. Node 20 reached end of life and its image no longer
  receives OS fixes. The image no longer ships pnpm.
- A command-timeline entry whose screenshot the sweep deleted answers `screenshotArtifactId: null`
  instead of an id that no longer resolves.

### Fixed

- **The Hub image from a working checkout** (XEN-187, ADR-0048): `docker compose build` and
  `docker/smoke-test.sh` failed in a checkout with `node_modules` (`Cannot find module 'sharp'`):
  the build context carried the checkout's modules over the image's own. The Hub image now has its
  own ignore file (`docker/hub.Dockerfile.dockerignore`), which sends only the workspace manifests,
  `packages/core` and `packages/hub`, and no `.env` file. Its `xenon` user has a home directory,
  so fontconfig keeps a cache instead of logging an error on every mark label. CI's Docker job now
  burns a mark and a label into a clip inside the Hub image of every PR that builds it (`docker/check-hub-burn-in.cjs`),
  so an image that cannot burn fails the PR instead of answering 501.
- **On-demand recording on an iPhone** (XEN-187, ADR-0048): `recording.start` (and so
  `xenon: startRecording`, `POST .../recording/start` and the MCP tool) now answers once the capture
  runs, not before. An iPhone's capture takes seconds to come up, and a stop in that time ended
  the take with nothing recorded while every answer said otherwise. A first iPhone start now
  takes about 6 s. A capture that does not start within 25 s is refused `capture_failed` (502).
- **Burned-in recordings keep their timing** (ADR-0048): a part that ends on a still screen came
  out seconds short (4.29 s as 1.1 s), and marks that change after a part's last frame added
  frames past its end (0.3 s as 13 s). Every frame now keeps its moment and the copy ends where
  the part does. The Hub runs one more ffmpeg pass per burn, a stream copy.
- **A network profile asked for at session start now shapes the app from its first connection**
  (XEN-133, ADR-0049 amended): on a real Android phone the Hub applied `xenon:networkProfile`
  only after Appium had launched the app, so whatever the app did as it started (Chrome's
  reloaded tab, a login, a first sync) ran at full speed, and a connection open when the VPN came
  up was cut. `automation.start` now carries the profile to a Node that lists
  `automation.network_profile`, which applies it before Appium starts. Sessions that install the
  app during the create (`app`, `otherApps` or `fullReset`, in any spelling), older Nodes and
  iPhones keep the old path. A session's VPN is also taken down before the Node answers its stop, so the next
  session under an SDK lease can no longer lose its VPN to the previous session's teardown.

### Security

- **Dependency and image scanning in CI** (XEN-157, SEC-013, `docs/security-supply-chain.md`):
  `.github/workflows/supply-chain.yml` fails a pull request, a push to `main` or the daily run
  on a HIGH or CRITICAL finding in `pnpm-lock.yaml` or `Cargo.lock` (Trivy), in the Rust
  workspace's advisories, licences and sources (`cargo deny`, `deny.toml`), or with a fix
  available in the Hub image (Trivy). Accepted findings live in `.trivyignore.yaml` and
  `deny.toml`, each with a reason and an expiry date that CI enforces. Every action in
  `.github/workflows/` is pinned by commit SHA; Renovate now pins action and base-image digests,
  raises vulnerability fixes at any time, and no longer auto-merges action updates.
- **SBOMs and build provenance on every release** (XEN-157, SEC-014): CycloneDX SBOMs for each
  Node archive's `xenon-node` (`xenon-node-<platform>.cdx.json`, from the lockfile for its
  targets) and for the Hub and Node images per platform (`xenon-<image>-image-linux-<arch>.cdx.json`),
  attached to the GitHub release; signed SLSA provenance for the archives, SBOMs, Android agent
  APKs and pushed images (`gh attestation verify`). `SHA256SUMS` is unchanged.
- **Dependencies cleared of known HIGH and CRITICAL advisories** found by the first scan:
  `nodemailer` 7.0.13 → 10.6.2, `sharp` 0.34 → 0.35, `@xmldom/xmldom` 0.8.15, `ws` 8.23, and
  same-major `pnpm.overrides` for transitive packages (`protobufjs`, `@grpc/grpc-js`,
  `fast-uri`, `body-parser`, `proxy-addr`, `brace-expansion`, ...). Three remain triaged until
  2027-03-01, each needing a major upgrade of its own: the OpenTelemetry Jaeger propagator, zod 3
  and Vite's dev server.
- **`cross-spawn` CVE-2026-137199** (critical, command injection on Windows): the lockfile takes
  7.1.2 through a same-major `pnpm.overrides` entry, and the Hub image no longer ships npm or npx,
  whose own copy of the package no lockfile here can patch. The entrypoint and the image build
  call Prisma's binary directly; nothing in the image ran npm after the install step.

## 0.3.0 (2026-11-30)

### Added

- **On-phone network shaping** (CFG-006, CFG-007, XEN-133, ADR-0049): `4G`, `3G` and `Edge` now
  shape a real Android phone's app traffic (Android 10 or later, over USB), not only an
  emulator's: the Android agent hosts a VPN for the session's `appium:appPackage` whose Rust
  engine (`crates/xenon-shaper`, smoltcp 0.14) terminates TCP and relays UDP over the phone's own
  network, adding the profile's latency and rate. `getNetworkProfile` and the device.network
  answer gain `via` (`console`, `vpn`); when the VPN cannot be had the answer says why
  (`no_app_package`, `vpn_present`, `proxied`, ...) and commands are only delayed. The Node
  installs the agent on first use and stops the VPN at the session's end and at cleanup.
  Building the agent now needs `cargo-ndk`, NDK 27.1 and the Rust Android targets, or
  `-PxenonShaper=none`.
- **The Android agent ships with the Node** (XEN-133, ADR-0021 amended): every Node release
  archive carries the agent's two APKs under `android-agent/`, built once per release (also
  attached as `xenon-android-agent.apk` and `xenon-android-agent-test.apk`, in `SHA256SUMS`).
  `install-node.sh` installs them to `~/.xenon/android-agent` (macOS) or
  `/usr/local/share/xenon/android-agent` (Linux) and sets `XENON_ANDROID_AGENT`, so a released
  Node shapes real phones; `--android-agent DIR` does the same for a `--binary` install. Releases
  sign the agent with the `ANDROID_AGENT_KEYSTORE` secret when it is set; without it each release
  has its own key, and the Node uninstalls the older agent from a phone before installing the
  new one. `scripts/package-node.sh` now needs the APKs (`XENON_ANDROID_AGENT_APKS`, or `none`).
- **OAuth sign-in for agents on `/xenon/mcp`** (XEN-185, INT-018, ADR-0045): MCP clients sign in
  without an API key. A 401 names the protected-resource metadata (RFC 9728); the Hub publishes
  its authorization-server metadata (RFC 8414), takes dynamic client registration (RFC 7591, https
  or loopback redirect URIs only), and asks for consent on the dashboard
  (`#/oauth/consent/<id>`). PKCE S256, single-use codes, `xoa_` access tokens good only on
  `/xenon/mcp`, rotating `xor_` refresh tokens (reuse revokes the sign-in). An agent gets the
  person's role, read on every call, within the scopes they allowed (`devices:read`,
  `reservations:own`, `sessions:create`). Account lists and signs out agent sign-ins; signing one
  out ends its tokens, its WebDriver URLs and the devices it leased. New routes under
  `/xenon/api/v1/oauth`, new settings `XENON_MCP_REFRESH_IDLE_DAYS` (30) and
  `XENON_MCP_REFRESH_MAX_DAYS` (90), and a migration (`oauth_*` tables, `sdk_leases.grant_id`).

- **Inspector attached to a running test** (AUT-005, ADR-0042 amended): "Inspect (read only)" on
  a running session opens the live inspector on the test's device without stopping the test. It
  reads the test's element tree and window and checks locators through
  `GET|POST /xenon/api/v1/sessions/:id/inspect/source|window|find`, on the test's own Appium
  session with `evidence: false`; nothing is written to the test's timeline, its lease is not
  renewed, and nothing acts on the device. For the session's creator or an admin with
  `devices:control`; audited as `session.inspector_attach`; one read per session at a time and
  1 source, 1 window, 4 finds a second per viewer.

- **Performance thresholds** (PERF-011, ADR-0035): `xenon:performanceThresholds` sets limits on
  `appCpu`, `appMemMb`, `deviceCpu` and `deviceMemMb` (`max`, `avg` or `p95` over the session). A
  session over its limits is flagged (`performance` on each session, `overLimit` counts and filter
  in session history and builds); its result is never changed. `xenon: assertPerformance` fails a
  test while it runs. App limits need `appium:appPackage` or `appium:bundleId`.

- **Performance trends** (PERF-012): `GET /xenon/api/v1/sessions/performance-trends`, per day or
  per build, for one app and platform, drawn on the Sessions page and each build's page.

- **iOS app CPU and memory**: a session that names `appium:bundleId` records that app's CPU and
  footprint beside the iPhone's CPU. The Node gets the optional `metrics.app_bundle_id`; an older
  Node ignores it.

- The sessions CSV export has a new last column, `performance`.

- **iOS simulator locale** (XEN-188, ADR-0039): simulators now list `device.locale`. The Node
  writes the language and region through `simctl` and restarts the simulator's home screen (5 to
  10 s). It answers `device_busy` (409) while an Appium session runs on the simulator.

- Cleanup puts back a simulator's locale as well as its appearance. Both are recorded at the grant
  and kept in the Node's settings file, so a Node restart no longer loses them. The appearance used
  to be held in memory only.

- Cleanup's removal of apps a session installed on a simulator is now verified live, by an opt-in
  test (`XENON_TEST_SIMULATOR`).

- A grant now boots a shut-down simulator to record its settings, without holding the device.
  Appium session starts, app commands and cleanup wait for that recording, for at most 160 s.

- After a cold boot, a simulator's apps are listed only once its user apps show, for at most
  60 s. Before, a list taken too early could be empty, and cleanup then removed apps that had been
  there before the lease.

- `device.locale` on a simulator also counts a session that is still starting as busy.

- **App-library builds on iOS simulators** (XEN-188, ADR-0039): upload a simulator `.app` zipped
  with `ditto -c -k --keepParent` (a `.zip`, also from the dashboard and `xenon apps upload`).
  Apps now carry `buildTarget` (`device` or `simulator`), read from the file. Simulators list
  `app.install` only on a Node with `XENON_SIMULATOR_APP_INSTALL=1` (a simulator app runs as the
  Node's macOS user). The Node checks the archive and unpacks it itself, then runs `simctl install`.
  Farm app ids are refused `protected_app` (403), and on a simulator an app it had before the lease
  `baseline_app` (409); with no baseline recorded, `baseline_unknown` (409). On a simulator
  without the opt-in the Hub refuses `app` and `otherApps` in any spelling (prefixed or not, or inside
  `appium:options`) and `mobile: installApp`.
  Installing a simulator build on an iPhone, or an IPA on a simulator, is refused with 409
  `wrong_target`. The Apps page labels simulator builds and offers each build only on matching
  devices. Migration `20261130010000_library_app_build_target` adds `library_apps.build_target`.

- **Team device limits** (SCH-012, XEN-132, ADR-0046): `maxDevices` on
  `POST|PATCH /xenon/api/v1/teams[/:id]` caps how many devices a team holds at once, counting
  sessions, reservations and SDK leases charged to it (a device once); teams answer `maxDevices`
  and `inUse`. A session over the limit waits in the queue, passed by; an SDK lease that will not
  wait and a reservation are refused with 409 `quota_exceeded`; a request that could be charged
  to several of the caller's teams, one with a limit, must name one with `xenon:team`, or `team`
  on a reservation, an SDK lease or the MCP `xenon_acquire_device` (400 `team_required`). A
  group waiting on its team's limit keeps that capacity against later requests of the team. The Organisation page's Teams panel sets the limit and shows what is in use.
  Migrations `20261129220000_team_device_limits` and `20261129230000_team_quota_holds` add
  `teams.max_devices`, `device_leases.team_id` and `session_requests.held_team_id`; leases granted before it are not counted.

- **Spans on lease-only sessions** (OPS-003, XEN-188, ADR-0040): `POST /xenon/api/v1/sessions` and
  `/session-groups` read a W3C `traceparent` header. Each request gets a `xenon.session.create`
  span (intake to grant, failure, timeout or cancel) and each session a `xenon.session` span when
  it ends, written by whichever Hub process settles or ends it, in the caller's trace; the trace
  id is kept on the session. An unreadable header is ignored. `xenon.sessions.started`,
  `xenon.sessions.ended` and `xenon.session.start_ms` gain the attribute `path` (`lease` or
  `webdriver`). Migration `20261130020000_session_trace_parent` adds `session_requests.traced`,
  `session_requests.trace_parent` and `Session.trace_parent`.

- **Autowait** (AUT-013, ADR-0027): the plugin's implicit wait at `/wd/hub`. `xenon:autowait`
  `{ enabled, timeoutMs, intervalMs, excludeEnabledCheck }` (off by default; 10 s, 500 ms; at most
  60 s) asks a root find again until it finds the element (`[]` for `/elements` after the
  timeout; self-healing after the wait) and waits for an element to be enabled before a click,
  value or clear. `xe: setAutowaitProperties` and `getAutowaitProperties`, and the
  appium-wait-plugin's `plugin: setWaitPluginProperties` and `getWaitPluginProperties`, are now
  answered by the Hub instead of reaching Appium; `xenon_execute_script` accepts the first two.

- **Healing tiers 3 to 5** (AUT-031, ADR-0047): after Fuzzy XML, a failed root find on `/wd/hub`
  is tried by OCR (the learnt words, or the text a locator names), then Visual AI, then an LLM.
  OCR and Visual AI answer the real element under what they found, else a virtual
  `omni_heal_*` element that click, rect, text and send keys act on. The LLM's XPath is used only
  when it selects exactly one element of the type the locator learnt or names. A heal takes 40 s
  at most, its own device requests included. `X-Xenon-Healed` and the heal's `tier` name the tier;
  `aiHeals` counts Visual AI and LLM heals.

- **`xenon:healingTiers`**: the plugin's `xe:options.healingTiers` is no longer ignored past tier 2. A list of tier numbers runs exactly those; an unreadable value runs only `[1, 2, 3]`; none
  runs 1 to 4.

- **Self-healing per organisation** (ADR-0031): org admins turn self-healing on or off for their
  organisation's sessions on Selector Health (`GET|PUT /xenon/api/v1/healing/settings`, new
  permission `healing:manage`, audited `healing.settings_update`). A session's
  `xenon:selfHealing` still wins, and with nothing saved `XENON_SELF_HEALING` applies. Migration
  `20261130030000_healing_settings`.

- **Heal and recording metrics** (ADR-0040): OpenTelemetry `xenon.healing.attempts` and
  `xenon.healing.duration_ms` (by outcome and tier, for heals whose tiers ran), and
  `xenon.recordings.parts` and `xenon.recordings.bytes` (by outcome and exact or approximate start
  timing, for recording parts a Node completed). Prometheus `/xenon/api/v1/metrics` is unchanged.

- **"Send page source"** AI setting (`sendPageSource`, dashboard AI settings, or
  `XENON_AI_PAGE_SOURCE=send`): off by default. LLM healing runs only with it on and only for a
  session that lists tier 5. The page source sent never holds `value` or typed text.

- **Node spans** (XEN-188, ADR-0040): with `OTEL_EXPORTER_OTLP_ENDPOINT` set, the Rust Node exports
  OpenTelemetry spans over OTLP HTTP/protobuf for an Appium session's start, each WebDriver
  command, the session's end, cleanups and artifact uploads. They join the Hub's traces through a
  new optional `trace` on `automation.start` and on tunnel requests, which older Nodes and Hubs
  ignore. Unset, nothing is exported. New Rust crates: `opentelemetry` and `opentelemetry_sdk`
  0.31, `opentelemetry-otlp` 0.31.1 and `tracing-opentelemetry` 0.32.1.

- The Node's `RUST_LOG` now filters only its log output, not what it traces.

- **On-demand recording** (STR-019, ADR-0048): start and stop recording a running session's
  device mid-session with `POST /xenon/api/v1/sessions/:id/recording/start|stop`,
  `xenon: startRecording` / `xenon: stopRecording`, or the MCP tools `xenon_start_recording` /
  `xenon_stop_recording`, which now work for the caller's own session instead of answering
  `unsupported`. They need `devices:control` (they needed `sessions:create` when they only
  refused). The Node gets the optional commands `recording.start` and `recording.stop`; with an
  older Node the Hub answers `409 unsupported`. The dashboard's session panel has Start and Stop
  recording.

- **Marks burned into a copy** (STR-019, ADR-0048): `GET
/xenon/api/v1/sessions/:id/recording/burned?part=N` and the player's "Download with marks" give a
  part as MP4 with its marks and bookmark labels drawn on. Needs ffmpeg on the Hub (`XENON_FFMPEG`,
  else on PATH; otherwise `501 burn_in_unavailable`). The Hub image now installs `ffmpeg` and
  `fonts-dejavu-core`.

- **Airplane mode** (CFG-008, ADR-0032): `xenon:airplaneMode: true` and
  `xenon: setAirplaneMode {enabled}` switch an Android 11+ device over USB into and out of airplane
  mode; cleanup puts it back. Refused on iOS, wireless adb, and with a network tunnel or capture.
  The Node reports the new device capability `network.airplane` and takes `device.network`
  `{airplane}`; an older Node refuses it, so the Hub never reports it applied.

- **Bug reports cut the recording** (XEN-137, ADR-0036): a `slice` report carries each recording
  part the window touches cut to it in the Hub, from the keyframe at or before the window, without
  ffmpeg; the manifest adds `artifacts.recording.parts[]` (where each cut starts, its lead-in and
  duration) and the audit record `recordingCut`. A part the Hub cannot cut is named with a warning.

- **OTLP logs** (OPS-003, ADR-0040): with `otlp` in `OTEL_LOGS_EXPORTER` and
  `OTEL_EXPORTER_OTLP_ENDPOINT` both set, the Hub also sends its log lines to the collector, after
  the logger's redaction and with URL query strings removed, carrying severity, logger scope, the
  active trace and span id and the same resource as traces. Off by default; the `admin` CLI never
  exports.

- **Live network view** (DBG-009, ADR-0034): a capturing session's traffic appears in its
  "Network traffic" panel while it runs, polled every 2 s, with bodies read on demand;
  `GET /xenon/api/v1/sessions/:id/network/requests?since=&limit=` and
  `.../network/requests/:requestId` (`devices:control`, the session's creator, while the lease is
  held). The Node gets two `network.capture` actions, `list_since` and `get_entry`; an older Node
  answers 409 `live_unsupported` and its capture is shown when the session ends. A new audit
  action, `session.network_live_view`.

- **Capture CA on emulators** (DBG-009, ADR-0034 amendment): a capturing session on an Android
  emulator below API 34 with root that needs no adbd restart (adbd already root, or `su`, as on
  `google_apis` images) gets the Node's capture CA in its system trust store before Appium starts,
  so apps that trust only the system store are decrypted too. It is a tmpfs over
  `/system/etc/security/cacerts`, recorded in the tunnel's records and taken down with the phone's
  proxy. Never on a real phone, never with `adb root`. `automation.start` answers
  `capture {ca, reason?}` (`AutomationStartResult`; an older Node's answer reads as not installed),
  `session.network_capture` audits `caInstalled` (and `caReason`), and such emulators list the
  device capability `network.capture.ca`. With the CA installed and no `includeHosts`, Google
  and Android system endpoints are passed through undecrypted.

- **Request timings** (DBG-011): HAR `timings` now carry `dns`, `connect`, `ssl`, `send`, `wait`
  and `receive` as measured on the Node (-1 for a phase that did not happen), and HAR entries
  carry `_id` and `_open`; the network panel shows the breakdown per request.

- **Live inspector** (ADR-0042): copy and record code in Java, Python or WebdriverIO (the choice is
  kept in the browser); find on the screen by text (OCR) or by description (the organisation's AI
  provider), with the matches outlined and a tap for each, and the Hub's reason shown when it
  refuses; install and open library apps under the inspector's session.

- **Heals in the live event stream** (ADR-0040, XEN-188): `GET /xenon/api/v1/events` also sends
  `healing.healed` (session, udid, platform, command, both locators and the confidence), filtered
  by team pools like device and session events; the dashboard's activity feed shows them.

- **Selector Health hotspots, CI gate and digest** (AUT-034, ADR-0031):
  `GET /xenon/api/v1/healing/hotspots` and `/hotspots/violations` (`devices:read`) rank the
  selectors that keep healing, per build for a CI job; `POST /xenon/api/v1/healing/digest/send`
  (`webhooks:manage`, audited) sends the selectors to fix to the webhooks that subscribe to the
  plugin's `selector_health_digest`, which a webhook may now subscribe to (it was refused 400
  `unsupported_event`). The Selector Health page has a "Send digest now" button for admins. The
  plugin's path `/xenon/api/healing` also answers its older `GET /selector`, `/state/muted` and
  `/state/:strategy/:value`.

### Changed

- **Log redaction** covers more shapes, on the console too: bare `Authorization` values, `Bearer`
  and `Basic` credentials, JWTs, `xk_`/`xne_`/`xwd1.`/`xst1.` tokens, secret-named `key=value`,
  `key: value` and JSON pairs (`leaseToken`, `x-xenon-access-key`, ...), URL userinfo and
  fragments, emails, phone and card numbers.

- The Hub arms its 10 s exit fallback before it flushes telemetry on shutdown, and flushes
  telemetry (at most 5 s) before exiting when it refuses to start.

- A plugin `healingTiers` list that names only tiers 3 to 5 now turns self-healing on (it turned
  it off). A text locator that was never learnt may now be healed by OCR (ADR-0047).

### Fixed

- Cleanup no longer fails on an Android device without Appium Settings: `pm path` exiting 1 for a
  missing package was taken as an error (seen on an API 33 emulator).

- A `full` bug report carried only the newest part of a recording that rotated into several; it
  now carries every part, in clock order, as `recording/partN.mp4`.

- A bug report's `windowOffsetSec` was measured from the session's start; it is measured from the
  first frame of the part the window starts in (ADR-0037's clock).

- `xenon_lab_info` (MCP) reported `selfHealing: false` on every Hub; it now reports the Hub's
  default (`XENON_SELF_HEALING`). `xenon_execute_script`'s description and the MCP instructions
  name the OCR and AI vision commands and `assertPerformance`, which it has run since they were
  built.

## 0.2.0 (2026-11-29)

The legacy TypeScript path is retired (XEN-070). The Hub, the dashboard and the APIs now use the
v1 path only: the Rust Node, `/xenon/api/v1`, and the NDJSON live event stream.

### Breaking changes

**Legacy APIs removed**

- These legacy REST routes are gone: `/xenon/api/{devices,nodes,session,builds,dashboard,apps,control,webhooks}`
  and everything under them. A platform admin now gets 404; anyone else gets 403 (`legacy:access`).
  Use `/xenon/api/v1` instead. Device block, unblock, quarantine and tags moved to
  `POST /xenon/api/v1/devices/:id/block|unblock|quarantine|unquarantine` and
  `GET|PUT /xenon/api/v1/devices/:id/tags`, keyed by `Device.id`.
- `POST /xenon/api/builds` and `POST /xenon/api/builds/:id/end` are removed. A session joins a
  build through the `xenon:build` capability.
- Socket.io is gone: the `/nodes` and `/dashboard` namespaces and `/socket.io/` now answer 404.
  Realtime clients read `GET /xenon/api/v1/events` (NDJSON).
- The `control` and `video` stream-token targets are removed. Minting a token for either is 400,
  and a token that names one no longer verifies. `screen` is the only target.
- The plugin-compatible routes are unchanged: `/xenon/api/reservation`, `/xenon/api/v1/sdk` and
  `/xenon/api/sdk`, `/xenon/api/healing`, `/wd/hub`, `/xenon/mcp`.

**Packages**

- `@xenon/node` (the legacy TypeScript Node agent and its `xenon-orchestrator` Appium plugin) is
  removed and will not be published again. Use the Rust Node (`crates/xenon-node`, release assets
  `xenon-node-<platform>.tar.gz`, or `docker/node-rust.Dockerfile`).
- `@xenon/hub` no longer exports `createControlProxyRouter` or `mountControlProxy`.
- `@xenon/core` keeps only the device state machine, protocol v1 types, the logger, database
  access and telemetry start and stop. Its legacy modules and 89 exports are removed: device
  managers (`AndroidDeviceManager`, `IOSDeviceManager`, `DeviceLockManager`), healing
  (`HealingOrchestrator` and its providers, `HealEtalonService`), `AiService`, `EventBus` and the
  `HubEvents`/`NodeEvents`/`WebhookEventTypes` contracts, `SimpleContainer`, `ProcessRegistry`,
  the control endpoints and their request and response types, the stream types, the legacy
  interfaces (`IDevice`, `INode`, `ISession`, `IDeviceManager`), the legacy enums (`DeviceStatus`,
  `NodeStatus`, `SessionStatus`, `Platform`), `withDeviceTimeout`, and the trace-context helpers
  `injectTraceContext`, `extractTraceContext` and `createLinkedSpan`.
- The Docker Node image is now the Rust Node. It has no Appium: a `/wd/hub` session in a
  container needs Appium on `PATH` or at `XENON_APPIUM`.

**Database: data deleted on upgrade**

The `drop_legacy_tables` migration permanently deletes:

- the tables `App`, `PendingSession`, `WebhookConfig`, `WebhookDelivery`, `WebConfig`,
  `SessionLog`, `Log`, `Profiling`, `CLIArgs` and `LocatorEtalon`;
- the columns `Session.video_recording` and `Session.is_profiling_available`, and
  `Device.busy`, `Device.offline` and `Device.userBlocked`.

Before you upgrade:

- **Legacy webhooks stop firing.** Webhooks configured under `/xenon/api/webhooks` are deleted.
  Re-create them under `/xenon/api/v1/webhooks`.
- **Legacy app uploads are left on disk.** The files behind legacy `App` rows stay where they
  are, with nothing pointing at them; remove them by hand. The v1 app library
  (`/xenon/api/v1/apps`) is not affected.
- **Old session history loses its legacy logs and profiling data.** The `Session` rows
  themselves are kept.

**Behaviour**

- The v1 path (`/xenon/api/v1`, `/ws/nodes`, `/wd/hub`, `/xenon/mcp`) is always served. Before,
  it was served only when `XENON_NODE_TOKEN` or the Node TLS listener was set. Nodes enroll with
  an organisation's `xne_` token; `XENON_NODE_TOKEN` stays as the shared enrollment into
  `org_default`.
- A WebSocket upgrade that no channel claims is refused with 404 straight away. A claimed one
  that sends nothing within 10 s is closed.
- `XENON_APPS_PATH` is no longer read.

### Added

- `node.online` and `node.offline` events on `GET /xenon/api/v1/events`. The dashboard's live
  activity shows them.
- Revoking a key, disabling a user or service account, removing a membership, changing a role,
  changing a password, logging out, and the SSO membership and password-policy changes now end
  the affected live event streams at once. A change made by the CLI or another Hub is picked up
  at the stream's 10 s re-check, which also ends a stream whose access has changed.

### Fixed

- A Hub restart no longer fails live v1 sessions. Only sessions with no live lease are failed,
  with the reason `hub_restart` and their own failure category. A session whose lease runs out
  with no client polling it is now closed by the dispatch pass. An Appium (`/wd/hub`) session
  cannot survive a restart (its tunnel lived in the old process), but its lease can: it shows
  as running until that lease lapses (up to 10 minutes), then closes as `lease expired`.
- An open live event stream no longer keeps a sign-in session from reaching its idle limit.
- The dashboard backs off when the Hub keeps dropping its live stream, shows "Live updates off"
  when it is refused (403/404), and polls less: nothing while the tab is hidden, and the Overview
  summary every 30 s over 30 days.
