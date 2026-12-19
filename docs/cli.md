# The `xenon` command-line client

`xenon` is a client for a Xenon Hub's REST API: it lists devices and Nodes, starts, waits for
and ends sessions, reserves devices, uploads and installs apps, and reads what a session left
behind. It is built on the Hub's OpenAPI document, `packages/cli/openapi/xenon-v1.yaml`.

It needs Node.js 18 or newer and an API key (`xk_...`) of the organisation you work in. An org
admin or engineer creates one on the dashboard's Account page or with
`POST /xenon/api/v1/api-keys`; an engineer's key is enough for everything below.

## Install

The package is not published yet; build it from this repository:

```bash
pnpm install
pnpm --filter @xenon-device-management/cli build
node packages/cli/dist/cli.js --help
```

To have `xenon` on your `PATH`:

```bash
npm install --global ./packages/cli
```

## Configure

| What        | Where it comes from                                                                |
| ----------- | ---------------------------------------------------------------------------------- |
| Hub address | `--hub <url>`, else `XENON_HUB_URL`. Scheme and host only, e.g. `https://hub.corp` |
| API key     | `--api-key-file <path>` or `XENON_API_KEY_FILE`, else `XENON_API_KEY`              |

```bash
export XENON_HUB_URL=https://hub.example.com
export XENON_API_KEY=xk_...
xenon whoami
```

The key is never accepted on the command line (other users of the machine can read it there)
and never in the Hub address; `--api-key` and an address with a user, password, query or path
are refused. A key file must be readable by you alone (`chmod 600`), or it is refused. The key
is sent only to the Hub, in the `X-Xenon-API-Key` header: redirects are not followed, uploads and
downloads go to object storage without it, and nothing the CLI prints contains the key or a
signed storage URL. Over plain `http://` to another machine the CLI warns on every run.

## Commands

