# Enterprise deployment on a Mac mini

A hardened deployment guide for running Xenon on Mac mini hardware inside an enterprise network.
It builds on, and does not replace, `docs/node-install.md` (the Node installer),
`docs/spec/security.md` (controls and known gaps), ADR-0016 (Node mutual TLS), ADR-0021 (Node
service model) and ADR-0012 (artifact storage).

> **Status of this guide.** It is written from the repository's code and specifications. The
> commands have not been run end to end on a fresh Mac mini. Treat Section 13 as the acceptance
> test, and fix this document when reality differs.

> Just one Mac mini with the Hub, the Node and the phones on it? Start with
> `docs/deployment-single-mac-mini.md`, then come back here for hardening.

## 1. Decide the topology first

Two facts from the repository shape everything else:

1. **Phones must be plugged into a Mac, and a container cannot reach them.** The Node (adb,
   libimobiledevice, the iOS capture helper, XCTest runners) must run natively on macOS.
2. **On macOS the Node is a per-user launchd agent, not a daemon.** The iOS capture helper needs a
   logged-in session to hold camera permission (ADR-0006, ADR-0021). So the Node's user must be
   logged in at the console, which in practice means **automatic login**.

Automatic login cannot be combined with FileVault. That is the main enterprise tension, and it
decides how you split the roles:

| Topology                   | Hub, Postgres, MinIO                                     | Node (phones)         | Use when                                             |
| -------------------------- | -------------------------------------------------------- | --------------------- | ---------------------------------------------------- |
| **A. Split (recommended)** | Linux VM or server, FileVault-equivalent disk encryption | Mac mini, Node only   | Data at rest must be encrypted; more than ~10 phones |
| **B. All-in-one**          | Same Mac mini, in a container runtime                    | Same Mac mini, native | Small lab, pilot, or no Linux capacity               |

Topology A keeps every database row, artifact (recordings, HARs, app builds) and secret on a host
that can use full-disk encryption and an unattended reboot. The Mac mini then holds only a Node
credential, a device list and transient phone data. Section 2 explains what to do about the
FileVault conflict if you must use B.

The rest of the guide marks steps **[Hub host]** or **[Mac mini Node]**. In Topology B the Mac mini
is both.

### Sizing

- Hub + Postgres + MinIO (starting estimates, not measured; benchmark before buying): 4 vCPU, 8 GB RAM, SSD sized for artifacts (recordings dominate;
  `XENON_RECORDING_MAX_BYTES` defaults to 1 GiB per recording).
- One Mac mini Node (starting estimate, not measured): Apple silicon, 16 GB RAM, 512 GB SSD, wired Ethernet. Plan for roughly 6 to 8
  phones per Mac (USB hub bandwidth and scrcpy/H.264 encoding are the limits; measure before
  committing to more). Use powered, data-rated USB hubs, not unpowered ones.
- Only one Hub process is supported today (sign-in rate limiting and the closing of live connections on
  revocation are in-process; see `docs/spec/security.md`, gaps 11 and 13). Do not plan an active/active Hub.

## 2. Mac mini host hardening [Mac mini Node, and Hub host in Topology B]

### 2.1 Baseline

1. Update to the current macOS release and enrol in MDM (Jamf, Kandji, Intune or Mosyle). Use
   Automated Device Enrollment so the Mac is supervised from first boot.
2. Create separate accounts. Never run Xenon as an administrator:
   - `labadmin`: the only administrator. Used for setup and patching, SSH key login only, not the
     console user.
   - `xenon`: a **standard** user. Runs the Node (and, in Topology B, the container runtime). This
     is the auto-login user.
3. Turn on the firewall and stealth mode, and block everything not listed in Section 4:

   ```bash
   sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setglobalstate on
   sudo /usr/libexec/ApplicationFirewall/socketfilterfw --setstealthmode on
   ```

   The application firewall filters inbound by application. Add a `pf` anchor (Section 4) for
   port-level rules.

4. Leave System Integrity Protection and Gatekeeper on. Do not disable either to make a build
   work.
5. Remote access: enable Remote Login (SSH) for `labadmin` only, key authentication only
   (`PasswordAuthentication no` in `/etc/ssh/sshd_config.d/`). Disable Screen Sharing, Remote
   Management, File Sharing, AirDrop, Bluetooth sharing, Siri, and iCloud sign-in for the `xenon`
   user. Use MDM to enforce these.
6. Keep the Mac awake and recoverable:

   ```bash
   sudo pmset -a sleep 0 disksleep 0 displaysleep 10 womp 1 autorestart 1
   ```

   `autorestart 1` brings the Mac back after a power cut. A display that sleeps is fine; a locked
   screen is covered below.

7. Time: use the enterprise NTP source. Marks, recordings and fencing logic rely on sane clocks
   (ADR-0037 puts everything on the Hub's clock; a Node with a bad clock still produces odd
   `sent_at` values).
8. Install a managed EDR and send unified logs to your SIEM through MDM. Xenon's own logs are
   `~/.xenon/logs/node.log` (rotated at 50 MB, one kept); ship them, because the rotation drops
   history.

### 2.2 FileVault versus automatic login

macOS disables automatic login when FileVault is on. Pick one deliberately:

- **Topology A (recommended).** Keep the Mac mini's disk small and unimportant, accept automatic
  login for `xenon`, and rely on physical controls (below). The Mac holds no business data
  beyond transient phone state. Document this as an accepted risk with the control owner.
- **FileVault on, with a person present after each reboot.** The Mac sits at the FileVault
  pre-boot screen after power loss until someone enters a password, so the lab is down until then.
  Acceptable only if reboots are rare and staffed.
- **FileVault on with MDM-escrowed Authenticated Restart.** MDM can do `fdesetup authrestart`
  for planned patching (the Mac reboots and logs back in without a password), but an unplanned
  power loss still stops at the pre-boot screen. Escrow the recovery key in MDM.

