import { createLogger } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { liveOwnershipLeaseSql } from '../lease/LeaseService';
import type { AcquireResult } from '../lease/LeaseService';
import type { AuditSink } from '../audit/AuditService';
import { SYSTEM_ACTOR } from '../audit/context';
import { enqueueWebhook, sessionEventPayload } from '../webhooks/v1/enqueue';
import { ATTR, countSessionEnd, recordLeaseSession, traceIdOfParent } from '../telemetry/tracing';
import {
  buildColumnsOf,
  buildInfoOf,
  ignoredCapabilities,
  testRefOf,
  type TestRef,
} from '../testcases/identity';
// A type only: TestCaseService reads RunHistory, which reads this module.
import { TEST_CASE_LOCK_TIMEOUT, type TestCaseService } from '../testcases/TestCaseService';

const log = createLogger('SessionHistory');

const MAX_NAME = 200;
const MAX_TAG = 64;
const MAX_TAGS = 32;
/** Failure reason of a session found orphaned when the Hub starts. */
export const HUB_RESTART = 'hub_restart';
/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;

/** `Session.tags` as a list; anything else stored there reads as no tags. */
export function parseTags(stored: string | null | undefined): string[] {
  if (!stored) return [];
  try {
    const parsed = JSON.parse(stored);
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : [];
  } catch {
    return [];
  }
}

/** Session statuses the dashboard understands. */
export type SessionResult = 'success' | 'failed';

/**
 * Writes the dashboard's `Session` rows for sessions on the v1 path: one row when a device is
 * granted, closed when the session ends or its lease runs out. History is best effort: a
 * failure to record never fails the session itself.
 */
/** One session in a listing: what ran, where, and how it ended. */
export interface SessionSummary {
  id: string;
  name: string | null;
  /** `running`, `success` or `failed`. */
  status: string;
  build: string | null;
  startedAt: string;
  endedAt: string | null;
  failureReason: string | null;
  /** What the failure is filed under (docs/adr/0036); null until analysed, or for a pass. */
  failureCategory?: string | null;
  device: { udid: string; name: string | null; platform: string; version: string };
  /** The session asked to be recorded and its Node was told to (ADR-0018). */
  recording: boolean;
  /** Tags the test gave its session (`xenon: addTag`). */
  tags: string[];
  /**
   * Its verdict against `xenon:performanceThresholds` (docs/adr/0035): `pending`, `passed`,
   * `breached`, `no_data`, or `none` without limits; null before its figures are rolled up.
   */
  performance?: string | null;
  /** `manual` for the dashboard's take control (only ever listed once kept), else `test`. */
  origin: 'test' | 'manual';
  /**
   * How a capturing session's device trusted the capture CA (docs/adr/0034, `captureCaOf`);
   * null when it did not capture.
   */
  captureCa: string | null;
}

export class SessionHistory {
  /**
   * Told after a session's failed end is committed (docs/adr/0036): files it under a category.
   * Never awaited, and never inside the end's transaction.
   */
  onFailed?: (sessionId: string) => void;
  /** Where startup recovery records the sessions it ends (`recoverOrphans`). */
  audit?: AuditSink;

  /** Sessions that name a test become its test cases; without it, none do. */
  private readonly testCases?: Pick<TestCaseService, 'linkSession' | 'sessionEnded'>;

  constructor(
    private readonly db: any,
    deps: { testCases?: Pick<TestCaseService, 'linkSession' | 'sessionEnded'> } = {},
  ) {
    this.testCases = deps.testCases;
  }