Every command takes `--json` (print the Hub's answer as JSON instead of a table) and `--help`.
Lengths of time are written with a unit: `90s`, `10m`, `2h`.

| Command                                                                   | What it does                                              |
| ------------------------------------------------------------------------- | --------------------------------------------------------- |
| `xenon whoami`                                                            | Who the key is, its organisation, role and permissions    |
| `xenon devices list [--platform android\|ios] [--available]`              | Devices, their state and who holds them                   |
| `xenon nodes list`                                                        | Nodes and whether they are online, degraded or offline    |
| `xenon devices reserve <udid> --for 2h [--reason <text>]`                 | Reserve a device for yourself, or extend your reservation |
| `xenon devices release <udid>`                                            | Release a reservation                                     |
| `xenon reservations list`                                                 | Active reservations                                       |
| `xenon sessions start [selectors] [--wait 5m]`                            | Ask for a device                                          |
| `xenon sessions wait <id> [--timeout 10m]`                                | Wait for a queued request to get its device               |
| `xenon sessions get <id>`                                                 | Where a session stands                                    |
| `xenon sessions list [--status failed] [--build <name>]`                  | Past and running sessions, newest first                   |
| `xenon sessions renew <id> [--ttl 10m]`                                   | Extend the lease                                          |
| `xenon sessions end <id> [--failed] [--reason <text>]`                    | End a session, or cancel a queued request                 |
| `xenon sessions commands <id> [--all] [--failed]`                         | The command timeline of an Appium session                 |
| `xenon sessions failure <id>`                                             | Why a session failed: category and likely cause           |
| `xenon apps list [--platform ios] [--package <id>]`                       | The app library                                           |
| `xenon apps upload <file.apk\|file.ipa\|app.zip>`                         | Upload an app (nothing is sent if it is already there)    |
| `xenon apps install\|uninstall\|launch\|terminate <appId> --session <id>` | Act on the device a session holds                         |
| `xenon apps delete <appId>`                                               | Remove an app and its file                                |
| `xenon artifacts list [--session <id>] [--kind video]`                    | Screenshots, videos, logs                                 |
| `xenon artifacts download <id> [--output <path>] [--force]`               | Save an artifact, checked against its recorded checksum   |
| `xenon builds info --build <name> [--from-ci] [--commit ...]`             | Where a build came from (commit, branch, PR, CI run)      |
| `xenon builds report <file>... --build <name> [--variant <v>]`            | Upload JUnit XML or JSON test reports                     |
| `xenon builds tests --build <name> [--status <s>] [--all]`                | A build's tests, failed first; exit 1 when one failed     |

### Choosing a device for `sessions start`

- `--platform android|ios`, `--os-version 14`, `--udid <udid>` (repeat for "any of these").
- `--cap key=value` for any other capability, repeated. A value that is JSON is taken as JSON:
  `--cap xenon:record=true`, `--cap 'xenon:tags=["smoke"]'`, `--cap xenon:pool=release`.
- `--caps file.json` for a whole capabilities object; flags win over the file.
- `--ttl 10m` (lease length; renew before it runs out), `--queue-timeout 5m` (how long the Hub
  keeps the request queued), `--priority 5`.
- `--wait 5m`: stay until the device is granted. If none is granted in that time the CLI cancels
  the queued request, so no device is granted later to nobody, and exits 4.

Without `--wait` a request that has to queue prints `QUEUED` and exits 0; follow it with
`xenon sessions wait <id>`. A lease runs out unless it is renewed: a job longer than `--ttl`
must call `xenon sessions renew`.

## Test results

Three commands tell the Hub how a build went and read it back. `--build <name>` names the build
(default: `XENON_BUILD`); neither given is a usage error (exit 2).

- `xenon builds info [--from-ci] [--commit <sha>] [--branch <b>] [--pr <n>] [--repository <owner/name>] [--run-url <https url>] [--provider <p>]`
  stores the build's source. `--from-ci` reads the CI provider's variables (below); a flag wins
  over it, field by field. `--pr` must be a positive whole number. Nothing to send is exit 2.
- `xenon builds report <file>... [--variant <v>]` uploads each file in its own request: a `.json`
  file as the Hub's JSON report form, anything else as JUnit XML. It prints what each matched and
  created, and never the file's content. A `429` is waited out (its `Retry-After`, at most 60 s)
  and the file retried up to 3 times. A refused file (`400`, `413`, `415`, a file it cannot read,
  or a `429` that kept coming) does not stop the rest; the exit code is then 1. A Hub that cannot
  be reached stops the run and lists the files not tried (exit 1). A refused key (401, 403) stops
  it too with exit 3, after printing what the earlier files stored (`--json` included). A test
  with several variants in the build that the upload names none for is not stored: the file's
  line says `ambiguous <n>` (`ambiguous <n> (first 50 listed)` when the Hub named only 50 of
  them), the ids are printed on stderr with the hint to upload one report file per platform with
  `--variant <name>` from the start, the rest of the file is stored, and the exit code is 1. To
  finish a partial upload, send a file holding only the listed tests with `--variant <name>`:
  sending the whole file again duplicates the tests the first upload already stored (its report
  differs, so those attempts are no longer free).
- `xenon builds tests [--status <verdict>] [--all] [--json]` pages through the build's tests
  (200 a page) and prints test id, variant, verdict (`flaky` marks a test that failed and later
  passed), attempts and the devices the newest attempt used. By default only `failed`, `unknown`,
  `not_run` and `running` variants are shown; `--all` adds the rest. `--status` is sent to the
  Hub and shows that verdict only. `--json` prints the rows as the Hub sent them.

A test can run in several **variants** (a device model, an OS, a configuration); each variant has
its own verdict, and `--variant` names the one a report's tests belong to when they do not say.
The variant defaults to the platform of the test's sessions, so **a build that ran on more than one
platform uploads once per platform, with `--variant` from the start** (`android`, `ios`, or the suite's own
variant names): a report that names none cannot say which platform's result it holds. With
WebdriverIO, give each platform's reports their own file names through the JUnit reporter's
`outputFileFormat` (for example `junit-android-*.xml` and `junit-ios-*.xml`).
Do not send one variant-less file first and the same file again with `--variant`: the second
report differs, the attempts the first stored are no longer free, and the tests are stored again
as new attempts. To finish a partial upload, send a file holding only the tests the Hub listed
as ambiguous, with `--variant <name>`.

`builds tests` starts again, at most five times, when a verdict changes while it reads the pages,
and then fails rather than leave a test out.

It exits 1 when any fetched variant's newest attempt is `failed`, else 0, so a CI step can gate on it. It decides over what was fetched, not what is shown. `--status` keeps a test with any variant of that verdict, so a test with a
passed and a failed variant is fetched and still fails the gate; the filter is a way to look, not
to hide a failure from the gate. A report file is at most 10 MiB; the Hub accepts 30 uploads
a minute per organisation.

`--from-ci` reads, for the first provider found (GitHub, GitLab, Jenkins, Azure DevOps, in that
order; an empty variable counts as unset). A value the Hub would refuse (a commit that is not 7 to
64 hex characters, a branch or repository over 200 characters, a run link that is not `https`, has
a user name or password or is over 2000 characters) is left out with a line on standard error
naming the field, never its value:

| Provider | Detected by      | Commit                | Branch                                    | Pull request                           | Repository              | Run link                                                                                  |
| -------- | ---------------- | --------------------- | ----------------------------------------- | -------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------- |
| github   | `GITHUB_ACTIONS` | `GITHUB_SHA`          | `GITHUB_HEAD_REF`, else `GITHUB_REF_NAME` | `GITHUB_REF` as `refs/pull/<n>/merge`  | `GITHUB_REPOSITORY`     | `GITHUB_SERVER_URL`/`GITHUB_REPOSITORY`/actions/runs/`GITHUB_RUN_ID`                      |
| gitlab   | `GITLAB_CI`      | `CI_COMMIT_SHA`       | `CI_COMMIT_REF_NAME`                      | `CI_MERGE_REQUEST_IID`                 | `CI_PROJECT_PATH`       | `CI_PIPELINE_URL`                                                                         |
| jenkins  | `JENKINS_URL`    | `GIT_COMMIT`          | `GIT_BRANCH`                              | `CHANGE_ID`                            |                         | `BUILD_URL`                                                                               |
| azure    | `TF_BUILD`       | `BUILD_SOURCEVERSION` | `BUILD_SOURCEBRANCHNAME`                  | `SYSTEM_PULLREQUEST_PULLREQUESTNUMBER` | `BUILD_REPOSITORY_NAME` | `SYSTEM_COLLECTIONURI` + `SYSTEM_TEAMPROJECT` + `_build/results?buildId=` `BUILD_BUILDID` |

## Exit codes

| Code | Meaning                                                                                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Done                                                                                                                                                                                      |
| 1    | The Hub refused, the session failed, a file did not verify, or the Hub was not reachable; `builds report`: a file refused, or a test left out as ambiguous; `builds tests`: a test failed |
| 2    | Bad arguments or configuration; nothing was sent                                                                                                                                          |
| 3    | The key was refused (401) or lacks the permission (403)                                                                                                                                   |
| 4    | No device in the time allowed (`--wait`, `sessions wait`, or the Hub's queue timeout)                                                                                                     |
| 130  | Stopped by Ctrl-C; 143 by SIGTERM. A wait cancels its queued request first                                                                                                                |

Results go to standard output, everything else (errors, warnings) to standard error, so
`--json` output can be piped as it is.

## A CI job

For one step that does the usual of this, see [Running tests from CI](ci.md). By hand:

```bash
set -uo pipefail
APP=$(xenon apps upload build/app-debug.apk --json | jq -r .app.id) || exit $?
BUILD="ci-$(date +%Y%m%d-%H%M%S)"

# The suite connects to the Hub's /wd/hub with appium:app "$XENON_APP" and xenon:build "$BUILD".
STATUS=0
XENON_APP="xenon://$APP" XENON_BUILD="$BUILD" ./run-tests.sh || STATUS=$?

if [ "$STATUS" -ne 0 ]; then
  mkdir -p artifacts
  for SESSION in $(xenon sessions list --build "$BUILD" --status failed --json | jq -r '.sessions[].id'); do
    xenon sessions failure "$SESSION"
    xenon sessions commands "$SESSION" --all --failed
    for id in $(xenon artifacts list --session "$SESSION" --json | jq -r '.items[].id'); do
      xenon artifacts download "$id" --output artifacts/
    done
  done
fi
xenon builds info --from-ci
# One upload per platform: each report names its variant.
xenon builds report reports/junit-android-*.xml --variant android
xenon builds report reports/junit-ios-*.xml --variant ios
exit "$STATUS"
```

`appium:app: xenon://<app id>` (or the bare id) names that exact library build: the Hub refuses an
app the key cannot see or that cannot run where the test asks before any phone is leased, and the
phone's Node downloads the build and checks it, so Appium installs it as it would a local file.
The key needs `artifacts:read` with `sessions:create`; the signed download address never reaches
Appium or the test (ADR-0060). A Node uploads a session's video and device log after the session
ends, so they can take a few seconds to appear in the list.

Without Appium, take a device with `xenon sessions start` and put the build on it with
`xenon apps install <appId> --session <id>` (which needs `devices:control`).

## What it does not do

- Run tests. Appium tests connect to the Hub's `/wd/hub` themselves; submitting test files
  needs the native test format (XEN-121).
- Administer the Hub. Creating the first key or user, and reset links, stay with the Hub's own
  admin command (`node packages/hub/dist/index.js admin ...`, see `AGENTS.md`): it works on the
  database directly, which is what makes it usable before any API key exists and when nobody
  can sign in. `xenon` only ever talks to the API with a key.
- Everything else in the API (pools, webhooks, lab health, session groups, SDK leases): described
  in the OpenAPI document, not yet wrapped in commands.

## The OpenAPI document

`packages/cli/openapi/xenon-v1.yaml` is OpenAPI 3.1 and describes every route under
`/xenon/api/v1`, plus the reservation routes at `/xenon/api/reservation`: parameters, bodies,
answers, errors, the credential schemes (API key header or bearer; session cookie with
`X-Xenon-CSRF` on writes) and, in `x-xenon-permissions` on each operation, the permissions it
needs (an empty list: any member of the organisation). It is a file in the repository; the Hub
does not serve it.

It is kept true by tests, not by hand:

- `packages/hub/test/openapi/openapi-routes.spec.ts` builds a Hub and compares its real routes
  with the document, both ways. **A new, renamed or removed v1 route fails `pnpm test` until the
  document is changed with it.**
- `packages/cli/test/spec.spec.ts` checks that every operation the CLI calls is in the document.
