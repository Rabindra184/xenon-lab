/**
 * Comparing two builds' tests as the caller may see them (docs/adr/0064). Everything in one
 * answer is read in one snapshot: a report committed meanwhile is wholly in it or not at all.
 */
import {
  TEST_COUNTS,
  buildSeen,
  buildsNamed,
  likeLiteral,
  sessionsOfBuilds,
  testCountsOf,
  visibleTestCases,
} from '../session/RunHistory';
import type { RunScope } from '../teams/TeamVisibility';
import {
  CHANGES,
  CHANGE_RANK_SQL,
  CHANGE_SQL,
  COMPARISON_LIMITS,
  ComparisonRefused,
  passRate,
  sameRepository,
  type BuildComparison,
  type Change,
  type ComparedBuild,
  type ComparedVerdict,
  type ComparisonLimits,
  type ComparisonWarning,
} from './comparison';
import {
  bindingOf,
  decodeCursor,
  encodeCursor,
  fingerprintSql,
  type ListCursor,
} from './listCursor';

export interface ComparisonQuery {
  /** The current build's name, and the build it is compared with. */
  name: string;
  baseline: string;
  change?: Change;
  /** Text in the test id. */
  q?: string;
  limit: number;
  cursor?: string;
  allowDifferentRepository?: boolean;
  scope: RunScope | null;
}

/** Added to the statement limit for the transaction's own: the database gives up first. */
const TRANSACTION_SLACK_MS = 5_000;
const RETRY_AFTER_S = 5;

/** The database or its connection pool ran out of time (a statement, a connection, the whole). */
function ranOutOfTime(err: any): boolean {
  return err?.meta?.code === '57014' || err?.code === 'P2028' || err?.code === 'P2024';
}

const busy = () =>
  new ComparisonRefused(
    503,
    'busy',
    'The comparison could not be read in time; retry',
    RETRY_AFTER_S,
  );

export class TestInsights {
  private reading = 0;

  constructor(
    private readonly db: any,
    private readonly limits: ComparisonLimits = COMPARISON_LIMITS,
  ) {}

  /**
   * The comparison, or `ComparisonRefused`. A build the caller may not see is the same 404 as one
   * that does not exist, whichever of the two it is and before anything else is said of them.
   */
  async compare(orgId: string, query: ComparisonQuery): Promise<BuildComparison> {
    const binding = bindingOf(query.baseline, query.name, query.change ?? '', query.q ?? '');
    const after = query.cursor === undefined ? null : decodeCursor(query.cursor, binding);
    if (query.cursor !== undefined && !after) {
      throw new ComparisonRefused(400, 'bad_cursor', 'cursor is not one this comparison gave');
    }
    // Refused at once rather than queued: each holds a database connection the farm needs too.
    if (this.reading >= this.limits.concurrent) throw busy();
    this.reading++;
    try {
      return await this.db.$transaction(
        async (tx: any) => {
          await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY');
          await tx.$executeRawUnsafe(
            `SET LOCAL statement_timeout = ${Math.trunc(this.limits.timeoutMs)}`,
          );
          // Compiling these many small expressions takes longer than running them: a restricted
          // viewer's comparison of two builds at the 20 000 test limit took 1.6 s with it, 0.3 s without.
          await tx.$executeRawUnsafe('SET LOCAL jit = off');
          return this.read(tx, orgId, query, binding, after);
        },
        {
          isolationLevel: 'RepeatableRead',
          timeout: this.limits.timeoutMs + TRANSACTION_SLACK_MS,
        },
      );
    } catch (err) {
      if (ranOutOfTime(err)) throw busy();
      throw err;
    } finally {
      this.reading--;
    }
  }