  async started(
    sessionId: string,
    capabilities: Record<string, unknown>,
    granted: AcquireResult,
    /** The organisation of the session request; the row and its build are recorded there. */
    organizationId: string,
    options: {
      recording?: boolean;
      /**
       * A lease-only session's span parent (ADR-0040), from its settled create. Stored with its
       * trace id, so the trace is the same whichever Hub process ends the session.
       */
      traceParent?: string | null;
      /**
       * The dashboard's take control: the row is `origin = 'manual'` and announces nothing, kept
       * or not (manual sessions are not test runs to integrations).
       */
      manual?: boolean;
      /** A manual session kept from its start (`recording`: it asked to be recorded). */
      keptReason?: 'recording' | null;
      /** A session group member's role (ADR-0022): its test role when it names none. */
      groupRole?: string | null;
    } = {},
  ): Promise<void> {
    const { device } = granted;
    const buildName =
      typeof capabilities['xenon:build'] === 'string' ? capabilities['xenon:build'] : null;
    const name = typeof capabilities['xenon:name'] === 'string' ? capabilities['xenon:name'] : null;
    await this.record(sessionId, 'start', async () => {
      // Build ids are per organisation, so one organisation's build name never groups another's
      // runs. The default organisation keeps the id it had before organisations existed; the
      // other prefix differs before the name starts, so no build name can reach another's id.
      const buildId =
        organizationId === DEFAULT_ORG_ID
          ? `build:${buildName}`
          : `build@${organizationId}:${buildName}`;
      const startTime = new Date();
      await this.db.$transaction(async (tx: any) => {
        const build = buildName
          ? await tx.build.upsert({
              where: { id: buildId },
              create: { id: buildId, name: buildName, organizationId },
              update: {},
            })
          : null;
        const row = {
          id: sessionId,
          organizationId,
          buildId: build?.id ?? null,
          name,
          status: 'running',
          desiredCapabilities: JSON.stringify(capabilities),
          sessionCapabilities: '{}',
          nodeId: device.nodeId ?? '',
          hasLiveVideo: false,
          videoRecordingEnabled: options.recording === true,
          deviceUdid: device.udid,
          devicePlatform: device.platform ?? 'unknown',
          deviceVersion: device.sdk ?? '',
          deviceName: device.name,
          deviceInfo: JSON.stringify({ deviceId: device.id, host: device.host }),
          startTime,
          ...(options.traceParent && {
            traceParent: options.traceParent,
            traceId: traceIdOfParent(options.traceParent),
          }),
          ...(options.manual && { origin: 'manual' }),
        };
        // Written once: a repeated start neither rewrites the row nor announces it again.
        const { count } = await tx.session.createMany({ data: [row], skipDuplicates: true });
        if (count === 1 && options.manual && options.keptReason) {
          // Kept by whoever asked for it: the request's creator, on the Hub's clock.
          await tx.$executeRawUnsafe(
            `UPDATE "Session" s
                SET kept_at = ${NOW}, kept_by_type = q.created_by_type,
                    kept_by_id = q.created_by_id, kept_reason = $2
               FROM session_requests q
              WHERE s.id = $1 AND q.id = s.id`,
            sessionId,
            options.keptReason,
          );
        }
        if (count === 1 && !options.manual) {
          await enqueueWebhook(
            tx,
            organizationId,
            'session_started',
            sessionEventPayload(
              { ...row, failureReason: null, endTime: null, buildName, tags: [] },
              false,
            ),
          );
          // Last: it takes the test case's lock (and the Build row's, without waiting), after
          // every other row this transaction writes.
          if (this.testCases) await this.startTestCase(tx, row, capabilities, options.groupRole);
        }
      });
    });
  }