Whichever you choose, the lock screen must not block the Node: the capture helper needs the
session logged in, not unlocked, but test this on your macOS version (Section 13). Do not disable
the screen saver password via a user setting that MDM re-enables.

### 2.3 Physical security

The auto-login risk is mitigated physically: a locked cabinet or room, tamper-evident seals on the
mini, USB ports other than the phone hubs disabled where possible (MDM restriction), no
keyboard or display attached in normal operation, and a cable to a managed switch port with 802.1X
or MAC pinning.

## 3. Install the Hub [Hub host]

### 3.1 Choose the runtime

- **Linux host (Topology A):** Docker Engine or Podman with the repository's compose file. Use
  the arm64 or amd64 image built for that host.
- **macOS host (Topology B):** use a container runtime that your company licenses. Docker Desktop
  needs a paid subscription for most enterprises; Colima, OrbStack (licensed) or Podman are the
  alternatives. Run it as the `xenon` user. Under Colima, `brew services start colima` creates a
  launchd agent, which starts at the same auto-login as the Node.

Build and pin your own images rather than pulling `latest`:

```bash
git clone <your internal mirror of the repository>
cd xenon-lab
git checkout <release tag or reviewed commit>
# Needs BuildKit (the buildx plugin); Docker's legacy builder refuses this Dockerfile.
docker build -f docker/hub.Dockerfile -t registry.corp.example/xenon/hub:<tag> .
docker push registry.corp.example/xenon/hub:<tag>
```

Scan the image (Trivy, Grype or your registry's scanner) before first use and on every rebuild.
Pin Postgres and MinIO by digest too (`postgres:16-alpine@sha256:...`, the Chainguard MinIO
image by digest) so a rebuild never changes them silently.

### 3.2 Secrets

Generate every secret once, on the Hub host, and keep them in your secrets manager (Vault, AWS
Secrets Manager, 1Password Connect, or the macOS Keychain for Topology B). Never put them in
the compose file, in a git repository, or in a ticket.

```bash
umask 077
mkdir -p /opt/xenon && cd /opt/xenon
{
  echo "DB_PASSWORD=$(openssl rand -base64 32 | tr -d '=+/')"
  echo "XENON_API_KEY=$(openssl rand -hex 32)"
  echo "XENON_STREAM_TOKEN_SECRET=$(openssl rand -base64 48 | tr -d '\n')"
  echo "XENON_SECRETS_KEY=$(openssl rand -base64 48 | tr -d '\n')"
  echo "MINIO_ROOT_PASSWORD=$(openssl rand -base64 32 | tr -d '=+/')"
  echo "MINIO_KMS_SECRET_KEY=xenon-key:$(head -c32 /dev/urandom | base64)"
} > .env
chmod 600 .env
```

What each one does (all from `AGENTS.md`):

| Variable                    | Purpose                                                                                                                          | If lost                                                                                                                                           |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `XENON_API_KEY`             | Bootstrap platform-admin credential. Retired in Section 3.5.                                                                     | Create a new admin key with the `admin` CLI                                                                                                       |
| `XENON_STREAM_TOKEN_SECRET` | Signs stream tokens, share links and WebDriver tokens (at least 32 characters, comma-separated to rotate)                        | Share links and issued tokens stop working at restart                                                                                             |
| `XENON_SECRETS_KEY`         | Seals organisations' stored AI provider keys, SSO client secrets and people's authenticator-app secrets (at least 32 characters) | AI keys and SSO client secrets must be re-entered; SSO sign-in is down until they are; two-step sign-in needs recovery codes or `admin reset-mfa` |
| `MINIO_KMS_SECRET_KEY`      | MinIO's server-side encryption key for artifacts                                                                                 | **Artifacts are unrecoverable.** Back it up separately                                                                                            |
| `DB_PASSWORD`               | Postgres password                                                                                                                | Reset in Postgres                                                                                                                                 |

Do not keep the repository's dev defaults (`xenon_dev`, `xenon_dev_minio` and the dev MinIO KMS
key). They exist only in `docker/docker-compose.yml`, and a production compose file must not
default them.

### 3.3 A production compose file

The repository's `docker/docker-compose.yml` is a development file: it publishes MinIO on all
interfaces, publishes the Hub on all interfaces, and has dev defaults. Use a separate file, for
example `/opt/xenon/compose.yml`, that does not inherit from it:

```yaml
# /opt/xenon/compose.yml  - production shape. Secrets come from .env (mode 0600), never defaults.
services:
  postgres:
    image: postgres:16-alpine@sha256:<pin>
    restart: unless-stopped
    environment:
      POSTGRES_DB: xenon
      POSTGRES_USER: xenon
      POSTGRES_PASSWORD: ${DB_PASSWORD:?}
    volumes:
      - pg-data:/var/lib/postgresql/data
    # No ports: only the hub reaches it, over the compose network.
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U xenon']
      interval: 5s
      timeout: 5s
      retries: 10

  minio:
    image: cgr.dev/chainguard/minio@sha256:<pin>
    restart: unless-stopped
    command: ['server', '/data']
    environment:
      MINIO_ROOT_USER: xenon
      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD:?}
      MINIO_KMS_SECRET_KEY: ${MINIO_KMS_SECRET_KEY:?}
    volumes:
      - minio-data:/data
    ports:
      # Nodes and browsers PUT/GET presigned URLs here. Put TLS in front (Section 5) and bind to
      # loopback so only the reverse proxy reaches it.
      - '127.0.0.1:9000:9000'

  hub:
    image: registry.corp.example/xenon/hub:<tag>
    restart: unless-stopped
    depends_on:
      postgres: { condition: service_healthy }
      minio: { condition: service_started }
    environment:
      NODE_ENV: production
      DATABASE_URL: postgresql://xenon:${DB_PASSWORD}@postgres:5432/xenon
      XENON_PORT: '4723'
      XENON_API_KEY: ${XENON_API_KEY:?}
      XENON_STREAM_TOKEN_SECRET: ${XENON_STREAM_TOKEN_SECRET:?}
      XENON_SECRETS_KEY: ${XENON_SECRETS_KEY:?}
      XENON_PUBLIC_URL: https://xenon.corp.example
      XENON_ALLOWED_ORIGINS: https://xenon.corp.example
      XENON_TRUST_PROXY: '1'
      # No XENON_NODE_TOKEN: unset, no shared token can enroll a Node; Nodes enroll with
      # single-use organisation tokens (Section 7).
      # Node mutual TLS (Section 6).
      XENON_NODE_TLS_PORT: '4724'
      XENON_NODE_TLS_CERT: /run/xenon-tls/hub.crt
      XENON_NODE_TLS_KEY: /run/xenon-tls/hub.key
      # Artifact storage
      XENON_S3_BUCKET: xenon-artifacts
      XENON_S3_ENDPOINT: http://minio:9000
      XENON_S3_PUBLIC_ENDPOINT: https://artifacts.xenon.corp.example
      XENON_S3_ACCESS_KEY_ID: xenon
      XENON_S3_SECRET_ACCESS_KEY: ${MINIO_ROOT_PASSWORD}
      XENON_S3_FORCE_PATH_STYLE: 'true'
      XENON_S3_SSE: AES256
      XENON_S3_CREATE_BUCKET: 'true' # first start only; remove afterwards
      # Retention: set to your policy
      XENON_AUDIT_RETENTION_DAYS: '365'
      XENON_WEBHOOK_RETENTION_DAYS: '7'
      XENON_METRICS_RETENTION_DAYS: '30'
      XENON_HEALING_RETENTION_DAYS: '90'
    volumes:
      - /opt/xenon/tls:/run/xenon-tls:ro
    ports:
      # Dashboard, REST and /wd/hub: loopback only, reached through the TLS reverse proxy.
      - '127.0.0.1:4723:4723'
      # Node mutual-TLS listener: reached directly by Nodes (a TLS-terminating proxy would strip
      # the client certificate), so bind to the lab-facing address, not 0.0.0.0.
      - '<hub-lab-address>:4724:4724'
    read_only: false # the entrypoint runs prisma migrate deploy; see Section 3.4 to harden further
    security_opt: ['no-new-privileges:true']
    cap_drop: ['ALL']

volumes:
  pg-data:
  minio-data:
```

Notes:

- `hub.Dockerfile` already runs as a non-root `xenon` user and `docker/hub-entrypoint.sh` runs
  `prisma migrate deploy` before starting the Hub, so schema changes apply on upgrade.
- `NODE_ENV=production` plus a set `XENON_API_KEY` is what makes the Hub refuse an open dev mode.
- With `XENON_NODE_TLS_PORT/_CERT/_KEY` set, all five Node channels (control, media, WebDriver
  tunnel, network tunnel and log) are served only on the mutual-TLS listener.
- A Compose `ports:` list in an override file appends to the base file's list. That is why this
  guide uses a standalone file rather than an override on `docker/docker-compose.yml`.

### 3.4 Further container hardening (optional but cheap)

- Set a memory and CPU limit on each service (`deploy.resources.limits`).
- Try `read_only: true` with `tmpfs: ['/tmp']` on the Hub. Verify the Hub starts, the OCR data in
  `packages/hub/vendor` is read (vendored, never downloaded), and migrations apply, before you
  rely on it. This guide has not tested it.
- Put Postgres and MinIO on an internal network (`internal: true`) so they have no route out.
  Keep the Hub on a second network that can reach the AI provider and webhook targets if you use
  those (Section 8).

### 3.5 First start and retiring the bootstrap key

```bash
cd /opt/xenon
docker compose --env-file .env -f compose.yml up -d
docker compose -f compose.yml logs -f hub     # wait for it to listen, no migration errors
```

Create the first real administrator and an API key for automation. Both print a secret once, so
run them in a terminal you control:

```bash
docker compose -f compose.yml exec hub \
  node packages/hub/dist/index.js admin create-user \
  --email admin@corp.example --org org_default --role org_admin --platform-admin
# prompts for a password; use a long passphrase from your password manager

docker compose -f compose.yml exec hub \
  node packages/hub/dist/index.js admin create-key \
  --org org_default --role org_admin --name ci-automation
```

Then sign in to the dashboard over HTTPS and confirm the admin works. Only then retire the
bootstrap credential: remove `XENON_API_KEY` from `.env` and the compose file, keep
`NODE_ENV=production`, and `docker compose up -d` again. The Hub refuses to start in production
without a real admin key or user, which is the safety net, but check that the user you created
works before relying on it.

Leave `XENON_NODE_TOKEN` unset. It is only the shared, reusable enrollment into the default
organisation; without it a Node can enroll only with a single-use token an organisation admin
issued (Section 7). The Hub serves its Node channels whether or not it is set.

People sign in with email and password (`POST /xenon/api/v1/auth/login`) until you turn on
Microsoft Entra sign-in (Section 8.1; SAML is not built). Keep local administrators for break-glass
either way, and plan their password policy and rotation.

## 4. Network design

Put the lab on its own VLAN. The Hub is the only thing the Nodes talk to, and Nodes always
connect outbound to the Hub.

| From             | To                             | Port      | Why                                                                    |
| ---------------- | ------------------------------ | --------- | ---------------------------------------------------------------------- |
| Users, CI        | Reverse proxy                  | 443       | Dashboard, REST, `/wd/hub`, streams (WebSocket), MCP                   |
| Users, CI, Nodes | Artifact endpoint (proxy)      | 443       | Presigned PUT (Node) and GET (browser) to MinIO                        |
| Mac mini Nodes   | Hub Node listener              | 4724/tcp  | Mutual-TLS Node channels (direct or TCP passthrough, never terminated) |
| Hub              | Postgres, MinIO                | internal  | Compose network only; never published                                  |
| Hub              | AI provider, webhook receivers | 443 out   | Only if used (Section 8)                                               |
| Mac mini Nodes   | NTP, MDM, package mirrors      | as needed | `brew` (or a mirror) during install only                               |
| Admins           | Mac mini                       | 22        | SSH, key login, from a jump host only                                  |

