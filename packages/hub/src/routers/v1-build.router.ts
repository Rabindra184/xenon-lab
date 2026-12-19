import { createHash } from 'crypto';
import express, { Router, type Request, type Response } from 'express';
import { createLogger } from '@xenon-device-management/core';
import { requirePermission } from '../auth/middleware';
import type { Principal } from '../auth/principal';
export { parsesOwnBody } from '../http/ownBody';
import type { RunHistory } from '../session/RunHistory';
import type { TeamVisibility } from '../teams/TeamVisibility';
import { VARIANT_MAX, buildInfoOf, type BuildInfo } from '../testcases/identity';
import { JsonReportError, readJsonReport } from '../testcases/jsonReport';
import { ReportError, parseJUnit, type ReportedTest } from '../testcases/junit';
import { CHANGES, ComparisonRefused } from '../testcases/comparison';
import {
  TEST_PAGE_DEFAULT,
  TEST_PAGE_MAX,
  TEST_QUERY_MAX,
  TestCaseQueryError,
  TestListChanged,
  type TestCaseReads,
} from '../testcases/TestCaseReads';
import type { TestInsights } from '../testcases/TestInsights';
import {
  ReportRefused,
  type ReportInput,
  type ReportResult,
  type TestCaseService,
} from '../testcases/TestCaseService';

const log = createLogger('BuildRouter');

const MAX_TEXT = 200;
/** A report's body, XML or JSON, refused past this while it streams. */
export const REPORT_MAX_BYTES = 10 * 1024 * 1024;
const BUILD_INFO_FIELDS = new Set([
  'commit',
  'branch',
  'pullRequest',
  'repository',
  'runUrl',
  'provider',
]);

/** What the report and build information routes need; without it they are not mounted. */
export interface BuildReportDeps {
  testCases: Pick<TestCaseService, 'report' | 'repeatOf' | 'setBuildInfo'>;
  /** The JUnit reader; replaceable in tests. */
  parse?: (xml: string) => ReportedTest[] | Promise<ReportedTest[]>;
  /** How long an upload waits for the reader before 429 `busy`. */
  parseWaitMs?: number;
  /** Uploads per organisation and window before 429 `rate_limited`. */
  rateLimit?: { max: number; windowMs: number };
  /** One reader per process; replaceable in tests. */
  gate?: ParseGate;
}

/**
 * One JUnit read at a time in this process: a document costs many times its size in memory while
 * it is read. Reading is synchronous today, so a second upload already waits for the first; the
 * gate keeps that true if the reader ever yields, and bounds the wait.
 */
export class ParseGate {
  private held = false;
  private readonly waiting: Array<() => void> = [];

  /** True once the gate is held; false when `waitMs` ran out first. */
  acquire(waitMs: number): Promise<boolean> {
    if (!this.held) {
      this.held = true;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const at = this.waiting.indexOf(wake);
        if (at !== -1) this.waiting.splice(at, 1);
        resolve(false);
      }, waitMs);
      this.waiting.push(wake);
    });
  }

  release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.held = false;
  }
}

const PROCESS_GATE = new ParseGate();

/** A sliding window of upload times per organisation, in this process. */
class OrgRateLimit {
  private readonly seen = new Map<string, number[]>();

  constructor(private readonly limit: { max: number; windowMs: number }) {}

  /** 0 when the upload may go ahead (and is counted), else the milliseconds until one may. */
  wait(orgId: string): number {
    const now = Date.now();
    const recent = (this.seen.get(orgId) ?? []).filter((t) => now - t < this.limit.windowMs);
    const ok = recent.length < this.limit.max;
    if (ok) recent.push(now);
    if (recent.length > 0) this.seen.set(orgId, recent);
    else this.seen.delete(orgId);
    return ok ? 0 : Math.max(1, recent[0] + this.limit.windowMs - now);
  }
}

type Refusal = { status: number; body: Record<string, unknown> };