  /**
   * A test session's build information and test case, in the transaction that wrote its row
   * (never a manual one's). A value that cannot be read is left out, named by capability only.
   * A session that names neither writes nothing here, as before test cases.
   */
  private async startTestCase(
    tx: any,
    row: { id: string; organizationId: string; buildId: string | null; devicePlatform: string },
    capabilities: Record<string, unknown>,
    groupRole: string | null | undefined,
  ): Promise<void> {
    const ignored = ignoredCapabilities(capabilities);
    if (ignored.length > 0) log.info(`Session ${row.id}: ignored ${ignored.join(', ')}`);
    const { info } = buildInfoOf(capabilities['xenon:buildInfo']);
    const { ref } = testRefOf(capabilities);
    // Given fields replace the stored ones; a field not given is kept.
    const buildData = buildColumnsOf(info);
    const mergeBuild = row.buildId !== null && Object.keys(buildData).length > 0;
    // Two steps, so a Build row a report holds costs only the information, never the link. The
    // link takes only test keys (its inserts' foreign keys take KEY SHARE on the Build row, which
    // a report's NO KEY UPDATE allows). The merge comes after and takes the row with NOWAIT: a
    // report holds the row and then waits for keys, so a merge that waited on the row while this
    // transaction holds a key would close a cycle (the deadlock detector, at 1 s, inside the 2 s
    // lock timeout, could pick the report). Never waiting there leaves no wait edge from this
    // transaction to a report, so no cycle; the price is that the information is skipped
    // whenever the row is locked at that instant (a report, build information, another
    // session's merge), logged.
    if (ref)
      await this.testCaseStep(tx, row.id, 'test case start', () =>
        this.link(tx, row, ref, groupRole),
      );
    if (mergeBuild) {
      await this.testCaseStep(tx, row.id, 'build information', async () => {
        await tx.$queryRawUnsafe(
          `SELECT 1 FROM "Build" WHERE id = $1 FOR NO KEY UPDATE NOWAIT`,
          row.buildId,
        );
        await tx.build.update({ where: { id: row.buildId }, data: buildData });
      });
    }
  }

  private async link(
    tx: any,
    row: { id: string; organizationId: string; buildId: string | null; devicePlatform: string },
    ref: TestRef,
    groupRole: string | null | undefined,
  ): Promise<void> {
    await this.testCases!.linkSession(
      tx,
      {
        orgId: row.organizationId,
        sessionId: row.id,
        buildId: row.buildId,
        platform: row.devicePlatform,
      },
      { ...ref, role: ref.role ?? groupRole ?? null },
    );
  }