Deny everything else, including east-west traffic between Nodes. Nodes do not talk to each other.
Inbound on the mini needs only SSH from the jump host; a `pf` rule is a good second layer under
the application firewall:

```
# /etc/pf.anchors/xenon  (load it from /etc/pf.conf with: anchor "xenon" / load anchor "xenon" from "/etc/pf.anchors/xenon")
block in all
pass in proto tcp from <jump-host> to any port 22
pass out all keep state
```

Test this carefully on a console before you apply it over SSH, or you lock yourself out.

Phones on USB are not on the network from the Node's point of view, but the phones themselves
usually need Wi-Fi or a SIM. Use an isolated "device" Wi-Fi with internet-only egress and no route
to the corporate network. A private-network tunnel (ADR-0025) is the supported way for a test to
reach an internal service, and it only dials a tester's own `--allow` list.

## 5. TLS for people and for object storage [Hub host]

The Hub has no TLS termination for people (`docs/spec/security.md`, gap 3). Run a reverse proxy on
the Hub host with a certificate from your enterprise CA (or ACME if you have an internal ACME
service). It must:

- terminate TLS 1.2+ (prefer 1.3) for `xenon.corp.example`, forward to `127.0.0.1:4723`, and pass
  WebSocket upgrades (`/xenon/api/v1/devices/*/screen`, `/wd/hub` streaming) and stream the
  NDJSON responses (`/xenon/api/v1/events`);
