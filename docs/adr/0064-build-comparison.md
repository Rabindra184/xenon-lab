# ADR-0064: Comparing two builds, as the viewer may see them

Status: accepted, 2026-12-19; decider: the user. The comparison and its API are built and tested
(Verified, below). The dashboard page, automatic baselines and history are not (steps 3 and 4 of
the [plan](../plans/v0.6-test-intelligence.md)).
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
attempt id, number and status with the row, for the same reason.

The fingerprint is a sum of one hash per row (`hashtextextended`), so nothing is sorted for it. It
covers visible rows only, so a change the caller may not see neither stops their paging nor tells
them of it. `/builds/test-cases` had the same fault, worse: a test that failed while `xenon builds tests`
paged could be on no page, and the gate pass. Its cursor carries the same kind of fingerprint, over
each test's place in the list alone, so a running build restarts a reader only when the order moved;
the answer there is 409 `tests_changed`, and the CLI starts again at most five times, then fails.

### Cost

A comparison reads both builds whole for every page. Each takes one of a few places per Hub
(`XENON_COMPARISON_CONCURRENCY`, 4) and each of its statements has a limit
(`XENON_COMPARISON_TIMEOUT_MS`, 10 s); past either it is 503 with `Retry-After`, never part of an
answer. Measured on a laptop, the whole call, medians of 20, both builds the same size:

| Tests in each build | Admin  | Restricted | During 5000-test uploads (admin, restricted) |
| ------------------- | ------ | ---------- | -------------------------------------------- |
| 2,000               | 57 ms  | 47 ms      | 54, 68 ms                                    |
| 20,000 (the limit)  | 266 ms | 267 ms     | 457, 342 ms                                  |

The fingerprint is about 20 ms of that at the limit and not measurable at 2,000. Postgres's JIT is
off inside the transaction: compiling the restricted query took longer than running it (1.6 s with
it at the limit, 0.3 s without).

### Active and incomplete

`active` is a running test session, as for a build's status. `incomplete` is an attempt with no
verdict and no session running, or sessions with no reported test. Interrupted attempts can stay
`running` for good (ADR-0061, known gaps), so they never make a build active. The two are
independent: a build whose first session has reported no test yet is both. Both are of the sessions
the caller may see, so a test still running on a hidden phone reads `incomplete` to an outsider,
exactly as an interrupted one does; telling the two apart would tell of the hidden session.

### Repositories

The baseline is chosen by a person at first. Two known, different repositories are refused unless
the caller says to compare them anyway, since equal test ids would give a convincing and
meaningless answer. `repository` is free text, so recognised forms of one repository are normalised
first. Unknown repositories are compared with a warning.

## Verified

`test/integration/build-comparison.pg.spec.ts`: every pair of statuses, each viewer of the
restricted pair, one 404 for either side, paging through ties and the longest keys, the 409s, the
repository rule, both limits, and a report committed between the statements of one request.
`test/integration/comparison-contract.pg.spec.ts`, on the fixture in
`test/support/comparisonFixture.ts`: `/builds/by-name`, `/builds/test-cases` and
`xenon builds tests` agree for an admin, a viewer, a run's creator, a team member and a key limited
to another team; the hidden retry, the in-place verdict change, the interrupted attempt and a build
with no reported test read as described; `buildSeen` agrees with `RunHistory.build`.

## Consequences

- Builds that share one name (older rows) are refused, `ambiguous_build`: which run a verdict is
  from cannot be told.
- Automatic baselines and their thresholds (step 4) amend this record; who may review a
  classification (step 6) gets its own.
- Reading a build's Tests list, and writing a report or build information, no longer reads the
  whole build to ask whether it may.