  /**
   * Test-case work (or a session's build information) inside a history transaction, behind a
   * savepoint: a failure there is undone on its own and logged by its code, never losing the
   * session's row or its end with it. A lock it waits on (a test key another transaction holds)
   * gives up after `TEST_CASE_LOCK_TIMEOUT` (55P03), well inside the transaction's own timeout, so
   * the session's row still commits and the test case is left to recovery. The timeout is undone
   * after the step: `SET LOCAL` outlives a released savepoint.
   */
  private async testCaseStep(
    tx: any,
    sessionId: string,
    what: string,
    step: () => Promise<void>,
  ): Promise<void> {
    await tx.$executeRawUnsafe('SAVEPOINT test_case');
    try {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${TEST_CASE_LOCK_TIMEOUT}'`);
      await step();
      await tx.$executeRawUnsafe('SET LOCAL lock_timeout = DEFAULT');
      await tx.$executeRawUnsafe('RELEASE SAVEPOINT test_case');
    } catch (err) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT test_case');
      // A raw query's Postgres code (55P03 for a lock timeout) is under `meta`, Prisma's outside.
      const e = err as { code?: string; meta?: { code?: string } };
      const code = e.meta?.code ?? e.code ?? (err as Error).name;
      log.warn(`Session ${sessionId}: could not record its ${what} (${code})`);
    }
  }

  async ended(
    sessionId: string,
    result: SessionResult,
    reason: string | null = null,
  ): Promise<void> {
    let closed: any = null;
    await this.record(sessionId, 'end', async () => {
      // Set only once the transaction commits: a rolled-back end must write no span.
      closed = await this.db.$transaction(async (tx: any) => {
        const endTime = new Date();
        // Only a running row is closed: a late or repeated end never rewrites a result, and the
        // session's end is announced once.
        const { count } = await tx.session.updateMany({
          where: { id: sessionId, status: 'running' },
          data: {
            status: result,
            endTime,
            failureReason: result === 'failed' ? reason : null,
          },
        });
        if (count === 0) return null;
        const row = await tx.session.findUnique({
          where: { id: sessionId },
          include: { build: { select: { name: true } } },
        });

        // A manual session announces nothing, decided with the row in this transaction.
        if (row.origin !== 'manual') {
          const payload = sessionEventPayload(
            { ...row, buildName: row.build?.name ?? null, tags: parseTags(row.tags) },
            true,
          );
          if (result === 'failed') {
            await enqueueWebhook(tx, row.organizationId, 'session_failed', payload);
          }
          await enqueueWebhook(tx, row.organizationId, 'session_stopped', payload);
        }
        // A lease-only session's request says the queue traces it; /wd/hub traces its own. Read
        // only for a lease-only session's row, which alone carries a trace parent.
        const traced = row.traceParent
          ? true
          : (
              await tx.sessionRequest.findUnique({
                where: { id: sessionId },
                select: { traced: true },
              })
            )?.traced === true;
        // With the close, after the row's lock: its test cases settle on this result.
        if (this.testCases && row.origin !== 'manual') {
          await this.testCaseStep(tx, sessionId, 'test case end', () =>
            this.testCases!.sessionEnded(tx, row.organizationId, sessionId, result, endTime),
          );
        }
        return { ...row, traced };
      });
    });
    // After commit, and only by the call that closed the row: the span is written once.
    if (closed) traceEnded(closed, result, reason);
    // A lapsed lease ending someone's take control is not a test failure: never analysed.
    if (closed && result === 'failed' && closed.origin !== 'manual') this.onFailed?.(sessionId);
  }

  /**
   * At startup: fail every `running` row whose session no longer holds a live ownership lease,
   * with reason `hub_restart`. A v1 session whose lease is still live survives a Hub restart
   * (its Node keeps the device) and is left running. That includes a `/wd/hub` session, whose
   * tunnel died with the old process: nothing records which sessions came through `/wd/hub`, so
   * it shows as running until its lease lapses (up to the lease TTL, 10 min) and the dispatch
   * pass closes it as `lease expired`. Legacy rows, which never had a lease, and
   * sessions whose lease ran out while the Hub was down are closed like any failed end: their
   * allocated request EXPIRED, their webhooks queued in the same transaction, then analysed
   * (`onFailed`) and audited as the Hub's, and their test cases settled. A manual session is
   * closed, expired and audited the same way, but queues no webhooks and is never analysed.
   * Returns how many were failed.
   */
  async recoverOrphans(): Promise<number> {
    const rows: any[] = await this.db.$transaction(async (tx: any) => {
      // Times from the database clock as UTC without a zone, as Prisma and LeaseService store them.
      const closed: any[] = await tx.$queryRawUnsafe(
        `WITH failed AS (
           UPDATE "Session" s
              SET status = 'failed', "endTime" = ${NOW}, failure_reason = $1, "updatedAt" = ${NOW}
            WHERE s.status = 'running'
              AND NOT EXISTS (
                SELECT 1 FROM device_leases l
                 WHERE l.owner_type = 'session' AND l.owner_id = s.id
                   AND l.organization_id = s.organization_id
                   AND ${liveOwnershipLeaseSql('l')})
           RETURNING s.*)
         SELECT f.id, f.name, f.status, f.failure_reason AS "failureReason",
                f."startTime", f."endTime", f.device_udid AS "deviceUdid",
                f.device_name AS "deviceName", f.device_platform AS "devicePlatform",
                f.device_version AS "deviceVersion", f.tags,
                f.organization_id AS "organizationId", b.name AS "buildName",
                f.trace_parent AS "traceParent", f.origin,
                coalesce((SELECT q.traced FROM session_requests q WHERE q.id = f.id), false)
                  AS traced
           FROM failed f LEFT JOIN "Build" b ON b.id = f.build_id`,
        HUB_RESTART,
      );
      if (closed.length === 0) return closed;
      // Their v1 requests, if any, are over too; a legacy row has none.
      await tx.$executeRawUnsafe(
        `UPDATE session_requests
            SET state = 'EXPIRED', settled_at = ${NOW}, failure_reason = $1
          WHERE state = 'ALLOCATED' AND id = ANY($2::text[])`,
        HUB_RESTART,
        closed.map((row) => row.id),
      );
      for (const row of closed) {
        if (row.origin === 'manual') continue; // announces nothing, like `ended`
        const payload = sessionEventPayload({ ...row, tags: parseTags(row.tags) }, true);
        await enqueueWebhook(tx, row.organizationId, 'session_failed', payload);
        await enqueueWebhook(tx, row.organizationId, 'session_stopped', payload);
      }
      return closed;
    });
    // After commit, each on its own: one that fails neither skips the rest nor undoes recovery.
    for (const row of rows) {
      traceEnded(row, 'failed', HUB_RESTART);
      try {
        await this.audit?.record({
          orgId: row.organizationId,
          action: 'session.end',
          actor: SYSTEM_ACTOR,
          target: { type: 'session', id: row.id },
          detail: { reason: HUB_RESTART, result: 'failed' },
        });
      } catch (err) {
        log.warn(`Session ${row.id}: could not audit recovery (${(err as Error).message})`);
      }
      if (row.origin === 'manual') continue;
      if (this.testCases) await this.settleRecovered(row);
      try {
        this.onFailed?.(row.id);
      } catch (err) {
        log.warn(`Session ${row.id}: could not analyse failure (${(err as Error).message})`);
      }
    }
    return rows.length;
  }

  /**
   * Settles the test cases of a session recovery failed. Its own transaction per session, after
   * recovery's commit: settling takes test case locks once per transaction, and recovery closes
   * many rows in one. The row is locked first, as every settling path locks it.
   */
  private async settleRecovered(row: {
    id: string;
    organizationId: string;
    endTime: Date | null;
  }): Promise<void> {
    try {
      await this.db.$transaction(async (tx: any) => {
        await tx.$queryRawUnsafe(
          `SELECT 1 FROM "Session" WHERE id = $1 AND organization_id = $2 FOR UPDATE`,
          row.id,
          row.organizationId,
        );
        await this.testCases!.sessionEnded(
          tx,
          row.organizationId,
          row.id,
          'failed',
          row.endTime ?? new Date(),
        );
      });
    } catch (err) {
      const code = (err as { code?: string }).code ?? (err as Error).name;
      log.warn(`Session ${row.id}: could not settle its test cases after recovery (${code})`);
    }
  }

  /**
   * How a capturing session's device trusts the capture CA, from its start's answer
   * (`captureCaOf`). Best effort, like the rest of a session's history.
   */
  async captureStarted(organizationId: string, sessionId: string, ca: string): Promise<void> {
    await this.record(sessionId, 'capture', async () => {
      await this.db.session.updateMany({
        where: { id: sessionId, organizationId },
        data: { captureCa: ca },
      });
    });
  }

  /**
   * Name a session from its own test. True when saved, otherwise why not. Scoped to the
   * organisation: another organisation's session is not found.
   */
  async rename(organizationId: string, sessionId: string, name: string): Promise<true | string> {
    try {
      const { count } = await this.db.session.updateMany({
        where: { id: sessionId, organizationId },
        data: { name: name.slice(0, MAX_NAME) },
      });
      return count > 0 ? true : 'the session has no record';
    } catch (err) {
      log.warn(`Session ${sessionId}: could not record name (${(err as Error).message})`);
      return 'the record could not be written';
    }
  }

  /**
   * Add a tag to a session; a tag it already has is not added twice. Tags are the JSON list the
   * dashboard's `Session.tags` has always held. True when the session has the tag afterwards.
   */
  async addTag(organizationId: string, sessionId: string, tag: string): Promise<true | string> {
    const wanted = tag.slice(0, MAX_TAG);
    try {
      return await this.db.$transaction(async (tx: any) => {
        // The row is locked so two tags added at once both stay.
        const rows: { tags: string | null }[] = await tx.$queryRaw`
          SELECT tags FROM "Session"
          WHERE id = ${sessionId} AND organization_id = ${organizationId} FOR UPDATE`;
        if (rows.length === 0) return 'the session has no record';
        const tags = parseTags(rows[0].tags);
        if (tags.includes(wanted)) return true;
        if (tags.length >= MAX_TAGS) return `a session holds at most ${MAX_TAGS} tags`;
        await tx.session.update({
          where: { id: sessionId },
          data: { tags: JSON.stringify([...tags, wanted]) },
        });
        return true;
      });
    } catch (err) {
      log.warn(`Session ${sessionId}: could not record tag (${(err as Error).message})`);
      return 'the record could not be written';
    }
  }

  /**
   * Sessions of one organisation that got a device, newest first. `before` continues a listing
   * from the `nextBefore` of the previous page.
   */
  async list(
    organizationId: string,
    options: { limit?: number; before?: Date } = {},
  ): Promise<{ sessions: SessionSummary[]; nextBefore: string | null }> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const rows: any[] = await this.db.session.findMany({
      where: {
        organizationId,
        // Test runs only, as `RunHistory`'s default: never a manual session, kept or not.
        origin: 'test',
        ...(options.before && { startTime: { lt: options.before } }),
      },
      orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: { build: { select: { name: true } } },
    });
    const page = rows.slice(0, limit);
    return {
      sessions: page.map((row) => ({
        id: row.id,
        name: row.name,
        status: row.status,
        build: row.build?.name ?? null,
        startedAt: row.startTime.toISOString(),
        endedAt: row.endTime ? row.endTime.toISOString() : null,
        failureReason: row.failureReason,
        device: {
          udid: row.deviceUdid,
          name: row.deviceName,
          platform: row.devicePlatform,
          version: row.deviceVersion,
        },
        recording: row.videoRecordingEnabled,
        tags: parseTags(row.tags),
        origin: 'test' as const,
        captureCa: row.captureCa ?? null,
      })),
      nextBefore: rows.length > limit ? page[page.length - 1].startTime.toISOString() : null,
    };
  }

  private async record(sessionId: string, what: string, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      log.warn(`Session ${sessionId}: could not record ${what} (${(err as Error).message})`);
    }
  }
}

