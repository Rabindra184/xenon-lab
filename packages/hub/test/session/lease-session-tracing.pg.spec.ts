/**
 * Spans on lease-only sessions (ADR-0040, XEN-188), against a real Postgres: nothing is held in
 * memory, so the create is written when the request settles and the session when it ends, by
 * whichever service (Hub process) does it, from the context stored with the request. Skipped
 * unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { SpanStatusCode, metrics, trace } from '@opentelemetry/api';
import { hrTimeToMilliseconds } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace-base';
import { DeviceState } from '@xenon-device-management/core';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import { makeV1SessionRouter } from '../../src/routers/v1-session.router';
import { makeV1SessionGroupRouter } from '../../src/routers/v1-session-group.router';
import type { Principal } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { resetInstrumentsForTest } from '../../src/telemetry/tracing';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { cleanDevices } from '../support/cleanDevices';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const PARENT = 'b7ad6b7169203331';
const TP = `00-${TRACE}-${PARENT}-01`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (t: ReadableSpan['startTime']) => hrTimeToMilliseconds(t);

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Lease-only session tracing (real Postgres)',
  function () {
    this.timeout(120_000);

    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });

    let testDb: TestDb;
    let db: any;
    let history: SessionHistory;

    /** A Hub process's session service; two of them share one database like two Hubs. */
    const hub = (
      options: {
        maxGrantAttempts?: number;
        sendCommand?: (nodeId: string, command: any) => Promise<Record<string, unknown>>;
      } = {},
    ) =>
      new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        history,
        maxGrantAttempts: options.maxGrantAttempts ?? 1,
        gateway: { sendCommand: options.sendCommand ?? (async () => ({})) },
      });

    /** Session counters seen, through a meter provider that records what it is given. */
    let counted: { name: string; attributes: Record<string, unknown> }[] = [];
    const meter = {
      createCounter: (name: string) => ({
        add: (_: number, attributes: Record<string, unknown>) => counted.push({ name, attributes }),
      }),
      createHistogram: () => ({ record: () => undefined }),
    };
    const startsCounted = () => counted.filter((c) => c.name === 'xenon.sessions.started');

    /** What another Hub does with a claim it thinks abandoned: back in line. */
    const requeue = (id: string) =>
      db.sessionRequest.updateMany({
        where: { id, state: 'DISPATCHING' },
        data: { state: 'QUEUED', claimedAt: null },
      });

    const addDevice = (udid: string, platform: string) =>
      db.device.create({
        data: {
          udid,
          host: 'mac-1',
          nodeId: 'node-1',
          name: udid,
          platform,
          sdk: '17',
          lifecycleState: DeviceState.AVAILABLE,
          connectionState: 'CONNECTED',
        },
      });

    const spans = (name: string) => exporter.getFinishedSpans().filter((s) => s.name === name);

    before(() => {
      testDb = createTestDb('lease_tracing_test');
      db = testDb.db;
      history = new SessionHistory(db);
      trace.setGlobalTracerProvider(provider);
      metrics.setGlobalMeterProvider({ getMeter: () => meter } as any);
      resetInstrumentsForTest();
    });

    after(async () => {
      trace.disable();
      metrics.disable();
      resetInstrumentsForTest();
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      exporter.reset();
      counted = [];
      await db.session.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await addDevice('pixel-9', 'android');
    });

    it("keeps the caller's trace id, and the create covers intake to grant", async () => {
      const before = Date.now();
      const created = await hub().create(
        ME,
        { platformName: 'Android' },
        { trace: { traceparent: TP } },
      );
      const after = Date.now();
      expect(created.status).to.equal('ALLOCATED');

      const [create] = spans('xenon.session.create');
      expect(create.spanContext().traceId).to.equal(TRACE);
      expect(create.parentSpanContext?.spanId).to.equal(PARENT);
      expect(create.attributes).to.include({
        'xenon.session_id': created.sessionId,
        'xenon.session.path': 'lease',
        'xenon.session.request_outcome': 'ALLOCATED',
        'xenon.device.udid': 'pixel-9',
        'xenon.device.platform': 'android',
      });
      const request = await db.sessionRequest.findUnique({ where: { id: created.sessionId } });
      expect(request).to.include({ traced: true, traceParent: TP });
      // Starts at the stored queued_at (the database clock), ends at the grant.
      expect(ms(create.startTime)).to.be.closeTo(request.queuedAt.getTime(), 1);
      expect(ms(create.endTime)).to.be.within(before - 1000, after + 1);
      expect(ms(create.endTime)).to.be.at.least(ms(create.startTime));

      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ traceId: TRACE, traceParent: TP });
      // The session's own span is not written until it ends.
      expect(spans('xenon.session')).to.have.length(0);
    });

    it('writes the session span when another service ends it through DELETE', async () => {
      const created = await hub().create(
        ME,
        { platformName: 'Android' },
        { trace: { traceparent: TP } },
      );
      // Another Hub process ends it: nothing of the first is needed.
      expect(await hub().end(created.sessionId, ORG, 'assertion failed', 'failed')).to.equal(true);
      const [session] = spans('xenon.session');
      expect(session.spanContext().traceId).to.equal(TRACE);
      expect(session.parentSpanContext?.spanId).to.equal(PARENT);
      expect(session.status.code).to.equal(SpanStatusCode.ERROR);
      expect(session.attributes).to.include({
        'xenon.session.result': 'failed',
        'xenon.session.stop_reason': 'assertion failed',
        'xenon.session.path': 'lease',
      });
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(ms(session.startTime)).to.equal(row.startTime.getTime());
      expect(ms(session.endTime)).to.equal(row.endTime.getTime());
      // A repeated end writes nothing more.
      await hub().end(created.sessionId, ORG);
      expect(spans('xenon.session')).to.have.length(1);
    });

    it('writes the session span from the lease-expiry sweep of another service', async () => {
      const created = await hub().create(
        ME,
        { platformName: 'Android' },
        { ttlMs: 150, trace: { traceparent: TP } },
      );
      await sleep(350);
      await hub().dispatch();
      const [session] = spans('xenon.session');
      expect(session.spanContext().traceId).to.equal(TRACE);
      expect(session.attributes).to.include({
        'xenon.session_id': created.sessionId,
        'xenon.session.result': 'failed',
        'xenon.session.stop_reason': 'lease expired',
      });
    });

    it('starts a new trace for an unreadable traceparent and still serves the request', async () => {
      const created = await hub().create(
        ME,
        { platformName: 'Android' },
        { trace: { traceparent: 'not-a-traceparent' } },
      );
      expect(created.status).to.equal('ALLOCATED');
      const [create] = spans('xenon.session.create');
      expect(create.parentSpanContext).to.equal(undefined);
      const traceId = create.spanContext().traceId;
      expect(traceId).to.not.equal(TRACE);
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row.traceId).to.equal(traceId);
      expect(
        (await db.sessionRequest.findUnique({ where: { id: created.sessionId } })).traceParent,
      ).to.equal(null);

      await hub().end(created.sessionId, ORG);
      const [session] = spans('xenon.session');
      // One trace from request to end: the session is under its create.
      expect(session.spanContext().traceId).to.equal(traceId);
      expect(session.parentSpanContext?.spanId).to.equal(create.spanContext().spanId);
    });

    it('keeps the stored context across the queue and a restart', async () => {
      const queued = await hub().create(
        ME,
        { platformName: 'iOS' },
        { trace: { traceparent: TP } },
      );
      expect(queued.status).to.equal('QUEUED');
      expect(spans('xenon.session.create')).to.have.length(0);
      // The create starts when the request was queued, on the database's clock: a Docker VM's is
      // a few milliseconds off this process's, either way.
      const [{ now: waitedFrom }]: Array<{ now: number }> = await db.$queryRawUnsafe(
        `SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS now`,
      );
      await sleep(200);

      // A new process (the first one is gone) serves it once an iPhone arrives.
      await addDevice('iphone-15', 'ios');
      await hub().dispatch();
      const [create] = spans('xenon.session.create');
      expect(create.spanContext().traceId).to.equal(TRACE);
      expect(create.parentSpanContext?.spanId).to.equal(PARENT);
      expect(ms(create.startTime)).to.be.at.most(waitedFrom + 1);
      expect(ms(create.endTime) - ms(create.startTime)).to.be.at.least(150);
      expect((await db.session.findUnique({ where: { id: queued.sessionId } })).traceId).to.equal(
        TRACE,
      );
    });

    it('writes a failed create for a request that times out, and an unflagged one for a cancel', async () => {
      // No phone at all: every request here settles without a device.
      await db.device.deleteMany();
      const late = await hub().create(
        ME,
        { platformName: 'iOS' },
        { queueTimeoutMs: 50, trace: { traceparent: TP } },
      );
      const cancelled = await hub().create(ME, { platformName: 'iOS' }, { trace: {} });
      // No device was granted, so the platform is the client's: free text, labelled as metrics are.
      const odd = await hub().create(
        ME,
        { platformName: 'Windows Phone <7>' },
        { queueTimeoutMs: 50, trace: {} },
      );
      const notText = await hub().create(
        ME,
        { platformName: 7 },
        { queueTimeoutMs: 50, trace: {} },
      );
      await sleep(150);
      await hub().dispatch();
      await hub().end(cancelled.sessionId, ORG);
      const creates = spans('xenon.session.create');
      const timedOut = creates.find((s) => s.attributes['xenon.session_id'] === late.sessionId)!;
      expect(timedOut.attributes['xenon.session.request_outcome']).to.equal('TIMED_OUT');
      expect(timedOut.status.code).to.equal(SpanStatusCode.ERROR);
      expect(timedOut.spanContext().traceId).to.equal(TRACE);
      expect(timedOut.attributes['xenon.device.platform']).to.equal('ios');
      for (const id of [odd.sessionId, notText.sessionId]) {
        const span = creates.find((s) => s.attributes['xenon.session_id'] === id)!;
        expect(span.attributes['xenon.device.platform']).to.equal('other');
      }
      const cancel = creates.find((s) => s.attributes['xenon.session_id'] === cancelled.sessionId)!;
      expect(cancel.attributes['xenon.session.request_outcome']).to.equal('CANCELLED');
      expect(cancel.status.code).to.equal(SpanStatusCode.UNSET);
    });

    it('writes the session span when startup recovery ends it', async () => {
      const created = await hub().create(
        ME,
        { platformName: 'Android' },
        { trace: { traceparent: TP } },
      );
      // Its lease ran out while the Hub was down.
      await db.deviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 60_000) } });
      expect(await history.recoverOrphans()).to.equal(1);
      const [session] = spans('xenon.session');
      expect(session.spanContext().traceId).to.equal(TRACE);
      expect(session.attributes).to.include({
        'xenon.session_id': created.sessionId,
        'xenon.session.stop_reason': 'hub_restart',
      });
    });

    it('neither counts nor spans the end of a manual session, by DELETE, lapse or recovery', async () => {
      const PERSON = { ...ME, via: 'cookie' as const };
      const manual = { manual: true, trace: { traceparent: TP } };
      const ended = () => counted.filter((c) => c.name === 'xenon.sessions.ended');

      const deleted = await hub().create(PERSON, { platformName: 'Android' }, manual);
      expect(deleted.status).to.equal('ALLOCATED');
      // The create still is a request settled: its span and start count stay.
      expect(spans('xenon.session.create')).to.have.length(1);
      expect(await hub().end(deleted.sessionId, ORG, 'tester stopped', 'failed')).to.equal(true);
      // Each ended session's device is wiped before the next one gets it (ADR-0013).
      await cleanDevices(db);

      // Expired by hand: a TTL short enough to wait out can also run out before create answers.
      const expireLeases = () =>
        db.deviceLease.updateMany({ data: { expiresAt: new Date(Date.now() - 60_000) } });

      const lapsed = await hub().create(PERSON, { platformName: 'Android' }, manual);
      expect(lapsed.status).to.equal('ALLOCATED');
      await expireLeases();
      await hub().dispatch();
      expect((await db.session.findUnique({ where: { id: lapsed.sessionId } })).status).to.equal(
        'failed',
      );
      // The lapsed lease ends, and its device is wiped, before the next session gets it.
      await new LeaseService(db).expireDue();
      await cleanDevices(db);

      const recovered = await hub().create(PERSON, { platformName: 'Android' }, manual);
      expect(recovered.status).to.equal('ALLOCATED');
      await expireLeases();
      expect(await history.recoverOrphans()).to.equal(1);

      expect(spans('xenon.session')).to.have.length(0);
      expect(ended()).to.have.length(0);
    });

    it('reads the traceparent header on POST /sessions and /session-groups', async () => {
      await addDevice('pixel-8', 'android');
      const service = hub();
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.principal = {
          ...ME,
          role: 'engineer',
          platformAdmin: false,
          scopes: 'all',
          via: 'key',
        } as Principal;
        next();
      });
      app.use('/v1/sessions', makeV1SessionRouter(service));
      app.use('/v1/session-groups', makeV1SessionGroupRouter(service));
      const base = await listenLocal(app);

      const one = await request(base)
        .post('/v1/sessions')
        .set('traceparent', TP)
        .send({ capabilities: { platformName: 'Android' } })
        .expect(201);
      expect((await db.session.findUnique({ where: { id: one.body.sessionId } })).traceId).to.equal(
        TRACE,
      );
      const other = '1'.repeat(32);
      const group = await request(base)
        .post('/v1/session-groups')
        .set('traceparent', `00-${other}-${PARENT}-01`)
        .send({ devices: [{ role: 'solo', capabilities: { platformName: 'Android' } }] })
        .expect(201);
      const member = group.body.members[0].sessionId;
      expect((await db.session.findUnique({ where: { id: member } })).traceId).to.equal(other);
      // A malformed header is ignored, never refused.
      await request(base).delete(`/v1/sessions/${one.body.sessionId}`).expect(204);
      await cleanDevices(db);
      await request(base)
        .post('/v1/sessions')
        .set('traceparent', 'garbage')
        .send({ capabilities: { platformName: 'Android' } })
        .expect(201);
    });

    it('traces nothing when the caller does not ask the queue to (the /wd/hub path)', async () => {
      const created = await hub().create(ME, { platformName: 'Android' });
      await hub().end(created.sessionId, ORG);
      expect(exporter.getFinishedSpans()).to.have.length(0);
      const row = await db.session.findUnique({ where: { id: created.sessionId } });
      expect(row).to.include({ traceId: null, traceParent: null });
      expect(
        (await db.sessionRequest.findUnique({ where: { id: created.sessionId } })).traced,
      ).to.equal(false);
    });

    it("puts each member of a group in the caller's trace", async () => {
      await addDevice('pixel-8', 'android');
      const group = await hub().createGroup(
        ME,
        [
          { role: 'caller', capabilities: { platformName: 'Android' } },
          { role: 'callee', capabilities: { platformName: 'Android' } },
        ],
        { trace: { traceparent: TP } },
      );
      expect(group.status).to.equal('ALLOCATED');
      expect(spans('xenon.session.create').map((s) => s.spanContext().traceId)).to.deep.equal([
        TRACE,
        TRACE,
      ]);
      await hub().endGroup(group.groupId, ORG);
      expect(spans('xenon.session')).to.have.length(2);
    });

    it('traces nothing from a grant whose claim another Hub returned to the queue', async () => {
      // The grant is slow; meanwhile another Hub decides the claim was abandoned.
      const slow = hub({
        sendCommand: async (_node, command) => {
          if (command.commandType === 'lease.grant') await requeue(command.params.owner_id);
          return {};
        },
      });
      const created = await slow.create(
        ME,
        { platformName: 'Android' },
        { trace: { traceparent: TP } },
      );
      expect(created.status).to.equal('QUEUED');
      expect(spans('xenon.session.create')).to.have.length(0);
      expect(startsCounted()).to.have.length(0);

      // The same, for a grant the Node refused: the loser neither fails nor traces it.
      let refusedGrants = 0;
      const refused = hub({
        sendCommand: async (_node, command) => {
          if (command.commandType !== 'lease.grant') return {};
          refusedGrants++;
          await requeue(command.params.owner_id);
          throw new Error('refused');
        },
      });
      await addDevice('pixel-8', 'android');
      await refused.dispatch();
      expect(refusedGrants).to.equal(1);
      expect(
        (await db.sessionRequest.findUnique({ where: { id: created.sessionId } })).state,
      ).to.equal('QUEUED');
      expect(spans('xenon.session.create')).to.have.length(0);
      expect(startsCounted()).to.have.length(0);
    });

    it('writes one failed create per member once the grants are used up', async () => {
      await addDevice('pixel-8', 'android');
      const refusing = hub({
        maxGrantAttempts: 2,
        sendCommand: async (_node, command) => {
          if (command.commandType === 'lease.grant') throw new Error('refused');
          return {};
        },
      });
      const group = await refusing.createGroup(
        ME,
        [
          { role: 'caller', capabilities: { platformName: 'Android' } },
          { role: 'callee', capabilities: { platformName: 'Android' } },
        ],
        { trace: { traceparent: TP } },
      );
      expect(group.status).to.equal('QUEUED');
      expect(spans('xenon.session.create')).to.have.length(0);
      await refusing.dispatch();
      expect((await refusing.getGroup(group.groupId, ORG))!.status).to.equal('FAILED');
      const creates = spans('xenon.session.create');
      expect(creates.map((c) => c.attributes['xenon.session.request_outcome'])).to.deep.equal([
        'FAILED',
        'FAILED',
      ]);
      expect(new Set(creates.map((c) => c.attributes['xenon.session_id']))).to.have.length(2);
      expect(startsCounted().map((c) => c.attributes)).to.deep.equal([
        { platform: 'android', outcome: 'failed', path: 'lease' },
        { platform: 'android', outcome: 'failed', path: 'lease' },
      ]);
    });

    it('writes one session span when DELETE races the lease-expiry sweep', async () => {
      const created = await hub().create(
        ME,
        { platformName: 'Android' },
        { ttlMs: 200, trace: { traceparent: TP } },
      );
      // Both ends at once, from three Hubs, while the lease is live and again once it lapsed.
      await Promise.all([
        hub().end(created.sessionId, ORG),
        hub().end(created.sessionId, ORG),
        hub().dispatch(),
      ]);
      await cleanDevices(db);
      const other = await hub().create(
        ME,
        { platformName: 'Android' },
        { ttlMs: 150, trace: { traceparent: TP } },
      );
      await sleep(350);
      await Promise.all([
        hub().end(other.sessionId, ORG, 'late', 'failed'),
        hub().get(other.sessionId, ORG),
        hub().dispatch(),
        hub().dispatch(),
      ]);
      const ended = spans('xenon.session').map((s) => s.attributes['xenon.session_id']);
      expect(ended.filter((id) => id === created.sessionId)).to.have.length(1);
      expect(ended.filter((id) => id === other.sessionId)).to.have.length(1);
      expect(counted.filter((c) => c.name === 'xenon.sessions.ended')).to.have.length(2);
    });
  },
);
