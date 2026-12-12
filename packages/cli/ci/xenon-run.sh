#!/usr/bin/env bash
# Runs a test command against a Xenon Hub from CI and tells the Hub how it went (docs/ci.md).
#
#   XENON_HUB_URL=... XENON_API_KEY=... XENON_REPORTS='build/test-results/test/*.xml' \
#     xenon-run.sh 'gradle test'
#
# Exits with the test command's status; when the tests passed, with 1 or 3 if the results could
# not be sent. Never prints the key.
set -uo pipefail

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  echo 'usage: xenon-run.sh <test command, as one argument>' >&2
  exit 2
fi
TEST_COMMAND=$1
CLI=${XENON_CLI:-"$(cd "$(dirname "$0")" && pwd)/../dist/cli.js"}
if [ ! -f "$CLI" ]; then
  echo "xenon-run: no CLI at $CLI: build it with 'pnpm --filter @xenon-device-management/cli build'" >&2
  exit 2
fi
xenon() { node "$CLI" "$@"; }

# Said now, not after the suite has run and its results have nowhere to go.
if [ -z "${XENON_HUB_URL:-}" ] || [ -z "${XENON_API_KEY:-}${XENON_API_KEY_FILE:-}" ]; then
  echo 'xenon-run: set XENON_HUB_URL and XENON_API_KEY (or XENON_API_KEY_FILE)' >&2
  exit 2
fi

# The test command may read the key file too, from another directory (Gradle runs tests in the
# project's): give it an absolute path.
if [ -n "${XENON_API_KEY_FILE:-}" ] && [ "${XENON_API_KEY_FILE#/}" = "$XENON_API_KEY_FILE" ]; then
  XENON_API_KEY_FILE="$PWD/$XENON_API_KEY_FILE"
  export XENON_API_KEY_FILE
fi

# Patterns separated by spaces or new lines; a path with a space in it is not supported.
set -f
patterns=(${XENON_REPORTS:-})
set +f
if ! shopt -s globstar 2>/dev/null && [[ "${XENON_REPORTS:-}" == *'**'* ]]; then
  echo "xenon-run: this bash cannot expand ** in XENON_REPORTS; name each directory" >&2
  exit 2
fi

# One name for the whole CI run, so the jobs of a matrix report into one build.
if [ -z "${XENON_BUILD:-}" ]; then
  if [ -n "${GITHUB_RUN_ID:-}" ]; then
    repository=${GITHUB_REPOSITORY:-run}
    XENON_BUILD="${repository##*/}-$GITHUB_RUN_ID-${GITHUB_RUN_ATTEMPT:-1}"
  elif [ -n "${CI_PIPELINE_ID:-}" ]; then
    XENON_BUILD="${CI_PROJECT_NAME:-gitlab}-$CI_PIPELINE_ID"
  elif [ -n "${BUILD_TAG:-}" ]; then
    XENON_BUILD=$BUILD_TAG
  else
    XENON_BUILD="local-$(date +%Y%m%d-%H%M%S)-$$"
  fi
fi
XENON_BUILD=$(printf %s "$XENON_BUILD" | tr -d '\r\n')
export XENON_BUILD
echo "xenon-run: build $XENON_BUILD"
[ -n "${GITHUB_OUTPUT:-}" ] && echo "build=$XENON_BUILD" >>"$GITHUB_OUTPUT"

if [ -n "${XENON_APP_FILE:-}" ]; then
  uploaded=$(xenon apps upload "$XENON_APP_FILE" --json) || exit $?
  app_id=$(printf %s "$uploaded" |
    node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0, "utf8")).app.id)') ||
    exit 1
  export XENON_APP="xenon://$app_id"
  echo "xenon-run: app $XENON_APP"
fi

test_status=0
# As a CI shell runs a step: any failing line fails it.
bash -eo pipefail -c "$TEST_COMMAND" || test_status=$?

report_status=0
if [ "${#patterns[@]}" -gt 0 ]; then
  files=()
  shopt -s nullglob
  for pattern in "${patterns[@]}"; do
    for file in $pattern; do
      [ -f "$file" ] && files+=("$file")
    done
  done
  shopt -u nullglob
  if [ "${#files[@]}" -eq 0 ]; then
    echo "xenon-run: no report file matches XENON_REPORTS" >&2
    report_status=1
  elif [ -n "${XENON_VARIANT:-}" ]; then
    xenon builds report "${files[@]}" --variant "$XENON_VARIANT" || report_status=$?
  else
    xenon builds report "${files[@]}" || report_status=$?
  fi
fi

# After the reports: they create the build. Outside a CI the client reads (CI_MARKERS in
# src/ciEnv.ts) there is nothing to send, so nothing is asked.
if [ -n "${GITHUB_ACTIONS:-}${GITLAB_CI:-}${JENKINS_URL:-}${TF_BUILD:-}" ]; then
  xenon builds info --from-ci >/dev/null ||
    echo "xenon-run: the build's source was not stored" >&2
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  page=$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$XENON_BUILD")
  result=passed
  [ "$test_status" -ne 0 ] && result="failed (exit $test_status)"
  # The build's tests as the Hub has them; it includes other jobs of the same build.
  tests=$(xenon builds tests 2>/dev/null)
  {
    echo "### Xenon: $XENON_BUILD"
    echo
    echo "Test command $result."
    [ "$report_status" -ne 0 ] && echo "The test reports were not all stored."
    echo
    echo "[Open the build](${XENON_HUB_URL%/}/xenon/#/builds?name=$page)"
    if [ -n "$tests" ]; then
      echo
      echo '```'
      # A heading row and 100 tests: GitHub refuses a summary over 1 MiB.
      printf '%s\n' "$tests" | head -n 101
      echo '```'
      rows=$(printf '%s\n' "$tests" | wc -l)
      [ "$rows" -gt 101 ] && echo "$((rows - 101)) more on the build's page."
    fi
  } >>"$GITHUB_STEP_SUMMARY"
fi

[ "$test_status" -ne 0 ] && exit "$test_status"
exit "$report_status"
