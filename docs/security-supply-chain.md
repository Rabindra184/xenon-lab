# Supply chain: dependency scanning and SBOMs

XEN-157, catalogue SEC-013 and SEC-014. This page covers what is scanned, where the SBOMs and
provenance of a release are, and how to triage a finding.

## What is scanned, and what fails

`.github/workflows/supply-chain.yml` runs on every pull request to `main`, on every push to
`main`, and daily at 05:17 UTC, because advisories are published without a commit. Each job
fails on a **HIGH or CRITICAL** finding that has not been triaged.

| Job            | Tool                            | What                                                                                                                                 | Triage list         |
| -------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| `dependencies` | Trivy (`trivy fs`)              | `pnpm-lock.yaml` (dev dependencies included: they run in CI and on developers' machines) and `Cargo.lock`. `spikes/` is not scanned. | `.trivyignore.yaml` |
| `cargo-deny`   | cargo-deny (`deny.toml`)        | Rust: RustSec advisories (vulnerable, unmaintained, unsound, yanked), licences (permissive allow-list), registries and git sources   | `deny.toml`         |
| `hub-image`    | Trivy (`trivy image`)           | The Hub image built from `docker/hub.Dockerfile`: Debian packages and the npm packages in it. Gates on findings that have a fix.     | `.trivyignore.yaml` |
| `ignore-lists` | `scripts/check-scan-ignores.sh` | Every triage entry has a reason and an expiry date, and none has expired                                                             | —                   |

Unfixed OS findings in the image are listed in the job summary but do not fail it. Nothing in
the image can be changed to clear them, and Renovate moves the base image when Debian ships a
fix.

Trivy is installed from its GitHub release by `scripts/install-trivy.sh`, checked against a
SHA-256 pinned in the workflow, rather than through a third-party action. To change its
version, update `TRIVY_VERSION` and `TRIVY_SHA256` in `supply-chain.yml` and `docker.yml`
together.

**Gradle** (`native/android-agent`) has no lockfile, so no scanner can read its graph. It
declares three `androidTest` libraries (`androidx.test`), which go into the test APK only.
Renovate keeps them current. A vulnerability scan for them would need Gradle dependency locking
first.

### Running the scans locally

```bash
trivy fs --scanners vuln --include-dev-deps --severity HIGH,CRITICAL --ignorefile .trivyignore.yaml --skip-dirs spikes --skip-dirs node_modules .
cargo deny check
docker build -f docker/hub.Dockerfile -t xenon-hub:scan . && trivy image --severity HIGH,CRITICAL --ignore-unfixed --ignorefile .trivyignore.yaml xenon-hub:scan
scripts/check-scan-ignores.sh
pnpm audit --audit-level high   # a second opinion: the GitHub advisory database, not Trivy's
```

`pnpm audit` and Trivy read different databases and sometimes disagree. The gate is Trivy. A
finding only `pnpm audit` reports is triaged in `.trivyignore.yaml` all the same, so the
decision is written down in one place.

## Triage: fix first

When a gate fails:

1. **Fix it if a fix exists within the major version already in use.** For a direct
   dependency, bump it. For a transitive one, add a `pnpm.overrides` entry in the root
   `package.json` scoped to the vulnerable range, for example
   `"fast-uri@>=3.0.0 <3.1.9": "^3.1.9"`, never a bare package name that could jump a major.
   For Rust, run `cargo update -p <crate>`. Then run `pnpm test` / `cargo test`.
2. **A major-version bump** is a change of its own. Make it when it is small. Otherwise triage
   the finding and open the upgrade as a task.
3. **Triage** only with a reason a reviewer can check: the code is unreachable (name the
   file), the package is dev-only and never shipped, or there is no fix in this major and the
   exposure is bounded (say how).
   - **`.trivyignore.yaml`**: `id` (the CVE or GHSA Trivy prints), `purls` (the exact package
     and version, so a later version is not silently covered), `statement`, and `expired_at`
     (`YYYY-MM-DD`, at most about three months out).
   - **`deny.toml`**: `[advisories] ignore`, one `{ id, reason }` per line, the reason ending
     in `(review YYYY-MM-DD)`.

When an entry expires, Trivy stops honouring it and `check-scan-ignores.sh` fails CI. The
finding is then fixed, or re-triaged with a new reason and date in a reviewed pull request. An
entry is never extended without a fresh look.

Renovate (`.github/renovate.json`) opens vulnerability-fix pull requests at any time (GitHub
alerts and OSV), and weekly update pull requests for npm, Cargo, Gradle, Dockerfiles and
GitHub Actions.

## Pinned actions and images

Every `uses:` in `.github/workflows/` names a full commit SHA, with the version in a comment.
`dtolnay/rust-toolchain` is pinned to a commit of `master`, and the workflow sets
`toolchain: stable` explicitly. Renovate (`helpers:pinGitHubActionDigests`) proposes new SHAs.
These pull requests are not auto-merged: a new SHA is new third-party code running with the
workflow's token. Renovate's `docker:pinDigests` does the same for the Dockerfiles' base
images.

## SBOMs and provenance of a release

The SBOMs use **CycloneDX** (JSON, spec 1.6). CycloneDX is built for security tooling:
vulnerability and VEX data sit in the same model, and Trivy, Grype and OWASP
Dependency-Track read it directly. It is also the native output of the two generators used
here, `cargo-cyclonedx` and Trivy. SPDX is the stronger choice for licence-compliance
exchange, which Xenon does not need today; Trivy can produce SPDX from the same input if a
customer asks.

Every release (`v*` tag) has these assets on its GitHub release (the two image SBOMs only from
the first release after v0.3.0: until then the image push failed, so there are no images):

| Asset                                    | What it describes                                                                                                                        | Made by                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `xenon-node-<platform>.cdx.json`         | The Rust crates linked into that archive's `xenon-node`, resolved for its targets (both for `macos-universal`); normal dependencies only | `scripts/node-sbom.sh` (cargo-cyclonedx), `release.yml` |
| `xenon-hub-image-linux-<arch>.cdx.json`  | The pushed Hub image, by digest, for `amd64` and `arm64`: Debian packages and npm packages                                               | `trivy image`, `docker.yml`                             |
| `xenon-node-image-linux-<arch>.cdx.json` | The pushed Node container image, likewise                                                                                                | `trivy image`, `docker.yml`                             |

The archive SBOM is generated from the lockfile, because a static Rust binary carries no
package metadata a scanner could read back. It does not describe the rest of the archive: the
Android agent APKs (the `xenon-shaper` crate and Gradle's `androidTest` libraries) and, on
macOS, `XenonCapture.app` (Apple frameworks only). The SBOM assets are not in `SHA256SUMS`,
which stays the installer's contract (ADR-0021). Their provenance is attested instead.

To check a release yourself:

```bash
trivy sbom xenon-node-linux-x86_64.cdx.json                                   # known vulnerabilities in it today
```

**Build provenance** (SLSA, signed with GitHub's Sigstore instance through
`actions/attest-build-provenance`) is recorded for each Node archive and its SBOM, the two
Android agent APKs, and each pushed image, where it is also pushed to the registry. The
repository is public, so this costs nothing. To verify:

```bash
gh attestation verify xenon-node-linux-x86_64.tar.gz --repo <owner>/<repo>
gh attestation verify oci://ghcr.io/<owner>/<repo>/hub:<tag> --repo <owner>/<repo>
```

In the `oci://` address the owner and repository are lowercase, as the registry requires
(`ghcr.io/rabindra184/xenon-lab/hub`). The images are tagged with the release and `latest`; a
pre-release tag does not move `latest`.

`scripts/install-hub.sh` runs the Hub image of one release tag with that release's
`docker-compose.yml`. It trusts HTTPS to GitHub and the registry and verifies no checksum or
attestation itself, so verify the image as above first if that matters. PostgreSQL and MinIO are
third-party images named by the compose file (`postgres:16-alpine`, Chainguard's `minio:latest`);
they are not scanned or pinned here.

## Findings when this was introduced (2026-12-01)

- **npm**: `pnpm audit` reported 69 high and 2 critical. All but three were cleared by
  in-range lockfile updates, `pnpm.overrides` within the same major (`@grpc/grpc-js`,
  `protobufjs`, `fast-uri`, `body-parser`, `proxy-addr`, `brace-expansion`, `browserslist`,
  `form-data`, `js-yaml`, `nanoid`, `postcss`, `source-map-js`, `serialize-javascript`), and
  three bumps: `nodemailer` 7.0.13 → 10.6.2 (its breaking changes, Node 20 and TLS checks on
  fetched URLs, do not touch `LinkMailer`), `sharp` 0.34 → 0.35 (needs Node ≥ 20.9; the
  root `engines` now says so), and `@xmldom/xmldom` / `ws` patch releases. Three are triaged in
  `.trivyignore.yaml`: the OpenTelemetry Jaeger propagator (only with
  `OTEL_PROPAGATORS=jaeger`), zod 3 (MCP tools only, bounded bodies, every array capped) and
  Vite's dev server (dev only). Each needs a major upgrade of its own.
- **Rust**: no vulnerabilities. Two crates are flagged unmaintained, and both are triaged in
  `deny.toml`: `chrono` (a direct dependency, with no known vulnerability) and
  `unsafe-libyaml` (through `serde_yaml`, which parses only operator-written `run-test`
  files). All licences are permissive.
- **Hub image**: on `node:20-slim` there were 25 fixable HIGH/CRITICAL Debian findings (gnutls,
  perl, pcre2, zlib, pam, apt...), because that tag stopped receiving updates when Node 20
  reached end of life. There were also about 50 in the npm CLI's own bundled packages and in the
  global `pnpm@9` left in the image. The image then moved to `node:22-slim` (now
  `node:24-slim`, the LTS) and runs `apt-get upgrade`, which leaves no fixable Debian
  finding. CI keys that layer by day (`APT_REFRESH`), so its build cache never holds back a
  Debian fix for longer than a day.
  pnpm is removed in the layer that used it. The npm CLI's bundled packages (brace-expansion,
  ip-address, pacote, picomatch, sigstore) are triaged, scoped to npm's own directory: the Hub
  runs npm only as `npx prisma migrate deploy`, which fetches nothing.
- **Left for later**: pnpm 9 itself has HIGH advisories fixed only in pnpm 10 and 11
  (`packageManager` in `package.json`, used by CI and the image build). It is a build tool, not
  in any lockfile or shipped image, so no gate sees it. Moving to pnpm 10 changes how install
  scripts run (Prisma, sharp), so it is its own change.

## Cleared in v0.5 (2026-12-18)

Every entry `.trivyignore.yaml` held was cleared. (Prisma 6 has since added one, for
`deepmerge-ts`; the file says why.)

- **OpenTelemetry 2.x** (2.12.2 and 0.223.3) carries the fixed Jaeger propagator. **zod 4**
  replaces zod 3; every package that used zod 3 accepts 4 as a peer. Vite moved to 6.4.6, then
  8, in their own changes.
- **Hub image**: Node 24 (`node:24-slim`), as in CI. The image has not shipped npm since it
  started calling Prisma's binary directly, so the nine entries scoped to npm's own directory
  matched nothing and were removed after a scan of the image with no ignore file found no HIGH
  or CRITICAL finding.
- **pnpm 10.34.10** replaces 9.0.0 everywhere it is installed (`packageManager`, the image build,
  the `xenon-test` action). It runs a dependency's install script only when `pnpm.onlyBuiltDependencies`
  in the root `package.json` names it: Prisma's. A new dependency that needs its
  install script must be added there; pnpm prints the ones it skipped.