/** Fixed answers: none repeats anything from the request. */
const REFUSE = {
  tooLarge: {
    status: 413,
    body: { error: 'too_large', message: 'A report may be at most 10 MiB' },
  },
  tooMany: {
    status: 413,
    body: { error: 'too_many', message: 'A report may hold at most 5000 test results' },
  },
  notJunit: {
    status: 400,
    body: { error: 'not_junit', message: 'The report is not a JUnit XML document' },
  },
  tooDeep: {
    status: 400,
    body: { error: 'too_deep', message: 'The report nests test suites too deeply' },
  },
  badJson: { status: 400, body: { error: 'bad_json', message: 'The body is not JSON' } },
  mediaType: {
    status: 415,
    body: {
      error: 'unsupported_media_type',
      message: 'Send application/xml, text/xml or application/json, in UTF-8',
    },
  },
} satisfies Record<string, Refusal>;

/** XML or JSON in UTF-8 (xmldom ignores a declaration's encoding), else null. */
function reportFormat(header: string | undefined): 'junit' | 'json' | null {
  if (!header) return null;
  const [type, ...params] = header.split(';').map((part) => part.trim().toLowerCase());
  const format =
    type === 'application/xml' || type === 'text/xml'
      ? 'junit'
      : type === 'application/json'
        ? 'json'
        : null;
  for (const param of params) {
    const [name, value = ''] = param.split('=').map((s) => s.trim());
    if (name === 'charset' && !['utf-8', 'utf8', '"utf-8"'].includes(value)) return null;
  }
  return format;
}

/** A build name from the query: given once, not blank, within its limit, no NUL. */
function buildNameOf(req: Request, key = 'name'): string | null {
  const name = req.query[key];
  if (typeof name !== 'string' || name.trim() === '' || name.length > MAX_TEXT) return null;
  return name.includes('\u0000') ? null : name;
}

/**
 * The organisation's builds (`/xenon/api/v1/builds`, EXE-012): sessions grouped by the
 * `xenon:build` capability, with their counts. Any member may read, as with sessions.
 *
 *   GET /              builds, most recently active first (?q=&since=&limit=&before=&beforeName=)
 *   GET /by-name       one build (?name=), with its CI information and test counts; 404 when
 *                      the caller may see no session of it (or, with none, no test or info)
 *   GET /test-cases    its tests, failed first (?name=&status=&q=&testCase=&limit=&cursor=);
 *                      409 when they changed since the cursor was given
 *   GET /comparison    what changed since another build (?name=&baseline=&change=&q=&limit=
 *                      &cursor=&allowDifferentRepository=), docs/adr/0064
 *   POST /test-results a JUnit XML or JSON report of the build's tests (?name=&variant=)
 *   PUT /info          what the build says about its source: commit, branch, CI run (?name=)
 *
 * A build is addressed by its name in the query, never in the path: names may hold `/` or `%`.
 * Its sessions, totals and export are `/v1/sessions`, `/summary` and `/export` with `?build=`.
 * Writing (a report, build information) needs `sessions:create`, and a build that has sessions
 * only for a caller who may read it (404 otherwise, as reading answers); a new build, or one
 * with no session, is anyone's to write.
 */