  private async read(
    tx: any,
    orgId: string,
    query: ComparisonQuery,
    binding: string,
    after: ListCursor | null,
  ): Promise<BuildComparison> {
    const { name, baseline, scope } = query;
    for (const side of [baseline, name]) {
      if (!(await buildSeen(tx, orgId, side, scope))) {
        throw new ComparisonRefused(404, 'unknown_build', 'One of the builds is unknown');
      }
    }
    if (name === baseline) {
      throw new ComparisonRefused(400, 'same_build', 'A build cannot be compared with itself');
    }
    const named = await buildsNamed(tx, orgId, [baseline, name]);
    const [before, current] = [baseline, name].map((n) => named.filter((b) => b.name === n));
    // Older rows may share a name: which of their runs a verdict is from cannot be told.
    if (before.length !== 1 || current.length !== 1) {
      throw new ComparisonRefused(409, 'ambiguous_build', 'Several builds share one of the names');
    }
    const ids: [string, string] = [before[0].id, current[0].id];

    const warnings: ComparisonWarning[] = [];
    const same = sameRepository(before[0].info?.repository, current[0].info?.repository);
    if (same === null) warnings.push('unknown_repository');
    if (same === false) {
      if (!query.allowDifferentRepository) {
        throw new ComparisonRefused(
          400,
          'different_repository',
          'The builds are of different repositories; allowDifferentRepository=true compares them',
        );
      }
      warnings.push('different_repository');
    }

    const sessions = await sessionsOfBuilds(tx, orgId, ids, scope);
    const [row] = await this.keys(tx, orgId, ids, query, after);
    if (after && after.f !== row.fingerprint) {
      throw new ComparisonRefused(
        409,
        'comparison_changed',
        'The results changed while they were paged; start again from the first page',
      );
    }

    const sideOf = (build: (typeof named)[number]): ComparedBuild => {
      const counted = (row.sides ?? []).find((s: any) => s.build_id === build.id);
      const tests = counted ? testCountsOf(counted) : null;
      const ran = sessions.get(build.id) ?? { total: 0, running: 0 };
      const unresolved = tests ? tests.running + tests.unknown : 0;
      return {
        name: build.name,
        info: build.info,
        active: ran.running > 0,
        incomplete: (ran.running === 0 && unresolved > 0) || (ran.total > 0 && !tests),
        tests,
        passRate: tests ? passRate(tests.passed, tests.failed) : null,
      };
    };
    const left = sideOf(before[0]);
    const right = sideOf(current[0]);
    if (!left.tests) warnings.push('baseline_no_tests');
    if (!right.tests) warnings.push('current_no_tests');

    const matched = row.new_failure + row.still_failing + row.recovered + row.still_passing;
    const baselinePassed = row.new_failure + row.still_passing;
    const currentPassed = row.recovered + row.still_passing;
    const found: any[] = row.page ?? [];
    const page = found.slice(0, query.limit);
    const last = found.length > query.limit ? page[page.length - 1] : null;
    return {
      baseline: left,
      current: right,
      observedAt: row.observed_at.toISOString(),
      warnings,
      keys: row.keys,
      changes: {
        newFailure: row.new_failure,
        stillFailing: row.still_failing,
        recovered: row.recovered,
        stillPassing: row.still_passing,
        added: row.added,
        notObserved: row.not_observed,
        incomparable: row.incomparable,
      },
      subcounts: {
        addedFailed: row.added_failed,
        newlySkipped: row.newly_skipped,
        newlyNotRun: row.newly_not_run,
        otherIncomparable: row.incomparable - row.newly_skipped - row.newly_not_run,
      },
      matched: {
        keys: matched,
        baselinePassed,
        currentPassed,
        baselinePassRate: passRate(baselinePassed, matched - baselinePassed),
        currentPassRate: passRate(currentPassed, matched - currentPassed),
        passRateChange: matched === 0 ? null : (currentPassed - baselinePassed) / matched,
      },
      matching: row.matching,
      rows: page.map((r) => ({
        testCase: r.test_id,
        variant: r.variant,
        change: r.change,
        before: verdictOf(r, 'before'),
        after: verdictOf(r, 'after'),
      })),
      next: last
        ? encodeCursor({
            h: binding,
            f: row.fingerprint,
            r: last.rank,
            t: last.test_id,
            v: last.variant,
          })
        : null,
    };
  }

