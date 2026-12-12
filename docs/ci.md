# Running tests from CI

`packages/cli/ci/xenon-run.sh` runs your test command against a Hub and sends the Hub the results,
so a CI job needs one step. On GitHub Actions it is wrapped as the `xenon-test` action. Your tests
still connect to the Hub's `/wd/hub` themselves and put `XENON_BUILD` in `xenon:build`.

The runner must reach the Hub. A Hub on a private network needs a self-hosted runner.

## GitHub Actions

```yaml
- uses: actions/checkout@v4
- uses: Rabindra184/xenon-lab/.github/actions/xenon-test@main # pin a commit SHA
  with:
    hub-url: https://hub.example.com
    api-key: ${{ secrets.XENON_API_KEY }}
    command: gradle test
    app: app/build/outputs/apk/debug/app-debug.apk
    reports: build/test-results/test/*.xml
    variant: android
```

| Input     | What it is                                                                       |
| --------- | -------------------------------------------------------------------------------- |
| `hub-url` | The Hub's address, scheme and host only (required)                               |
| `api-key` | An engineer's API key, from a secret (required). Your test command can read it   |
| `command` | The test command, run with `bash` in the job's working directory (required)      |
| `app`     | An app file uploaded to the library first; tests get `XENON_APP=xenon://<id>`    |
| `reports` | JUnit XML or JSON reports, as patterns separated by spaces or lines              |
| `variant` | The variant the reports belong to; needed when one build runs on several         |
| `build`   | The build's name; by default `<repository>-<run id>-<attempt>`, one for a matrix |

Report your tests one way. A suite that reports them while it runs (`xenon:testCase`, or
`xenon: startTest` / `endTest`, as the Kotest example does) needs no `reports`. A report only joins
those results when it names each test exactly as the suite did (`<classname>#<name>` from JUnit
XML, ADR-0061); otherwise every test is shown twice, once from the run with its phone and once
from the report without one. Gradle's XML for Kotest names a test by its last block only, so it
never matches.

The output `build` is the build's name. The job summary shows the result, a link to the build's
page and its failing tests (the first 100).

The action builds the `xenon` client from its own checkout (it is not published to a registry), so
the runner needs Node.js 20 or newer, `npx` and access to the npm registry.

## Any other CI

Check out this repository, build the client once, then run the script:

```bash
pnpm install --frozen-lockfile --filter @xenon-device-management/cli
```

```bash
pnpm --filter @xenon-device-management/cli build
```

```bash
XENON_HUB_URL=https://hub.example.com XENON_REPORTS='build/test-results/test/*.xml' \
  bash packages/cli/ci/xenon-run.sh 'gradle test'
```

The key comes from `XENON_API_KEY` or a `XENON_API_KEY_FILE`, as for the client (`docs/cli.md`).
With a key file the test command gets the file's path, made absolute, and the key only if you also
set `XENON_API_KEY`: your tests read the file (the Kotest example does). Outside a CI the script recognises (GitHub,
GitLab, Jenkins, Azure DevOps), it sends no build information and says nothing about it.
`XENON_APP_FILE`, `XENON_REPORTS`, `XENON_VARIANT` and `XENON_BUILD` are the inputs above. Without
`XENON_BUILD` the name comes from the GitLab pipeline or the Jenkins build tag. The script needs
`bash` and Node.js; it does not run in a Windows shell without bash.

## What it does, and how it ends

1. Uploads the app, if one is given. If that fails, no test runs.
2. Runs the command with `XENON_BUILD` (and `XENON_APP`) set, with `bash -eo pipefail`: any line
   of it that fails ends it as failed.
3. Uploads the reports, also when tests failed, then stores the commit, branch and run link.

The step exits with the test command's status. When the tests passed but the reports could not be
stored, or `reports` matched no file, it exits 1 (3 for a refused key). A path with a space in it
cannot be named in `reports`, and `**` needs bash 4 or newer (macOS ships 3.2): the step refuses it
there before running anything. Storing the build's source never fails the step. Without a Hub
address or a key nothing runs (exit 2).

Each report file is its own upload and the Hub takes 30 a minute per organisation, so a suite that
writes hundreds of files spends minutes uploading them.

A job that is cancelled sends nothing. Sessions the tests left open end when their lease or idle
time runs out.