/**
 * A lease-only session's `xenon.session` span and end count (ADR-0040), from its stored context,
 * written by whichever process closed its row. Nothing for /wd/hub, which traces its own, and
 * nothing for a manual session (ADR-0059): a tester's take control is not a test run, so its end
 * is neither a passed nor a failed session in the metrics. Its create span and start count stay,
 * since they record how the request settled, not a result. Never throws: tracing never fails an
 * end.
 */
function traceEnded(
  row: {
    id: string;
    origin?: string | null;
    traced?: boolean;
    traceParent?: string | null;
    startTime: Date;
    endTime?: Date | null;
    organizationId: string;
    deviceUdid: string;
    devicePlatform?: string | null;
  },
  result: SessionResult,
  reason: string | null,
): void {
  if (!row.traced || row.origin === 'manual') return;
  try {
    const platform = String(row.devicePlatform ?? 'unknown').toLowerCase();
    recordLeaseSession({
      traceParent: row.traceParent ?? null,
      startTime: row.startTime,
      endTime: row.endTime ?? new Date(),
      result,
      reason,
      attributes: {
        [ATTR.SESSION_ID]: row.id,
        [ATTR.ORG_ID]: row.organizationId,
        [ATTR.DEVICE_UDID]: row.deviceUdid,
        [ATTR.DEVICE_PLATFORM]: platform,
      },
    });
    countSessionEnd(platform, result, 'lease');
  } catch (err) {
    log.warn(`Session ${row.id}: could not trace its end (${(err as Error).message})`);
  }
}
