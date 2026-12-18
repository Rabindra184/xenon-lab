<div align="center">

<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo-light.svg" alt="Xenon Lab" width="300">
  </picture>
</h1>

**A mobile device farm you run yourself.**
Plug phones into any Mac or Linux machine, and give every person and every test the right device, on demand.

[![CI](https://github.com/Rabindra184/xenon-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/Rabindra184/xenon-lab/actions/workflows/ci.yml)
[![Integration](https://github.com/Rabindra184/xenon-lab/actions/workflows/integration.yml/badge.svg)](https://github.com/Rabindra184/xenon-lab/actions/workflows/integration.yml)
[![Docker](https://github.com/Rabindra184/xenon-lab/actions/workflows/docker.yml/badge.svg)](https://github.com/Rabindra184/xenon-lab/actions/workflows/docker.yml)
![TypeScript](https://img.shields.io/badge/Hub-TypeScript-3178c6)
![Rust](https://img.shields.io/badge/Node-Rust-dea584)
![PostgreSQL](https://img.shields.io/badge/database-PostgreSQL-336791)

<br />

<img src="docs/screenshots/readme/sessions-light.png" alt="The Xenon Lab dashboard: sessions with pass rate, failure reasons and recordings" width="900" />

</div>

<br />

Xenon Lab is a **Hub** (the control plane) and a fleet of **Nodes** (small Rust agents on the machines
your phones are plugged into). The Hub decides which device a person or a test gets, keeps that
decision safe with leases and fencing tokens, streams the screen, runs Appium sessions through a
tunnel, and records what happened. Nodes only ever connect **out** to the Hub, so a lab behind a
firewall needs no inbound ports.

It speaks the **Appium / WebDriver** protocol on `/wd/hub`, so existing tests run unchanged, and it
is compatible with the [Xenon Appium plugin](https://github.com/Rabindra184/xenon)'s `xe:`
capabilities: the plugin is Xenon for one engineer's machine, Xenon Lab is for a team's phones.

- [What you get](#what-you-get)
- [Quick start](#quick-start)
- [Connect a Node](#connect-a-node)
- [Run a test](#run-a-test)
- [How it fits together](#how-it-fits-together)
- [Configuration](#configuration)
- [Repository layout](#repository-layout)
- [Documentation](#documentation)
- [Development](#development)
- [Status](#status)
- [Contributing](#contributing) · [License](#license)

## What you get

<table>
<tr>
<td width="50%" valign="top">

**Devices and sessions**

- Android and iOS discovery, health, maintenance and quarantine
- One owner per device at a time: Postgres leases with fencing tokens
- A persistent queue, so waiting requests survive a Hub restart
- Reservations, pools, teams and multi-device session groups (all or none)
- Real devices, Android emulators and iOS simulators
- Automatic cleanup after every lease

**Remote control**

- Live H.264 screen and input in the browser
- Live devices wall, share links, a live inspector with locator checks
- Live device logs and clipboard
- Device configuration per session: locale, time zone, GPS, network

</td>
<td width="50%" valign="top">

**Automation**

- Appium sessions on `/wd/hub`, plus `xenon-node run-test` for native tests
- Self-healing selectors and a Selector Health page
- OCR and AI vision commands (bring your own provider)
- Network profiles, private-network tunnels and HTTPS capture to HAR

**Evidence**

- Per-command timeline, failure screenshots, device logs
- Session recordings with marks and bookmarks, and proof-bundle ZIPs
- CPU and memory per session, failure categories and bug reports
- Traces with OpenTelemetry

**Running a lab**

- Organisations, roles, API keys, service accounts, audit log
- Lab health, utilisation, alerts, webhooks and Prometheus metrics
- App library, the `xenon` CLI and an OpenAPI document
- An MCP endpoint for AI agents

</td>
</tr>
</table>

<details>
<summary><b>More of the dashboard</b></summary>

<br />

|                               Builds                                |                               Audit log                               |
| :-----------------------------------------------------------------: | :-------------------------------------------------------------------: |
| <img src="docs/screenshots/readme/builds-light.png" alt="Builds" /> | <img src="docs/screenshots/readme/audit-light.png" alt="Audit log" /> |

|                                        Dark theme                                        |                               Sign in                               |
| :--------------------------------------------------------------------------------------: | :-----------------------------------------------------------------: |
| <img src="docs/screenshots/readme/sessions-dark.png" alt="Sessions in the dark theme" /> | <img src="docs/screenshots/readme/login-light.png" alt="Sign in" /> |

The dashboard follows your system theme, or Light and Dark if you choose.

</details>

## Quick start

You need Docker with the Compose plugin. This installs the Hub, PostgreSQL and MinIO (artifact
storage) on one machine, from published images:

```bash
curl -fsSL https://raw.githubusercontent.com/Rabindra184/xenon-lab/main/scripts/install-hub.sh | bash
```

It generates every password and key into `~/xenon-lab/.env` (readable only by you), starts the
stack and prints the URL. Open it and sign in under **Use an API key instead** with `XENON_API_KEY`
from that file, then create your own admin user with the command the installer prints. Back the
file up: without it the stored data cannot be read.

When phones or colleagues are on other machines, give the name or address they reach this one by,
on the first install:

```bash
curl -fsSL https://raw.githubusercontent.com/Rabindra184/xenon-lab/main/scripts/install-hub.sh | bash -s -- --host lab.example
```

Live screens in the browser need HTTPS or `localhost`. Run the command again to upgrade to the
latest release: your `.env` is kept, and `docker-compose.yml` is replaced, so put your own settings
in a `docker-compose.override.yml` beside it. `--help` lists the options, and `--dry-run` shows what
it would do.

> Published images start with the first release after v0.3.0. Until then, or to run your own
> changes, build from a clone:
>
> ```bash
> XENON_API_KEY="$(openssl rand -hex 24)" XENON_HUB_IMAGE=xenon/hub:local \
>   docker compose -f docker/docker-compose.yml up --build
> ```
>
> That uses the compose file's development passwords. For anything shared, set the ones its header
> lists.

For a Hub plus several Nodes, use `docker/docker-compose.multi.yml`.

### Run without Docker

Requires Node.js 22.12 or newer (CI and the Hub image run 24), pnpm 10 and PostgreSQL 16 (the only supported database).

```bash
pnpm install
pnpm build
DATABASE_URL=postgresql://user:pass@localhost:5432/xenon \
XENON_API_KEY=... \
  node packages/hub/dist/index.js
```

The Hub listens on port 4723. Run the dashboard with hot reload using
`pnpm --filter @xenon-device-management/hub dev:web` (Vite on 5173).

## Connect a Node

A Node runs on the machine the phones are plugged into. On the dashboard, open **Nodes** and issue a
single-use enrollment token, then install the Node as a service (systemd on Linux, launchd on
macOS):

```bash
bash scripts/install-node.sh --hub-url http://hub.lab:4723
```

The installer asks for the token with hidden input and never takes it on the command line. Run it
again to upgrade, or add `--uninstall`. Add `--dry-run` to see exactly what it would do first.

Or build and run the Node directly:

```bash
cargo build --release -p xenon-node
XENON_HUB_URL=http://localhost:4723 XENON_ENROLLMENT_TOKEN=... ./target/release/xenon-node
```

> On a personal phone, run the Node with `XENON_CLEANUP_KEEP='*'`. Otherwise ending a lease clears
> the data of every third-party app on it.

iOS devices need a macOS host, WebDriverAgent (`native/ios-wda/build.sh`) and the capture helper
(`native/ios-capture`). Details, mutual TLS, reboot behaviour and release archives are in
[docs/node-install.md](docs/node-install.md).

## Run a test

Point any Appium client at the Hub. The Hub picks a free device that matches, leases it, starts
Appium on its Node and tunnels the traffic.

```python
from appium import webdriver
from appium.options.common import AppiumOptions

options = AppiumOptions()
options.load_capabilities({
    "platformName": "Android",
    "xenon:model": "SM-G965F",       # optional selectors: model, group, pool, tags, ...
    "xenon:build": "nightly-42",     # groups sessions on the Builds page
})

driver = webdriver.Remote("http://localhost:4723/wd/hub", options=options)
# your test
driver.quit()
```

Credentials go in the `X-Xenon-API-Key` header or as Basic auth, as with the Xenon plugin.
If no device is free the request waits in the queue; pass `waitMs` on the REST API
(`POST /xenon/api/v1/sessions`) to wait for a grant.

### The `xenon` CLI

```bash
pnpm --filter @xenon-device-management/cli build
export XENON_HUB_URL=https://hub.example.com
export XENON_API_KEY=xk_...
node packages/cli/dist/cli.js devices list --available
```

It reserves devices, starts and ends sessions, uploads and installs apps and reads what a session
left behind. See [docs/cli.md](docs/cli.md).

## How it fits together

```
 Browser (dashboard)      Appium / WebDriver client        CI, CLI, MCP agents
        │  REST + WebSocket          │  /wd/hub                    │  REST
        ▼                            ▼                             ▼
┌──────────────────────────────── Hub (TypeScript) ──────────────────────────────┐
│  Auth and tenancy · LeaseService (fencing) · SessionQueue · StreamRelay         │
│  AutomationService · Recordings · Healing · Webhooks · Audit · Lab operations   │
└───────────────────────────────────────┬────────────────────────────────────────┘
                                         │ PostgreSQL is the source of truth;
                                         │ artifacts in S3 / MinIO
              Nodes connect OUT ─────────┤ /ws/nodes (control, media, tunnels, logs)
                                         │
┌────────────────────────────── Node (Rust, one per host) ───────────────────────┐
│  Discovery · leases · screen streams · Appium per session · cleanup · health     │
│  Android: adb + scrcpy-server        iOS (macOS): capture helper + XCTest runner │
└───────────────────────────────────────────────────────────────────────────────┘
          USB                                          USB
     Android phones                                 iPhones
```

The Hub decides which device is used, the Node decides how to talk to it, and Appium (started by the
Node) decides how commands run. Viewers and test clients never reach a Node directly.
Hub and Node speak a versioned [protocol](proto/node-v1) (JSON Schema is the source of truth), and
the full picture is in [docs/spec/architecture.md](docs/spec/architecture.md).

## Configuration

The Hub is configured by environment variables. The ones you will reach for first:

| Variable                                 | What it does                                                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                           | PostgreSQL connection string (required)                                                                                 |
| `XENON_API_KEY`                          | Bootstrap credential, platform admin of the default organisation                                                        |
| `NODE_ENV`                               | `production` turns dev mode off; set it whenever `XENON_API_KEY` is unset                                               |
| `XENON_NODE_TOKEN`                       | Optional shared Node enrollment token into the default organisation; unset, Nodes use the dashboard's single-use tokens |
| `XENON_NODE_TLS_PORT` / `_CERT` / `_KEY` | Mutual-TLS listener for Nodes                                                                                           |
| `XENON_PUBLIC_URL`                       | Base of invitation, reset and share links                                                                               |
| `XENON_STREAM_TOKEN_SECRET`              | Signs share-link and WebDriver tokens (32+ characters)                                                                  |
| `XENON_S3_BUCKET` and `XENON_S3_*`       | Artifact storage (recordings, logs, apps, HARs)                                                                         |
| `XENON_SMTP_URL` / `XENON_SMTP_FROM`     | Emails invitation and reset links                                                                                       |
| `XENON_AI_PROVIDER` and key              | Failure diagnosis and vision (also settable per organisation)                                                           |
| `XENON_SECRETS_KEY`                      | Encrypts organisation-stored secrets such as AI keys                                                                    |

Every variable, with its default, is listed in [AGENTS.md](AGENTS.md#commands). Secrets are never
logged, never put in URLs the Hub builds, and Node credentials are stored hashed.

## Repository layout

| Path                                      | What it is                                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `packages/hub`                            | The Hub and the dashboard (`web/`)                                                        |
| `packages/core`                           | Prisma schema and migrations, device state machine, protocol types                        |
| `packages/cli`                            | The `xenon` CLI and the OpenAPI document                                                  |
| `packages/tunnel`                         | `xenon-tunnel`, the private-network tunnel client                                         |
| `crates/xenon-node`, `crates/xenon-proto` | The Rust Node and protocol types                                                          |
| `proto/node-v1`                           | Protocol v1 JSON Schema and shared fixtures                                               |
| `native/`                                 | iOS capture helper, input runner, WebDriverAgent build, iOS and Android automation agents |
| `docker/`, `scripts/`                     | Images, compose files, Node installer                                                     |
| `docs/`                                   | Specs, ADRs, CLI and installer guides                                                     |

## Documentation

- [Product requirements](docs/spec/prd.md) and the [feature catalogue](docs/spec/feature-catalogue.md)
- [Architecture](docs/spec/architecture.md), [security](docs/spec/security.md), [Node protocol](docs/spec/node-protocol.md)
- [Architecture decision records](docs/adr): why each major piece is built the way it is
- [CLI](docs/cli.md) · [Installing a Node](docs/node-install.md) · [Design system](docs/spec/design-system.md)
- [AGENTS.md](AGENTS.md): working notes for anyone, human or AI, changing this repository
- [Changelog](CHANGELOG.md): what changed in each release, breaking changes first

## Development

```bash
pnpm install
pnpm build          # Turborepo build, all packages
pnpm lint
pnpm test           # what the pre-push hook runs
cargo test && cargo clippy --all-targets -- -D warnings && cargo fmt --all --check
```

Suites named `*.pg.spec.ts` run against a real Postgres and are skipped unless
`XENON_TEST_DATABASE_URL` is set; AGENTS.md has the Docker one-liners. Read
[docs/spec/constitution.md](docs/spec/constitution.md) before your first change, and AGENTS.md for
conventions: Prettier (100 columns), ESLint 9, `cargo fmt`, commit messages as
`type(scope): summary`.

Anything touching device I/O (scrcpy, capture, the input runner, agents, Appium) also needs a run on
a real device.

## Status

Xenon is under active development. The [feature catalogue](docs/spec/feature-catalogue.md) lists
every feature with its status (built, partial or planned) and is the honest answer to "does it do
X yet?". A few limits to know up front:

- PostgreSQL is the only supported database.
- Sign-in rate limiting and the closing of live connections on revocation are in-process, so run **one Hub** per database.
- iOS needs a macOS host, and a free Apple developer team's profiles expire after 7 days.
- Cloud device providers are out of scope: Xenon is the device cloud.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Report
security problems privately, as [SECURITY.md](SECURITY.md) explains.

## License

[Apache License 2.0](LICENSE). Copyright 2026 Rabindra Biswal and Xenon contributors; see [NOTICE](NOTICE).