  /** One statement: the totals over every key, the fingerprint and the page, from one join. */
  private keys(
    tx: any,
    orgId: string,
    ids: [baseline: string, current: string],
    query: ComparisonQuery,
    after: ListCursor | null,
  ): Promise<any[]> {
    const cte = visibleTestCases(orgId, ids, query.scope);
    const p = (value: unknown) => {
      cte.params.push(value);
      return `$${cte.params.length}`;
    };
    const [baselineAt, currentAt] = ids.map(p);
    const filters: string[] = [];
    if (query.change) filters.push(`change = ${p(query.change)}::text`);
    if (query.q) filters.push(`test_id ILIKE ${p(`%${likeLiteral(query.q)}%`)}`);
    const place = after
      ? `WHERE (rank, test_id COLLATE "C", variant COLLATE "C")
               > (${p(after.r)}::int, ${p(after.t)}::text, ${p(after.v)}::text)`
      : '';
    const count = (condition: string) => `count(*) FILTER (WHERE ${condition})::int`;
    const fromVerdictTo = (status: string) =>
      count(`change = 'incomparable' AND before_status IN ('passed', 'failed')
             AND after_status = '${status}'`);
    const side = (from: string, to: string) =>
      `${from}.id AS ${to}_id, ${from}.attempt AS ${to}_attempt, ${from}.status AS ${to}_status,
       ${from}.duration_ms AS ${to}_duration, ${from}.flaky AS ${to}_flaky`;
    const changes = CHANGES.map((c) => `${count(`change = '${c}'`)} AS ${c}`).join(', ');
    return tx.$queryRawUnsafe(
      `WITH ${cte.sql},
       bl AS (SELECT * FROM newest WHERE build_id = ${baselineAt}),
       cu AS (SELECT * FROM newest WHERE build_id = ${currentAt}),
       joined AS (
         SELECT COALESCE(cu.test_id, bl.test_id) AS test_id,
                COALESCE(cu.variant, bl.variant) AS variant,
                ${side('bl', 'before')}, ${side('cu', 'after')}, ${CHANGE_SQL} AS change
           FROM bl FULL JOIN cu ON cu.test_id = bl.test_id AND cu.variant = bl.variant
       ),
       pairs AS (SELECT *, ${CHANGE_RANK_SQL} AS rank FROM joined),
       filtered AS (
         SELECT * FROM pairs ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}
       ),
       page AS (
         SELECT * FROM filtered ${place}
          ORDER BY rank, test_id COLLATE "C", variant COLLATE "C"
          LIMIT ${query.limit + 1}
       )
       SELECT now() AS observed_at, count(*)::int AS keys, ${changes},
              ${count(`change = 'added' AND after_status = 'failed'`)} AS added_failed,
              ${fromVerdictTo('skipped')} AS newly_skipped,
              ${fromVerdictTo('not_run')} AS newly_not_run,
              ${fingerprintSql(`test_id, variant,
                before_id, before_attempt, before_status, before_duration, before_flaky,
                after_id, after_attempt, after_status, after_duration, after_flaky`)} AS fingerprint,
              (SELECT count(*)::int FROM filtered) AS matching,
              (SELECT json_agg(s) FROM (SELECT build_id, ${TEST_COUNTS}
                                          FROM newest GROUP BY build_id) s) AS sides,
              (SELECT json_agg(page ORDER BY rank, test_id COLLATE "C", variant COLLATE "C")
                 FROM page) AS page
         FROM pairs`,
      ...cte.params,
    );
  }
}

function verdictOf(row: any, side: 'before' | 'after'): ComparedVerdict | null {
  if (row[`${side}_id`] === null) return null;
  return {
    attemptId: row[`${side}_id`],
    attempt: row[`${side}_attempt`],
    status: row[`${side}_status`],
    durationMs: row[`${side}_duration`],
    flaky: row[`${side}_flaky`] === true,
  };
}