export function makeV1BuildRouter(
  runs: RunHistory,
  visibility?: TeamVisibility,
  reports?: BuildReportDeps,
  reads?: Pick<TestCaseReads, 'forBuild'>,
  insights?: Pick<TestInsights, 'compare'>,
): Router {
  const router = Router();

  const text = (v: unknown): string | undefined | null => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length > MAX_TEXT) return null;
    return v.trim() === '' ? undefined : v.trim();
  };
  const time = (v: unknown): Date | undefined | null => {
    const t = text(v);
    if (t === undefined || t === null) return t;
    const d = new Date(t);
    return Number.isNaN(d.getTime()) ? null : d;
  };

  router.get('/', async (req, res) => {
    const q = text(req.query.q);
    const since = time(req.query.since);
    const before = time(req.query.before);
    const beforeName = typeof req.query.beforeName === 'string' ? req.query.beforeName : undefined;
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    if (q === null || since === null || before === null) {
      return res.status(400).json({ error: 'q, since and before must each be given once' });
    }
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      return res.status(400).json({ error: 'limit must be a positive whole number' });
    }
    try {
      const scope = (await visibility?.runScope(req.principal!)) ?? null;
      res.json(
        await runs.builds(req.principal!.orgId, { q, since, limit, before, beforeName, scope }),
      );
    } catch {
      res.status(500).json({ error: 'internal error' });
    }
  });

  if (reads) {
    // The build's tests, readable like the build itself: what `by-name` finds (tenancy and team
    // pools included) is what may be listed; anything else is the same 404.
    router.get('/test-cases', async (req, res) => {
      const name = buildNameOf(req);
      if (name === null) {
        return res.status(400).json({ error: 'name is required, at most 200 characters' });
      }
      const once = (key: string): string | undefined | null => {
        const v = req.query[key];
        if (v === undefined) return undefined;
        return typeof v === 'string' ? v : null;
      };
      const status = once('status');
      const q = once('q');
      const testCase = once('testCase');
      const cursor = once('cursor');
      const limitText = once('limit');
      if (
        status === null ||
        q === null ||
        testCase === null ||
        cursor === null ||
        limitText === null
      ) {
        return res
          .status(400)
          .json({ error: 'status, q, testCase, limit and cursor must each be given once' });
      }
      if (q !== undefined && q.length > TEST_QUERY_MAX) {
        return res.status(400).json({ error: `q is longer than ${TEST_QUERY_MAX}` });
      }
      const limit = limitText === undefined ? undefined : Number(limitText);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        return res.status(400).json({ error: 'limit must be a positive whole number' });
      }
      try {
        const scope = (await visibility?.runScope(req.principal!)) ?? null;
        const orgId = req.principal!.orgId;
        if (!(await runs.canSee(orgId, name, scope))) {
          return res.status(404).json({ error: 'unknown build' });
        }
        res.json(
          await reads.forBuild(orgId, name, {
            ...(status !== undefined && status !== '' && { status }),
            ...(q !== undefined && q.trim() !== '' && { q: q.trim() }),
            ...(testCase !== undefined && { testCase }),
            ...(cursor !== undefined && cursor !== '' && { cursor }),
            limit,
            scope,
          }),
        );
      } catch (err: any) {
        if (err instanceof TestCaseQueryError) {
          return res.status(400).json({ error: err.message });
        }
        if (err instanceof TestListChanged) {
          return res.status(409).json({ error: 'tests_changed', message: err.message });
        }
        // Never the error's message: it may carry a test's failure text.
        log.error(`Reading the tests of a build failed: ${err?.code ?? err?.name ?? 'error'}`);
        res.status(500).json({ error: 'internal error' });
      }
    });
  }

  if (insights) {
    router.get('/comparison', async (req, res) => {
      const bad = (message: string) => res.status(400).json({ error: 'bad_request', message });
      const name = buildNameOf(req);
      const baseline = buildNameOf(req, 'baseline');
      if (name === null || baseline === null) {
        return bad('name and baseline are required, each once and at most 200 characters');
      }
      const given: Record<string, string | undefined> = {};
      for (const key of ['change', 'q', 'limit', 'cursor', 'allowDifferentRepository']) {
        const v = req.query[key];
        if (v !== undefined && typeof v !== 'string') return bad(`${key} must be given once`);
        given[key] = v === '' ? undefined : v;
      }
      const change = CHANGES.find((c) => c === given.change);
      if (given.change && !change) return bad(`change must be one of ${CHANGES.join(', ')}`);
      const q = given.q?.trim() || undefined;
      if (q && (q.length > TEST_QUERY_MAX || q.includes('\u0000'))) {
        return bad(`q must be at most ${TEST_QUERY_MAX} characters, with no NUL`);
      }
      const limit = given.limit === undefined ? TEST_PAGE_DEFAULT : Number(given.limit);
      if (!Number.isInteger(limit) || limit < 1) {
        return bad('limit must be a positive whole number');
      }
      const allow = given.allowDifferentRepository;
      if (allow !== undefined && allow !== 'true' && allow !== 'false') {
        return bad('allowDifferentRepository must be true or false');
      }
      try {
        const scope = (await visibility?.runScope(req.principal!)) ?? null;
        res.json(
          await insights.compare(req.principal!.orgId, {
            name,
            baseline,
            change,
            q,
            limit: Math.min(limit, TEST_PAGE_MAX),
            cursor: given.cursor,
            allowDifferentRepository: allow === 'true',
            scope,
          }),
        );
      } catch (err: any) {
        if (err instanceof ComparisonRefused) {
          if (err.retryAfterS) res.set('Retry-After', String(err.retryAfterS));
          return res.status(err.status).json({ error: err.code, message: err.message });
        }
        log.error(`Comparing two builds failed: ${err?.code ?? err?.name ?? 'error'}`);
        res.status(500).json({ error: 'internal error' });
      }
    });
  }

  router.get('/by-name', async (req, res) => {
    const name = buildNameOf(req);
    if (name === null) {
      return res.status(400).json({ error: 'name is required, at most 200 characters' });
    }
    try {
      const build = await runs.build(
        req.principal!.orgId,
        name,
        (await visibility?.runScope(req.principal!)) ?? null,
      );
      if (!build) return res.status(404).json({ error: 'unknown build' });
      res.json(build);
    } catch {
      res.status(500).json({ error: 'internal error' });
    }
  });

  if (reports) {
    // The read path's own rule: a build with sessions none of which the caller may see is unknown.
    const hidden = async (p: Principal, name: string): Promise<boolean> => {
      if (!(await runs.buildHasSessions(p.orgId, name))) return false;
      const scope = (await visibility?.runScope(p)) ?? null;
      return !(await runs.canSee(p.orgId, name, scope));
    };
    mountReportRoutes(router, reports, hidden);
  }
  return router;
}

