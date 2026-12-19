# ADR-0064: Comparing two builds, as the viewer may see them

Status: accepted, 2026-12-19; decider: the user. Only the verdict and visibility
contracts are built and tested (Verified, below). Classification, the snapshot, the 409 and the
repository rule are decided here and not built (steps 2 and 3 of the
[plan](../plans/v0.6-test-intelligence.md)).
Catalogue: EXE-019. Related: ADR-0038 (teams), ADR-0059 (manual sessions), ADR-0061 (test cases,
whose verdicts and gaps this rests on).

## Context

An engineer with a failed CI build asks what changed since a build that was fine. The Hub holds
both builds' tests (ADR-0061), but answers one build at a time. Comparing them raises questions one
build does not: what a key found on one side only means, what a viewer who may see only part of
either side is told, and what happens when a report arrives while somebody is reading.

## Decision

### Classification

A key is the exact `(test id, variant)`. Each side's verdict is its newest visible attempt's, from
`visibleTestCases`, the definition every count already uses. Each key has exactly one of seven
changes, so they sum to the keys:

| Change          | Baseline      | Current       |
| --------------- | ------------- | ------------- |
| `new_failure`   | passed        | failed        |
| `still_failing` | failed        | failed        |
| `recovered`     | failed        | passed        |
| `still_passing` | passed        | passed        |
| `added`         | no such key   | any           |
| `not_observed`  | any           | no such key   |
| `incomparable`  | any other two | any other two |

An added test that failed is not a new failure (nothing says it ever passed), and is shown beside
them. A test that went from a verdict to skipped or not run is `incomparable`, counted on its own
as a change in coverage. Subcounts and badges explain a total and are never added to it. A
comparison never changes a verdict, a build's status or an exit code.

### Restricted viewers

The visibility rule stays ADR-0061's: an attempt is seen when it has no session or when one of its
sessions is seen, and the newest **seen** attempt is the verdict. Two people may therefore read
different changes from the same two builds. A test that failed on a phone everyone sees and passed
its retry on a hidden one is `still_passing` to an admin and `new_failure` to an outsider.

We keep that, and word it so it is true for everyone: a key with no visible attempt is “not
observed”, never “missing”, “removed” or “not run”, and every comparison says it covers the devices
the viewer can access. The alternatives were to tell the outsider that a newer hidden attempt
exists, which reveals what the pool hides, or to leave such keys out, which hides real failures
from the people who saw them happen. No wording or count says whether something was hidden.

One existing hint stays: attempts keep their stored numbers (ADR-0061), so a viewer whose first seen
attempt is number 2 can tell there was another. It names no device, person or verdict, and the
numbers must be the same for two people looking at one test.

A build is seen by one rule, `buildSeen` (`session/RunHistory.ts`). Either build unseen or unknown
is the same 404.

### One snapshot

Eligibility, build ids, verdicts and totals are read in one statement or one read-only
`RepeatableRead` transaction. Postgres's default (read committed) gives each statement its own
snapshot, so a report committed between two of them would split an answer; measured with Prisma's
default transaction. `buildSeen` and the readers take the client they run on.

### Change between pages

A report can change a verdict in place, under the same attempt id, and `test_cases` has no updated
time. A cursor therefore carries a fingerprint of the caller's comparison; when it differs the
answer is 409 `comparison_changed` and the client starts again. Opening a test's evidence compares
attempt id, number and status with the row, for the same reason. The fingerprint's cost is to be
measured in step 2; if it is too high, this section is what changes.

### Active and incomplete

`active` is a running test session, as for a build's status. `incomplete` is an attempt with no
verdict and no session running, or sessions with no reported test. Interrupted attempts can stay
`running` for good (ADR-0061, known gaps), so they never make a build active.

### Repositories

The baseline is chosen by a person at first. Two known, different repositories are refused unless
the caller says to compare them anyway, since equal test ids would give a convincing and
meaningless answer. `repository` is free text, so recognised forms of one repository are normalised
first. Unknown repositories are compared with a warning.

## Verified

`test/integration/comparison-contract.pg.spec.ts`, on the fixture in
`test/support/comparisonFixture.ts`: `/builds/by-name`, `/builds/test-cases` and
`xenon builds tests` agree for an admin, a viewer, a run's creator, a team member and a key limited
to another team; the hidden retry, the in-place verdict change, the interrupted attempt and a build
with no reported test read as described; `buildSeen` agrees with `RunHistory.build`.

## Consequences

- Automatic baselines and their thresholds (step 4) amend this record; who may review a
  classification (step 6) gets its own.
- Reading a build's Tests list, and writing a report or build information, no longer reads the
  whole build to ask whether it may.
