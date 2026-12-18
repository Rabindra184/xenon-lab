/**
 * Session rows written for v1 sessions, against a real Postgres. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import { LeaseService } from '../../src/lease/LeaseService';
import {
  LeasedSessionService,
  ManualNotAllowedError,
} from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import { cleanDevices } from '../support/cleanDevices';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID, type Principal } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
/** The same person signed in on the dashboard: the one kind of caller that may take control. */
const ME_BY_COOKIE = { ...ME, via: 'cookie' as const };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

(TEST_DATABASE_URL ? describe : describe.skip)('Session history (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let sessions: LeasedSessionService;
  let grant: () => Promise<Record<string, unknown>>;
  let history: SessionHistory;
  let failed: string[];

  before(() => {
    testDb = createTestDb('history_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.webhookEndpoint.deleteMany();
    await db.session.deleteMany();
    await db.build.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.device.create({
      data: {
        udid: 'pixel-9',
        host: 'mac-1',
        nodeId: 'node-1',
        name: 'Pixel 9 Pro XL',
        platform: 'android',
        sdk: '17',
        lifecycleState: DeviceState.AVAILABLE,
        connectionState: 'CONNECTED',
      },
    });
    grant = async () => ({});
    failed = [];
    history = new SessionHistory(db);
    history.onFailed = (id) => failed.push(id);
    sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      history,
      maxGrantAttempts: 1,
      gateway: { sendCommand: () => grant() },
    });
  });

  it('records a running session with its device and build, and closes it on end', async () => {
    const created = await sessions.create(ME, {
      platformName: 'Android',
      'xenon:build': 'nightly-42',
      'xenon:name': 'login flow',
    });
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({
      status: 'running',
      name: 'login flow',
      nodeId: 'node-1',
      deviceUdid: 'pixel-9',
      devicePlatform: 'android',
      deviceVersion: '17',
      deviceName: 'Pixel 9 Pro XL',
      buildId: 'build:nightly-42',
      endTime: null,
      organizationId: ORG,
    });
    expect(JSON.parse(row.desiredCapabilities)).to.include({ 'xenon:build': 'nightly-42' });
    expect((await db.build.findUnique({ where: { id: 'build:nightly-42' } })).name).to.equal(
      'nightly-42',
    );

    await sessions.end(created.sessionId, ORG);
    const ended = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(ended.status).to.equal('success');
    expect(ended.endTime).to.be.instanceOf(Date);
  });

  it('records a failed run with its reason, and never rewrites a closed row', async () => {
    const created = await sessions.create(ME, { platformName: 'Android' });
    await sessions.end(created.sessionId, ORG, 'assertion failed on checkout', 'failed');
    await sessions.end(created.sessionId, ORG, 'late duplicate', 'success');
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'failed', failureReason: 'assertion failed on checkout' });
    expect(row.buildId).to.equal(null);
  });

  it('records nothing for a request that never got a device', async () => {
    const queued = await sessions.create(ME, { platformName: 'iOS' });
    expect(queued.status).to.equal('QUEUED');
    await sessions.end(queued.sessionId, ORG);
    grant = async () => {
      throw new Error('refused');
    };
    const refused = await sessions.create(ME, { platformName: 'Android' });
    expect(refused.status).to.equal('FAILED');
    expect(await db.session.count()).to.equal(0);
  });

  it("keeps the client's result when a poll lands while the session is being ended", async () => {
    // A poll that arrives the moment the lease is released, before end() has settled the
    // request, must not take it for a lapsed lease and file the session as failed.
    let polled: string | undefined;
    class PollingLeases extends LeaseService {
      async release(...args: Parameters<LeaseService['release']>): Promise<boolean> {
        const released = await super.release(...args);
        if (polled) await sessions.get(polled, ORG);
        return released;
      }
    }
    sessions = new LeasedSessionService({
      leases: new PollingLeases(db),
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      maxGrantAttempts: 1,
      gateway: { sendCommand: () => grant() },
    });
    const created = await sessions.create(ME, { platformName: 'Android' });
    polled = created.sessionId;

    expect(await sessions.end(created.sessionId, ORG, 'session_ended', 'success')).to.equal(true);

    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'success' });
    expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('ENDED');
  });

  it('closes the session with its result even when releasing the lease fails', async () => {
    // Once the request is ENDED no lapsed-session pass would close the row, so end() must.
    class FailingLeases extends LeaseService {
      async release(): Promise<boolean> {
        throw new Error('database went away');
      }
    }
    sessions = new LeasedSessionService({
      leases: new FailingLeases(db),
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      maxGrantAttempts: 1,
      gateway: { sendCommand: () => grant() },
    });
    const created = await sessions.create(ME, { platformName: 'Android' });

    let thrown: unknown;
    await sessions.end(created.sessionId, ORG, 'checkout broke', 'failed').catch((err) => {
      thrown = err;
    });

    expect(thrown).to.be.instanceOf(Error);
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'failed', failureReason: 'checkout broke' });
    expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('ENDED');
  });

  it('marks a session failed when its lease runs out', async () => {
    const created = await sessions.create(ME, { platformName: 'Android' }, { ttlMs: 150 });
    await sleep(350);
    expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('EXPIRED');
    const row = await db.session.findUnique({ where: { id: created.sessionId } });
    expect(row).to.include({ status: 'failed', failureReason: 'lease expired' });
  });
  describe('manual sessions', () => {
    beforeEach(async () => {
      // Without a subscribed endpoint nothing is ever queued, and silence would prove nothing.
      await db.webhookEndpoint.create({
        data: {
          organizationId: ORG,
          name: 'ci',
          url: 'https://hooks.example.test/x',
          secret: 'not-a-real-secret',
          events: ['session_started', 'session_failed', 'session_stopped'],
          createdByType: 'user',
          createdById: 'admin',
        },
      });
    });

    const deliveriesFor = async (sessionId: string): Promise<string[]> =>
      (
        await db.$queryRawUnsafe(
          `SELECT event FROM webhook_deliveries WHERE payload->>'sessionId' = $1
            ORDER BY created_at, event`,
          sessionId,
        )
      ).map((r: { event: string }) => r.event);

    // Expired by hand: a TTL short enough to wait out can also run out before create answers.
    const expireLeases = () =>
      db.deviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 60_000) } });

    /** A Hub that has just restarted: a fresh history over the same database. */
    const restartedHub = (): SessionHistory => {
      const fresh = new SessionHistory(db);
      fresh.onFailed = (id) => failed.push(id);
      return fresh;
    };

    it('an unkept manual session queues no webhook on start or end', async () => {
      const created = await sessions.create(
        ME_BY_COOKIE,
        { platformName: 'Android', 'xenon:name': 'Manual control' },
        { manual: true },
      );
      expect(created.status).to.equal('ALLOCATED');
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ status: 'running', origin: 'manual', keptAt: null });
      expect(await deliveriesFor(created.sessionId)).to.deep.equal([]);

      // A closed tab: renewals stop and the lease lapses, ended failed / lease expired.
      await expireLeases();
      expect((await sessions.get(created.sessionId, ORG))!.status).to.equal('EXPIRED');
      const ended = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(ended).to.include({ status: 'failed', failureReason: 'lease expired' });
      expect(await deliveriesFor(created.sessionId)).to.deep.equal([]);
    });

    it('an unkept manual session queues no webhook on orphan recovery', async () => {
      const created = await sessions.create(
        ME_BY_COOKIE,
        { platformName: 'Android' },
        { manual: true },
      );
      // Overdue but not swept: the lease row is still ACTIVE, as after a Hub that was down.
      await expireLeases();
      const audited: any[] = [];
      const fresh = restartedHub();
      fresh.audit = { record: async (event: any) => void audited.push(event) };
      expect(await fresh.recoverOrphans()).to.equal(1);

      // Closed and its request over, so it never stays running; the access record stands.
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ status: 'failed', failureReason: 'hub_restart', origin: 'manual' });
      const request = await db.sessionRequest.findUnique({ where: { id: created.sessionId } });
      expect(request).to.include({ state: 'EXPIRED', failureReason: 'hub_restart' });
      expect(audited.map((e) => e.action)).to.deep.equal(['session.end']);
      expect(await deliveriesFor(created.sessionId)).to.deep.equal([]);
    });

    it('a test session still queues session_started and session_stopped', async () => {
      const created = await sessions.create(ME, { platformName: 'Android' });
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ origin: 'test' });
      await sessions.end(created.sessionId, ORG);
      expect(await deliveriesFor(created.sessionId)).to.deep.equal([
        'session_started',
        'session_stopped',
      ]);
    });

    it('a manual session never calls onFailed, from ended or recoverOrphans', async () => {
      const ended = await sessions.create(
        ME_BY_COOKIE,
        { platformName: 'Android' },
        { manual: true },
      );
      await sessions.end(ended.sessionId, ORG, 'lease expired', 'failed');
      expect(await db.session.findUnique({ where: { id: ended.sessionId } })).to.include({
        status: 'failed',
      });
      // Its device is wiped before the next session gets it (ADR-0013).
      await cleanDevices(db);

      const orphan = await sessions.create(
        ME_BY_COOKIE,
        { platformName: 'Android' },
        { manual: true },
      );
      await expireLeases();
      expect(await restartedHub().recoverOrphans()).to.equal(1);
      expect(failed).to.deep.equal([]);

      // The orphan's expired lease ends, and its device is wiped, before the next session.
      await new LeaseService(db).expireDue();
      await cleanDevices(db);
      // A failed test session is still analysed.
      const test = await sessions.create(ME, { platformName: 'Android' });
      await sessions.end(test.sessionId, ORG, 'assertion failed', 'failed');
      expect(failed).to.deep.equal([test.sessionId]);
      // The orphan was the row recovery closed, so its silence is not a recovery that missed it.
      expect(await db.session.findUnique({ where: { id: orphan.sessionId } })).to.include({
        status: 'failed',
        failureReason: 'hub_restart',
      });
    });

    it('manual true with xenon:record true starts kept with reason recording', async () => {
      const created = await sessions.create(
        ME_BY_COOKIE,
        { platformName: 'Android', 'xenon:record': true },
        { manual: true },
      );
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({
        origin: 'manual',
        keptByType: 'user',
        keptById: 'tester',
        keptReason: 'recording',
      });
      expect(row.keptAt).to.be.instanceOf(Date);
      expect(Math.abs(row.keptAt.getTime() - Date.now())).to.be.below(60_000);
      expect(await deliveriesFor(created.sessionId)).to.deep.equal([]);
    });

    it('a test session asking to be recorded is never marked kept', async () => {
      const created = await sessions.create(ME, { platformName: 'Android', 'xenon:record': true });
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ origin: 'test', keptAt: null, keptReason: null });
    });

    it('manual true is refused for a service account, an OAuth agent and the bootstrap key', async () => {
      const callers: Pick<Principal, 'orgId' | 'actor' | 'via'>[] = [
        { orgId: ORG, actor: { type: 'service_account', id: 'ci' }, via: 'key' },
        { orgId: ORG, actor: { type: 'user', id: 'tester' }, via: 'oauth' },
        { orgId: ORG, actor: { type: 'bootstrap', id: 'bootstrap' }, via: 'bootstrap' },
        // Nothing says how it signed in: refused, never assumed to be a person.
        { orgId: ORG, actor: { type: 'user', id: 'tester' } } as any,
      ];
      for (const caller of callers) {
        let thrown: unknown;
        await sessions
          .create(caller, { platformName: 'Android' }, { manual: true })
          .catch((err) => (thrown = err));
        expect(thrown, JSON.stringify(caller)).to.be.instanceOf(ManualNotAllowedError);
        expect((thrown as ManualNotAllowedError).code).to.equal('manual_not_allowed');
      }
      expect(await db.sessionRequest.count()).to.equal(0);
      expect(await db.session.count()).to.equal(0);
    });

    it('manual true is refused on a /wd/hub session, even from a person', async () => {
      let thrown: unknown;
      await sessions
        .create(ME_BY_COOKIE, { platformName: 'Android' }, { manual: true, webdriver: true })
        .catch((err) => (thrown = err));
      expect(thrown).to.be.instanceOf(ManualNotAllowedError);
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    it("a person's own key may take control", async () => {
      const created = await sessions.create(
        { ...ME, via: 'key' },
        { platformName: 'Android' },
        { manual: true },
      );
      const request = await db.sessionRequest.findUnique({ where: { id: created.sessionId } });
      expect(request.manual).to.equal(true);
    });
  });
});