- set `X-Forwarded-For` and `X-Forwarded-Proto` (the Hub trusts exactly one hop with
  `XENON_TRUST_PROXY`; never expose the Hub's own port directly or clients could spoof them);
- terminate TLS for `artifacts.xenon.corp.example` to `127.0.0.1:9000`. The Hub signs this host
  into presigned URLs (`XENON_S3_PUBLIC_ENDPOINT`), so it must be resolvable and trusted by both
  Nodes and browsers. Pass the `Host` header through unchanged: the signature covers it;
- not buffer or time out long WebSocket and NDJSON responses (set idle timeouts to several
  minutes); and
- add `Strict-Transport-Security`, and leave `Cache-Control: no-store` on `/xenon/` as the Hub
  sets it.

Do not proxy port 4724 through a TLS-terminating proxy. If a firewall appliance must sit in the
path, use layer-4 passthrough.

A minimal Caddy example (verify in your environment):

```
xenon.corp.example {
  tls /opt/xenon/tls/web.crt /opt/xenon/tls/web.key
  header Strict-Transport-Security "max-age=31536000; includeSubDomains"
  reverse_proxy 127.0.0.1:4723
}
artifacts.xenon.corp.example {
  tls /opt/xenon/tls/artifacts.crt /opt/xenon/tls/artifacts.key
  reverse_proxy 127.0.0.1:9000
}
```

Caddy passes WebSockets through and sets the `X-Forwarded-*` headers by default. Nginx needs the
`Upgrade` and `Connection` headers set by hand.

## 6. Node mutual TLS and certificates

- The **Hub's server certificate** for port 4724 should come from your enterprise CA, with the
  Hub's DNS name as a SAN (for example `xenon-nodes.corp.example`). Place it at
  `/opt/xenon/tls/hub.crt` and `hub.key` (mode 0600 for the key, owned by the container's user).
- A **private CA** is fine: copy its PEM to each Mac mini and pass
  `--env XENON_HUB_CA_FILE=/path/to/ca.pem` to the installer. Otherwise the Node trusts the
  system roots (push the CA to the System keychain with MDM).
- Each **Node's client certificate** is self-signed and generated by the Node on first start
  (`node-<name>.key.pem`, mode 0600). The Hub pins its SHA-256 at enrollment and requires it on
  every channel. There is no revocation route yet: to revoke a Node, re-enroll the name
  (`docs/spec/security.md`, gap 7). Record each Node's certificate fingerprint at enrollment in
  your CMDB, and alert on `node.certificate_mismatch` audit events.
- Rotation: certificates for the Hub's listener rotate by replacing the files and restarting the
  Hub. Calendar the expiry. Rotating a Node's identity is a re-enrollment.

## 7. Install the Node on the Mac mini [Mac mini Node]

Do this as the `xenon` standard user at the Mac, or over SSH while that user is logged in. Do not
use `sudo` (the installer refuses it; the service is that user's launchd agent).

1. **Prerequisites.** Xcode (needed by the iOS input runner, WebDriverAgent and the agent), Xcode
   command line tools, and Homebrew (the installer installs `adb`, `libimobiledevice` and
   `ideviceinstaller` with it). For an air-gapped or controlled network, point Homebrew at an
   internal mirror and pre-stage the formulae, or pass `--no-deps` and install them yourself from
   your software catalogue.
2. **Get the Node from a trusted source.** Use a release archive your pipeline built and signed,
   copied across by MDM or an internal artifact repository, rather than piping a script from the
   Internet into `bash`. Verify its checksum against `SHA256SUMS`:

   ```bash
   shasum -a 256 -c SHA256SUMS --ignore-missing
   ```

   If you build it yourself: `cargo build --release -p xenon-node` and
   `native/ios-capture/build-app.sh` on a build machine, not on the production mini.

3. **Issue an enrollment token.** An organisation admin opens the dashboard's Nodes page and
   issues a single-use token (valid one hour by default). Save it to a file only the `xenon` user
   can read, and delete it after install:

   ```bash
   umask 077
   read -rs -p 'Token: ' T && printf '%s' "$T" > ~/enroll.token && unset T
   ```

4. **Install.** Preview first with `--dry-run`; it changes nothing and prints every file it would
   write with the token redacted.

   ```bash
   bash scripts/install-node.sh \
     --archive ~/xenon-node-macos-universal.tar.gz \
     --hub-url https://xenon-nodes.corp.example:4724 \
     --enrollment-token-file ~/enroll.token \
     --env XENON_HUB_CA_FILE=/Users/xenon/corp-ca.pem \
     --dry-run
   # then run the same command without --dry-run
   shred -u ~/enroll.token 2>/dev/null || rm -P ~/enroll.token
   ```

   The token never goes on the command line or into a log; the settings go in `~/.xenon/node.env`
   (mode 0600), and the launchd plist only starts a wrapper that reads it.

5. **Pin the Node's identity.** The installer reuses the name `LocalHostName` (or the one you pass
   with `--name`). Use a stable name that follows your naming scheme, for example
   `lab-mini-01`.
6. **Automatic login for `xenon`** (System Settings, Users & Groups), per Section 2.2, so the
   agent returns after a reboot.
7. **Permissions that need a person at the Mac, once.** The first iOS stream asks for camera
   permission; allow it. To stop the prompt coming back on every upgrade, install with
   `--codesign-identity auto` after the Mac has an Apple Development certificate (Section 9), and
   run `security unlock-keychain` first if you install over SSH.
8. **Per-phone trust.** Each phone must be paired and allow USB debugging (Android) or trust the
   Mac and enable Developer Mode (iOS). Do this with a documented, supervised process, and keep
   the phones in a locked rack.

Pass other settings with `--env KEY=VALUE` (`XENON_*` or `RUST_LOG` only, never secrets). If your
phones are company-owned test devices, you can leave the cleanup defaults. On any phone that
carries personal data, run with `XENON_CLEANUP_KEEP='*'`, because the default clears third-party
app data at the end of every lease.

Check it is running and enrolled:

```bash
launchctl print gui/$(id -u)/dev.xenon.node | head
tail -f ~/.xenon/logs/node.log
```

The dashboard's Nodes page should show the Node `ONLINE` with its devices, and the Lab health page
should be clean.

## 8. Application-level security configuration

Set these in the dashboard once the Hub is up (sign in as `org_admin`).

- **Organisations and roles.** One organisation per tenant. Give people `viewer`, `engineer` or
  `org_admin` by least privilege. Keep `platform_admin` to two or three named people. Use service
  accounts with scoped API keys for CI, and a key limited to a team (`api_keys.team_id`) where a
  pipeline belongs to one team.
- **Pools and teams** (ADR-0020, ADR-0038). Put sensitive devices in a pool that lists only the
  owning team, which also hides them and their sessions from everyone else below org admin.
- **API keys.** One per consumer, named for the system, rotated on a schedule, and revoked on
  leaver or compromise. The `xenon` CLI takes its key from `XENON_API_KEY` or a 0600 key file,
  never a command-line argument.
- **Webhooks** (ADR-0028). The Hub refuses private and loopback targets unless
  `XENON_WEBHOOK_ALLOW_PRIVATE` is set. Leave it off, and allow-list the outbound destinations at
  the firewall.
- **AI features** (ADR-0043). Off by default. If you enable a provider, prefer one you host
  (Ollama or an internal gateway, which needs `XENON_AI_ALLOW_PRIVATE=1` for private addresses) or
  an enterprise-licensed endpoint. Sending screenshots to any model is a separate switch (the
  organisation's "send screenshots", or `XENON_AI_SCREENSHOTS=send`); leave it off unless
  legal and privacy have approved it, because screenshots can show anything on a phone.
- **Email** for invitations and resets: set `XENON_SMTP_URL` and `XENON_SMTP_FROM` for an
  internal relay. Links are never logged; there is no log fallback.
- **Audit** (ADR-0014). Export `GET /xenon/api/v1/audit` (NDJSON, `audit:read`) to your SIEM on a
  schedule, because the Hub's retention (`XENON_AUDIT_RETENTION_DAYS`) deletes old rows and
  someone with database access can drop the append-only trigger.
- **Network capture** (ADR-0034) decrypts HTTPS with the Node's own CA and is readable with
  `devices:control` only. Decide whether your policy permits it on production-like data, and keep
  `devices:control` narrow.

### 8.1 SSO with Microsoft Entra [Hub host, dashboard, Entra admin center]

People sign in through your Entra tenant (OpenID Connect, ADR-0044) and get the same session as a
password user. Access and role come from Entra App Roles; a person with no Xenon role is refused.
Do this after Section 5 works, because the Hub refuses SSO without an `https://` public URL.
Entra access is yours to grant; nothing here has been run against a real tenant by the project, so
finish with `docs/sso-manual-acceptance.md`.

**Entra app registration**

1. Register a new application in the tenant, **single tenant** (accounts in this organizational
   directory only). The Hub refuses `common`, `organizations` and multi-tenant registrations: the
   tenant must be a specific GUID, and one tenant serves one Xenon organisation.
2. Add a **Web** redirect URI: `https://<host>/xenon/api/v1/auth/sso/callback` (the dashboard shows
   it as "Redirect URI to register", as the Hub builds it from `XENON_PUBLIC_URL`, whichever
   address you opened the dashboard on). Not a single-page-application or mobile platform: the Hub
   is a confidential client.
3. Create one **client secret** and copy its value once (note its expiry date: sign-in stops when it
   expires, and you must paste a new one on the dashboard).
4. Under App roles, create three roles whose values are exactly `Xenon.Admin`, `Xenon.Engineer` and
   `Xenon.Viewer` (the defaults; the dashboard lets you rename them, which changes what the Hub
   looks for). Allowed member types: users and groups.
5. In Enterprise applications, set "Assignment required" (recommended; the Hub denies anyone
   without a role anyway) and assign people or groups to a role.
   Group-assigned roles arrive in the `roles` claim; group membership itself is never read. If
   someone holds several roles the highest wins. Never grants `platform_admin`.
6. Copy the Directory (tenant) ID and the Application (client) ID. Enforce MFA with Conditional
   Access on this application: the Hub has no second factor of its own.

**In the dashboard** (account menu, Single sign-on; needs `org_admin`)

0. **People who already have a local account.** An Entra sign-in never takes over a local account
   with the same email: it is refused `email_taken`. Before you turn SSO on, give each such local
   account another address (`xenon-hub admin set-email --email <current> --new-email <new>`, with
   `DATABASE_URL` set; it refuses an address in use and an SSO-managed user, and it cancels that
   account's pending reset and invite links), or remove the
   member, so their first Entra sign-in creates their SSO user. Keep your break-glass admins local.
1. Paste tenant ID, client ID and the client secret; check the three role names; set the session
   maximum (default 480 minutes, at most 10 080: 7 days) and the API-key maximum (default 90
   days). **Save.** The Hub fetches
   the tenant's discovery document; saving also stores the secret encrypted (needs
   `XENON_SECRETS_KEY`) and never shows it again.
2. **Test sign-in.** You go to Entra and come back to a page naming the role the Hub mapped, whether
   an address was found for a new account, and the claim names (never values). It creates no
   session. Your own account must hold an App Role, and Entra must send an address (the `email`
   claim, or a user name that looks like one) that no local account holds; otherwise the test does
   not count and the page says why. If your own local account has your Entra address, change it
   first (`xenon-hub admin set-email`), then test again.
3. **Enable.** Refused until one test succeeded. Changing the tenant, the client ID, the secret or
   a role name clears the test and turns SSO off: test and enable again (rotating the secret
   included). Changing local passwords or either maximum does not.

**Break-glass first, then turn local passwords off**

Until you do this, "Allow local passwords for people" stays on and password sign-in keeps working
next to SSO. To make Entra the only way in:

1. Keep "Allow local passwords" on. Flag at least one (better, two) org admins as break-glass:
   the Organisation page's Break-glass column, or `PUT /xenon/api/v1/users/<userId>/break-glass {"value": true}`. The account
   needs a local password and an active user, and must not be an SSO-created user. The lockout
   rule counts only break-glass members who are org admins, so at least one must be.
2. Then turn "Allow local passwords" off. The Hub refuses while no usable break-glass admin exists.
   People who are not break-glass can no longer sign in with a password, reset one or be invited
   (409 `sso_only`: assign an App Role in Entra instead), and their live password sessions are
   revoked. API keys, service accounts and the bootstrap key are unaffected.
3. Flagging an admin who already has a local password works with the rule on; one who has none needs
   local passwords allowed again for a while (a password is set through a reset link, which the
   rule refuses). Each break-glass sign-in is audited
   as `auth.sso.break_glass_login`; a break-glass password session lasts the local 7 days.

**Proxy requirements**

- `XENON_PUBLIC_URL=https://<host>` and `XENON_TRUST_PROXY=1` (Section 3.3's compose file sets both).
  The redirect URI comes from `XENON_PUBLIC_URL`, never from request headers.
- The proxy must set `X-Forwarded-Proto` (and `X-Forwarded-For`) on every request, overwriting
  whatever the client sent. If trust-proxy is on and no request has carried it since the Hub
  started, the Hub logs a warning once, `GET /xenon/api/v1/lab/health` shows it (`proxy.warning`),
  and nothing is redirected or refused yet, since every request looks like plain HTTP and a
  redirect would come straight back.
- With both set, and from the first request that carries `X-Forwarded-Proto`, a plain `http://`
  `GET`/`HEAD` is redirected (308) to the public origin; any other method over plain HTTP gets 403
  `https_required` and is never handled. HTTPS responses carry `Strict-Transport-Security`, except
  on the excluded paths below. Without trust-proxy the Hub warns at start and does not enforce,
  because it cannot tell proxied traffic from plain.
- Session cookies are `Secure` whenever `XENON_PUBLIC_URL` starts with `https://`, on every
  installation, SSO or not. A Hub people reach over plain HTTP while its public URL says `https://`
  cannot keep anyone signed in (the browser drops the cookie: a sign-in loop). Set the public URL to
  the address people really use.
- With SSO on and local passwords off, the Hub warns at start if `XENON_PUBLIC_URL` is not
  `https://`: Entra sign-in is refused then, and only break-glass admins can sign in.
- Not covered: `/xenon/health*`, `/wd/hub`, `/xenon/mcp` and the Node channels are left alone, and
  plain-HTTP WebSocket upgrades (the device screen socket) are neither redirected nor refused.
  Close port 80 and 4723 to users at the proxy and firewall; that is the real protection.

**If the dashboard loops or nobody can sign in after enabling HTTPS**

A redirect loop, or a sign-in that returns to the sign-in page, means the Hub and the proxy disagree
about HTTPS. On the Hub host: either unset `XENON_TRUST_PROXY` (enforcement and HSTS go off; cookies
stay `Secure`), or fix the proxy so it sets `X-Forwarded-Proto: https` on every request; check that
`XENON_PUBLIC_URL` is the address people use; then restart the Hub. `GET /xenon/health` stays
reachable throughout, and `GET /xenon/api/v1/lab/health` (`proxy`) says whether the header has been
seen since the restart. Browsers remember HSTS for a year: once it was sent, plain HTTP to that host
stays impossible from them, so fix forward to HTTPS rather than back to HTTP.

**Rate limits on sign-in with Microsoft**

The SSO routes have their own limiter, per client address: it counts only what looks like probing
(an unknown organisation, a sign-in nobody started), never people signing in, so a whole office
behind one address is fine. Starts are also bounded at 60 a minute per address. A limited browser
lands on the "not available right now" page and may try again after the `Retry-After` time.

**Which organisation people sign in to**

The sign-in page asks the Hub about one organisation by slug: `https://<host>/xenon/?org=<slug>`.
Without `?org=` it uses `default`, which is right for a single-organisation Hub whose organisation
slug is `default`. On a Hub with several organisations, give each organisation's people its own
link; an unknown slug and an organisation without SSO look the same. The slug is matched without
regard to case.

**Limits to know**

- Role removal in Entra takes effect at that person's next sign-in: their sessions in this
  organisation are revoked and the membership SSO created is deleted then. A leaver who never signs
  in again keeps their membership, live session (up to the session maximum) and API keys (until
  expiry). To cut access at once, first unassign their App Role (or disable the person) in Entra, then
  remove them in the Hub (`DELETE /xenon/api/v1/members/<userId>`): while they hold a role their
  next sign-in re-creates the membership. Removal is refused for the last org admin or last
  break-glass admin.
- Losing the App Role also takes the person off this organisation's device pools and teams; a role
  given again later grants neither. Each change SSO makes is audited (`member.join`,
  `member.role_change`, `member.remove`).
- User-owned API keys of SSO members expire within the API-key maximum (also while SSO is switched
  off, for instance between saving a new secret and testing it); service-account keys made by an
  SSO admin never expire. Review service accounts when an admin leaves.
- An SSO account is keyed on Entra's `(tenant, oid)`. If a local account already has the person's
  email, their first sign-in is refused (`email_taken`) until an admin runs
  `xenon-hub admin set-email` on the local account; there is no link step. Email and
  `preferred_username` are unverified claims. Users are global: on a Hub with several
  organisations, another organisation's tenant admin can give an Entra account any address and,
  by signing in first, hold it Hub-wide.
- Entra can demote or remove the only org admin whose membership SSO created. With local passwords
  off, break-glass admins remain; with local passwords allowed nothing guarantees one, so keep a
  local org admin (or an admin key) as well.
- Do not move a tenant from one organisation to another: the identity rows keep the old
  organisation, and the checks that rely on them then misjudge those people. On a Hub with several
  organisations, saving a tenant ID reserves it before any test, so its real owner gets
  `tenant_taken` until a platform admin removes the other row.
- Password sessions are local sessions: the SSO session cap applies at SSO sign-in and when a session
  switches organisation, not at direct password sign-in. A sign-in racing the policy change can keep
  one session. Live connections end within about 2 seconds of revocation, not at once.
- No SCIM, SAML or `XENON_BASE_PATH`: give the Hub its own hostname.

## 9. iOS signing in an enterprise

The repository currently signs the capture helper with the Mac's own Apple Development
certificate and the runners with a personal (free) team whose 7-day profiles the Node renews
(ADR-0022 iOS signing, `docs/spec/security.md` gap 8). For an enterprise lab that is a weak spot:
the profiles are tied to one Apple ID, free teams are limited to ten App IDs a week, and an
unattended Node can miss a renewal.

Recommendation: enrol the lab in the **Apple Developer Program** (organisation) and use a
managed Apple ID, so profiles last a year and App ID limits no longer bite. The repository does not
yet rely on that; if you decide to, update ADR-0022, `native/ios-input-runner` and
`native/ios-wda` in the same change. Until then, put the Node's renewal on the monitoring
checklist (Section 11) and keep the Apple ID's credentials in your secrets manager, never in the
repository.

## 10. Backup and recovery

Follow `docs/backup-and-restore.md` (ADR-0050). In short:

- **Postgres:** `scripts/backup/xenon-backup.sh --compose /opt/xenon/compose.yml --env-file
/opt/xenon/.env --dir /backups/xenon` every hour from cron or launchd, copied off the host
  (`--s3`), with an alert on `xenon_backup_last_success_timestamp_seconds` (`--status-file`).
- **Artifacts:** bucket versioning and replication, or a daily copy of the MinIO bucket taken after
  the database dump. **Also back up `MINIO_KMS_SECRET_KEY`** separately.
- **Hub secrets:** in the secrets manager, as Section 3.2. Restore the same `XENON_SECRETS_KEY`
  with the database.
- **Node identity** (`~/.xenon/node-<name>.json`, `*.key.pem`) and **config**
  (`~/.xenon/node.env`): not backed up. A Node enrolled before the dump reconnects after a restore;
  any other is re-enrolled with a new token.

`scripts/backup/xenon-restore.sh` restores a dump into an empty database and moves the lease
fencing-token sequence forward, which Nodes need to accept new leases. The runbook's after-restore
steps redo revocations made since the dump (from your SIEM's audit export) and re-enroll Nodes
that do not come back.

A Mac mini is cattle: keep the install in a script or MDM profile so a replacement takes under an
hour, and re-enroll it.

## 11. Monitoring and operations

- **Probes.** `GET /xenon/health/live` (also `/xenon/health`) says the process is up and looks at
  nothing else: use it for restarts (the image's `HEALTHCHECK` does). `GET /xenon/health/ready`
  answers 503 while the database is unreachable, the API failed to load or the Hub is shutting
  down, and 200 `degraded` while artifact storage is unreachable: use it for a load balancer or
  uptime alert. Both are open and answer only each check's name and `ok` or `failing`; results
  are reused for 2 seconds.
- **Lab health.** The Hub serves `/xenon/api/v1/lab/health`, `/utilisation`, `/alerts` and
  Prometheus text at `/xenon/api/v1/metrics` (ADR-0033), per organisation. Scrape it with an API
  key limited to `viewer`, and alert on Node offline (no heartbeat within 2 minutes), device
  degraded or quarantined, queue depth, and artifact storage errors. The 3-minute grace after a
  Hub start is deliberate.
- **Tracing.** Set `OTEL_EXPORTER_OTLP_ENDPOINT` on the Hub to send spans to your collector
  (ADR-0040).
- **Node host health.** Battery, storage and thermal are reported per device, and host resources
  per Node (ADR-0023). Add MDM checks for free disk on the mini and certificate expiry.
- **Logs.** Ship the Hub's container logs and the Node's `~/.xenon/logs/node.log`. Do not log or
  ticket signed URLs, tokens or enrollment tokens.
- **iOS profile renewal.** Alert if the Node's renewal fails (free team: 7 days).

### Patching and upgrades

1. **Staging first.** Keep a second Mac mini or VM and a copy of the database for upgrade tests.
2. **Nodes before the Hub.** A Hub quarantines the devices of a Node that cannot clean them
   (ADR-0013, amended 2026-12-18), so upgrade every Node to a release with `device.cleanup` first.
3. **Hub:** build and scan a new image, back up Postgres (`xenon-backup.sh`), `docker compose pull && up -d`. Migrations
   run at start. Roll back by restoring the backup and the previous image tag, since migrations
   are not reversible.
4. **Node:** drain the Mac (no running leases; ending leases returns devices through cleanup),
   then run the installer again with the new archive. Run it again to upgrade; `--uninstall`
   removes it.
5. **macOS:** patch with MDM during a window. Check the Xcode version against the iOS versions in
   the lab, because a new Xcode can break the XCTest runners. Test one Node first.
6. Keep Hub and Node versions compatible: Node protocol v1 adds only optional fields, so an older
   Node works with a newer Hub, but upgrade Nodes soon after.

## 12. Known limits to record in your risk register

From `docs/spec/security.md`, still open at the time of writing:

- One Hub process only; no high availability (sign-in rate limiting and revocation are in memory).
- No built-in TLS for people: the proxy in Section 5 is required.
- SSO is Microsoft Entra only (OIDC), and has not been exercised against a real tenant by the
  project: run `docs/sso-manual-acceptance.md` first. No SAML or SCIM. Removal in Entra applies at
  that person's next sign-in: they keep their membership, live session (8 hours by default) and API
  keys (90 days by default) until then, so for a leaver unassign the App Role in Entra, then remove the member in the Hub (refused for the last org admin or break-glass admin). Review
  service accounts when an admin leaves: their keys never expire. Details in Section 8.1.
- mTLS opt-in, no Node revocation route (re-enroll), Node key is a file, not in the keychain.
- Free-team iOS signing and un-notarized helpers (Section 9).
- Admin CLI changes reach open connections after about 2 seconds, not instantly.
- Auto-login on the Mac mini conflicts with FileVault (Section 2.2).

## 13. Acceptance checklist

Run this before the lab takes real work, and keep the output with the change record.

**Hub host**

- [ ] `https://xenon.corp.example/xenon/` loads with a valid certificate; `http://` redirects or is
      closed; port 4723 and 9000 are not reachable from the user network except through the proxy.
- [ ] `nc -vz <hub> 5432` and `nc -vz <hub> 9000` fail from the lab VLAN (Postgres and MinIO are not
      exposed).
- [ ] The Hub started with `NODE_ENV=production`, and an unauthenticated
      `curl https://xenon.corp.example/xenon/api/v1/devices` returns 401.
- [ ] The bootstrap `XENON_API_KEY` is removed from the running config
      (`docker compose exec hub env | grep -E 'XENON_API_KEY|XENON_NODE_TOKEN'` prints nothing).
- [ ] `curl -i https://xenon.corp.example/socket.io/` answers 404 (the legacy Socket.io server is
      gone since 0.2.0), and a WebSocket upgrade to a path no channel serves is refused with 404.
- [ ] The Hub log shows no warning about Node channels running without TLS client certificates
      (the exact wording is not verified; check the start-up log for any such warning).
- [ ] Hourly backups run and alert when stale; the newest dump restores with `xenon-restore.sh`
      into a scratch Postgres and MinIO, a scratch Hub starts on it, and an artifact downloads.

**SSO** (skip if you did not enable it; record results in `docs/sso-manual-acceptance.md`)

- [ ] A person holding `Xenon.Admin` signs in with Microsoft and gets the admin role; one holding
      `Xenon.Viewer` gets viewer.
- [ ] A person with no Xenon App Role is refused and no user is created for them.
- [ ] After a role is removed in Entra, that person's next sign-in is denied and their sessions in
      the organisation are revoked.
- [ ] Password sign-in is refused (the same answer as a wrong password) for a person who is not
      break-glass, once local passwords are off.
- [ ] `http://xenon.corp.example/xenon/` is redirected (308) or refused, and a plain-HTTP `POST` gets 403.
- [ ] A break-glass admin still signs in with a password.
- [ ] An API key created by an SSO user has an expiry no later than the API-key maximum.

**Mac mini Node**

- [ ] The `xenon` account is a standard user; `labadmin` is the only admin, and SSH is key only.
- [ ] Firewall, stealth mode and `pf` are on; only SSH from the jump host is open inbound.
- [ ] The Node shows `ONLINE` in the dashboard with the expected certificate fingerprint recorded.
- [ ] **Reboot test:** reboot the mini with nobody logged in. Confirm the Node, and an iOS
      stream, return without a person. (Also confirm after a power cut with `pmset autorestart`.)
- [ ] A throwaway Android and iOS phone each: lease, an Appium session through `/wd/hub`, a
      screen stream, a recording uploaded to MinIO, and cleanup back to `AVAILABLE`.
- [ ] An attempt to connect with the wrong Node certificate is refused and audited
      (`node.certificate_mismatch`).
- [ ] Network egress from the device Wi-Fi cannot reach the corporate VLAN.
- [ ] The Node's token file and `~/enroll.token` are gone; `~/.xenon/node.env` is mode 0600.

**Operations**

- [ ] Alerts fire for a Node unplugged, a device quarantined, and Hub down.
- [ ] Audit export reaches the SIEM.
- [ ] Runbooks exist for: Hub restore, Node replacement (re-enrol), certificate renewal, key
      rotation, and an iOS profile renewal failure.
- [ ] The risk register lists Section 12 with an owner for each item.