function mountReportRoutes(
  router: Router,
  deps: BuildReportDeps,
  hidden: (p: Principal, name: string) => Promise<boolean>,
): void {
  const canCreate = requirePermission('sessions:create');
  const parse = deps.parse ?? parseJUnit;
  const parseWaitMs = deps.parseWaitMs ?? 10_000;
  const gate = deps.gate ?? PROCESS_GATE;
  const limiter = new OrgRateLimit(deps.rateLimit ?? { max: 30, windowMs: 60_000 });
  // Bytes as they came (the report's identity is their hash); never inflated, so the bound is the
  // bytes on the wire and nothing expands past it.
  const rawBody = express.raw({ type: () => true, limit: REPORT_MAX_BYTES, inflate: false });
  const send = (res: Response, r: Refusal) => res.status(r.status).json(r.body);

  // Everything that needs no body is checked before a byte of it is read.
  router.post('/test-results', canCreate, async (req, res) => {
    const name = buildNameOf(req);
    if (name === null) {
      return res.status(400).json({ error: 'name is required, at most 200 characters' });
    }
    const variant = req.query.variant;
    if (
      variant !== undefined &&
      (typeof variant !== 'string' || variant.length > VARIANT_MAX || variant.includes('\u0000'))
    ) {
      return res.status(400).json({ error: 'variant must be given once, at most 100 characters' });
    }
    // An empty `?variant=` names none: the same report, hash and tests as no `variant` at all.
    const upload = typeof variant === 'string' && variant.trim() !== '' ? variant.trim() : null;
    const format = reportFormat(req.get('content-type'));
    if (!format) return send(res, REFUSE.mediaType);
    const declared = Number(req.get('content-length'));
    if (Number.isFinite(declared) && declared > REPORT_MAX_BYTES) {
      return send(res, REFUSE.tooLarge);
    }
    // Before the rate limit and the body: a repeat's answer would tell what the build holds.
    try {
      if (await hidden(req.principal!, name)) {
        return res.status(404).json({ error: 'unknown build' });
      }
    } catch (err: any) {
      log.error(`Checking a build before a report failed: ${err?.code ?? err?.name ?? 'error'}`);
      return res.status(500).json({ error: 'internal error' });
    }
    const wait = limiter.wait(req.principal!.orgId);
    if (wait > 0) {
      return res
        .status(429)
        .set('Retry-After', String(Math.ceil(wait / 1000)))
        .json({ error: 'rate_limited', message: 'Too many reports from this organisation' });
    }
    rawBody(req, res, (err?: any) => {
      if (err) {
        if (err.type === 'entity.too.large') return send(res, REFUSE.tooLarge);
        if (err.type === 'encoding.unsupported') return send(res, REFUSE.mediaType);
        return res
          .status(400)
          .json({ error: 'bad_request', message: 'The body could not be read' });
      }
      void receive(req, res, name, format, upload);
    });
  });

  async function receive(
    req: Request,
    res: Response,
    name: string,
    format: 'junit' | 'json',
    queryVariant: string | null,
  ): Promise<void> {
    try {
      // An empty body leaves the parser's `{}`: no bytes.
      const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const p = req.principal!;
      // A report is its upload variant and its bytes (a JSON body's own `variant` is in them): the
      // same file sent for two variants is two reports.
      const sha256 = createHash('sha256')
        .update(`${queryVariant ?? ''}\u0000`)
        .update(body)
        .digest('hex');
      // The same report again: answered from what it stored, never read a second time.
      const repeat = await deps.testCases.repeatOf(p, name, format, sha256);
      if (repeat) {
        res.json(repeat);
        return;
      }
      let decoded: string;
      try {
        decoded = new TextDecoder('utf-8', { fatal: true }).decode(body);
      } catch {
        send(res, format === 'junit' ? REFUSE.notJunit : REFUSE.badJson);
        return;
      }

      let input: ReportInput;
      let warning: string | undefined;
      if (format === 'junit') {
        if (!(await gate.acquire(parseWaitMs))) {
          res
            .status(429)
            .set('Retry-After', String(Math.ceil(parseWaitMs / 1000)))
            .json({ error: 'busy', message: 'Another report is being read; retry' });
          return;
        }
        let tests: ReportedTest[];
        try {
          tests = await parse(decoded);
        } catch (err) {
          // The parser's own words may quote the document: only its code is answered.
          const code = err instanceof ReportError ? err.code : 'not_junit';
          send(
            res,
            code === 'too_many'
              ? REFUSE.tooMany
              : code === 'too_deep'
                ? REFUSE.tooDeep
                : REFUSE.notJunit,
          );
          return;
        } finally {
          gate.release();
        }
        if (tests.length === 0 && /<testcase[\s/>]/.test(decoded)) warning = 'no_tests_found';
        input = { format, sha256, variant: queryVariant, tests };
      } else {
        let json: unknown;
        try {
          json = JSON.parse(decoded);
        } catch {
          send(res, REFUSE.badJson);
          return;
        }
        let report: ReturnType<typeof readJsonReport>;
        try {
          report = readJsonReport(json);
        } catch (err) {
          if (err instanceof JsonReportError && err.code === 'too_many') send(res, REFUSE.tooMany);
          else if (err instanceof JsonReportError) {
            res.status(400).json({ error: 'invalid_report', message: err.message });
          } else send(res, REFUSE.badJson);
          return;
        }
        if (queryVariant !== null && report.variant !== null && queryVariant !== report.variant) {
          res.status(400).json({
            error: 'invalid_report',
            message: 'The variant in the query and in the body differ',
          });
          return;
        }
        input = { format, sha256, variant: queryVariant ?? report.variant, tests: report.tests };
      }

      const result: ReportResult = await deps.testCases.report(p, name, input);
      res.json(warning ? { ...result, warning } : result);
    } catch (err: any) {
      if (err instanceof ReportRefused) {
        if (err.code === 'too_many') {
          res.status(413).json({
            error: 'too_many',
            message: 'A build may hold at most 20000 test cases',
          });
        } else {
          res.status(503).json({ error: 'busy', message: 'The build changed meanwhile; retry' });
        }
        return;
      }
      // Never the error's message: it may carry a test's failure text.
      log.error(`Storing a test report failed: ${err?.code ?? err?.name ?? 'error'}`);
      if (!res.headersSent) res.status(500).json({ error: 'internal error' });
    }
  }

  router.put('/info', canCreate, async (req, res) => {
    const name = buildNameOf(req);
    if (name === null) {
      return res.status(400).json({ error: 'name is required, at most 200 characters' });
    }
    if (!req.is('application/json')) return send(res, REFUSE.mediaType);
    const body = req.body;
    const unknown =
      body !== null && typeof body === 'object' && !Array.isArray(body)
        ? Object.keys(body)
            .filter((k) => !BUILD_INFO_FIELDS.has(k))
            .slice(0, 10)
            .map((k) => k.slice(0, 40))
        : [];
    const { info, refused } = buildInfoOf(body ?? {});
    const all = [...refused, ...unknown];
    if (all.length > 0) {
      // Field names only, never the values (a run URL may carry a token).
      return res.status(400).json({
        error: 'invalid_build_info',
        refused: all,
        message: `Refused: ${all.join(', ')}`,
      });
    }
    try {
      if (await hidden(req.principal!, name)) {
        return res.status(404).json({ error: 'unknown build' });
      }
      const stored: BuildInfo = await deps.testCases.setBuildInfo(req.principal!, name, info);
      res.json({ name, info: stored });
    } catch (err: any) {
      log.error(`Storing build information failed: ${err?.code ?? err?.name ?? 'error'}`);
      res.status(500).json({ error: 'internal error' });
    }
  });
}
