/**
 * SDK leases (XEN-185, ADR-0030) against a real Postgres: the lease service with fake Nodes behind
 * the gateway, in one line with sessions; then the real Hub for the plugin's path, `/xenon/mcp`
 * and the WebDriver token its session tool hands out. Skipped unless XENON_TEST_DATABASE_URL is set
 * (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DeviceState } from '@xenon-device-management/core';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { SdkLeaseError, SdkLeaseService } from '../../src/lease/SdkLeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { ReservationManager } from '../../src/reservation/ReservationManager';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'ci' } };
const OTHER = { orgId: ORG, actor: { type: 'user' as const, id: 'someone-else' } };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function refusal(p: Promise<unknown>): Promise<SdkLeaseError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SdkLeaseError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

(TEST_DATABASE_URL ? describe : describe.skip)('SDK leases (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;

  before(() => {
    testDb = createTestDb('sdk_leases_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  describe('the lease service, in line with sessions', () => {
    let server: http.Server;
    let gateway: NodeGateway;
    let android: FakeNode;
    let ios: FakeNode;
    let leases: LeaseService;
    let queue: SessionQueue;
    let sessions: LeasedSessionService;
    let sdk: SdkLeaseService;
    let cleanup: DeviceCleanupService;
    const ANDROID = { platform: 'android' as const };
    const IOS = { platform: 'ios' as const };

    async function report(node: FakeNode, udids: string[], platform: 'android' | 'ios') {
      const stored = once(gateway, 'inventory');
      node.inventory(udids.map((udid) => ({ udid, platform })));
      await stored;
    }
    const deviceState = async (udid: string) =>
      (await db.device.findFirst({ where: { udid } })).lifecycleState;
    const statusOf = async (id: string) => (await sessions.get(id, ORG))!.status;

    const dispatching = new Set<Promise<unknown>>();

    /** Finish the cleanup rounds ended leases opened (ADR-0013), then serve the queue. */
    async function cleaned(): Promise<void> {
      await cleanup.sweep();
      await cleanup.idle();
      // The dispatches the 'cleaned' listener started, so none is still claiming a request.
      await Promise.all([...dispatching]);
      dispatching.clear();
      await sessions.dispatch();
    }

    beforeEach(async () => {
      await db.sdkLease.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      server = http.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 300 });
      gateway.attach(server);
      android = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await android.connect({ name: 'linux-1', enrollmentToken: 'enroll' });
      ios = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await ios.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
      leases = new LeaseService(db);
      queue = new SessionQueue(db);
      sdk = new SdkLeaseService({ db, leases, queue });
      cleanup = new DeviceCleanupService({ db, gateway });
      sessions = new LeasedSessionService({
        leases,
        queue,
        gateway,
        sdkLeases: sdk,
        commandTimeoutMs: 1_000,
        // Rounds finish only in cleaned(): a device freed in the middle of the end's own dispatch
        // pass would go to whichever request that pass had reached, not the first in line.
        cleanup: { kick: () => undefined },
      });
      sdk.setDispatch(() => sessions.dispatch());
      // As the Hub does: a cleaned device is free again, so serve whoever waits for one.
      cleanup.on('cleaned', () => {
        dispatching.add(sessions.dispatch().catch(() => undefined));
      });
      await report(android, ['pixel'], 'android');
      await report(ios, ['iphone'], 'ios');
    });

    afterEach(async () => {
      sessions.stop();
      sdk.stop();
      cleanup.stop();
      await cleanup.idle();
      cleanup.removeAllListeners();
      await android.crash();
      await ios.crash();
      await gateway.close();
      await new Promise((resolve) => server.close(resolve));
    });

    it("grants a device with the plugin's answer, reserved for the lease alone", async () => {
      const answer = await sdk.create(ME, { filters: ANDROID, reason: 'nightly' });
      expect(answer.status).to.equal('granted');
      const body = (answer as any).body;
      expect(body.device).to.include({ udid: 'pixel', platform: 'android' });
      expect(body.members).to.have.length(1);
      expect(body.heartbeatSeconds).to.equal(30);
      expect(body.leaseToken).to.be.a('string').with.length.greaterThan(20);
      // 30 minutes by default.
      expect(body.expiresAt - Date.now()).to.be.within(29 * 60_000, 31 * 60_000);
      expect(body.appiumCapabilities).to.include({
        platformName: 'Android',
        'appium:udid': 'pixel',
        'xenon:lease': body.leaseId,
        'xenon:leaseMember': 0,
      });
      expect(body.appiumCapabilities['xe:options']).to.include({
        leaseId: body.leaseId,
        leaseMember: 0,
      });
      expect(await deviceState('pixel')).to.equal(DeviceState.RESERVED);
      const [reservation] = await db.deviceLease.findMany({ where: { state: 'ACTIVE' } });
      expect(reservation).to.include({
        kind: 'RESERVATION',
        ownerType: 'sdk_lease',
        ownerId: body.leaseId,
        groupId: body.leaseId,
      });
      // Its token is stored only as a hash.
      const row = await db.sdkLease.findUnique({ where: { id: body.leaseId } });
      expect(JSON.stringify(row)).to.not.contain(body.leaseToken);
      // Without a heartbeat the reservation runs out after three missed ones, not at the end.
      expect(reservation.expiresAt.getTime() - Date.now()).to.be.within(80_000, 95_000);
      // The reservation API is for plain reservations: it neither lists nor releases this one.
      const manager = new ReservationManager(leases, db);
      expect(await manager.listReservations(ORG)).to.deep.equal([]);
      expect((await manager.release(ORG, 'pixel', 'ci').catch((e) => e)).message).to.contain(
        'not reserved',
      );
    });

    it('refuses at once with 404 when nothing could match and 409 when all are busy', async () => {
      const none = await refusal(
        sdk.create(ME, { filters: { platform: 'android', udid: 'nope' } }),
      );
      expect(none).to.include({ status: 404, code: 'no_matching_device' });
      await sdk.create(ME, { filters: ANDROID });
      const busy = await refusal(sdk.create(ME, { filters: ANDROID }));
      expect(busy).to.include({ status: 409, code: 'all_matching_busy' });
      expect(busy.extra).to.deep.equal({ retryAfterMs: 2_000 });
      const bad = await refusal(sdk.create(ME, { filters: ANDROID, members: [] }));
      expect(bad).to.include({ status: 400, code: 'bad_request' });
      expect((await refusal(sdk.create(ME, { filters: { platform: 'Android' } }))).status).to.equal(
        400,
      );
    });

    it('leases several devices all or none, one token for the group', async () => {
      const blocker = await sessions.create(ME, { platformName: 'iOS' });
      expect(blocker.status).to.equal('ALLOCATED');
      const pair = { members: [{ filters: ANDROID }, { filters: IOS }] };
      expect((await refusal(sdk.create(ME, pair))).code).to.equal('all_matching_busy');
      // Nothing was taken for the half that was free.
      expect(await deviceState('pixel')).to.equal(DeviceState.AVAILABLE);
      await sessions.end(blocker.sessionId, ORG);
      await cleaned();
      const answer = (await sdk.create(ME, pair)) as any;
      expect(answer.body.members.map((m: any) => m.device.udid)).to.deep.equal(['pixel', 'iphone']);
      expect(answer.body.members[1].appiumCapabilities['xenon:leaseMember']).to.equal(1);
      // A session on a group lease must say which member it is.
      const unnamed = await refusal(
        sessions.create(ME, { platformName: 'Android', 'xenon:lease': answer.body.leaseId }),
      );
      expect(unnamed.message).to.contain('xe:options.leaseMember');
      await sdk.release(ORG, answer.body.leaseId, answer.body.leaseToken);
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);
    });

    it('waits in one line with sessions: a waiting group ahead keeps the device it holds', async () => {
      const blocker = await sessions.create(ME, { platformName: 'iOS' });
      // A session group asks first and holds the free Pixel while the iPhone is busy.
      const group = await sessions.createGroup(ME, [
        { role: 'caller', capabilities: { platformName: 'Android' } },
        { role: 'callee', capabilities: { platformName: 'iOS' } },
      ]);
      expect(group.status).to.equal('QUEUED');
      // The lease asks later for the Pixel: it may not take the held device, so it waits behind.
      const waiting = (await sdk.create(ME, { filters: ANDROID, waitMs: 60_000 })) as any;
      expect(waiting.status).to.equal('waiting');
      expect(waiting.body).to.include({ status: 'waiting', position: 2 });
      // A lease that will not wait counts as the last in line: busy.
      expect((await refusal(sdk.create(ME, { filters: ANDROID }))).code).to.equal(
        'all_matching_busy',
      );
      await sessions.end(blocker.sessionId, ORG);
      await cleaned();
      expect((await sessions.getGroup(group.groupId, ORG))!.status).to.equal('ALLOCATED');
      const still = await sdk.get(ORG, waiting.body.leaseId, waiting.body.leaseToken);
      expect(still.status).to.equal('waiting');
      expect((still as any).body.position).to.equal(1);
      // Extending a lease that still waits is refused.
      expect(
        (await refusal(sdk.extend(ORG, waiting.body.leaseId, waiting.body.leaseToken, 60_000)))
          .code,
      ).to.equal('lease_waiting');
      // A GET that waits answers as soon as the device is the lease's.
      const got = sdk.get(ORG, waiting.body.leaseId, waiting.body.leaseToken, 10_000);
      await sessions.endGroup(group.groupId, ORG);
      await cleaned();
      const granted = (await got) as any;
      expect(granted.status).to.equal('granted');
      expect(granted.body.device.udid).to.equal('pixel');
      // Its place in line is no session: no session route can read it.
      expect(await sessions.get(waiting.body.leaseId, ORG)).to.equal(null);
    });

    it('runs only its creator’s sessions that name it, and takes the device back between them', async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      // A plain session of the same caller does not get the leased Pixel.
      const plain = await sessions.create(ME, { platformName: 'Android' }, { queueTimeoutMs: 400 });
      expect(plain.status).to.equal('QUEUED');
      // Nobody else's session gets it, naming the lease or not.
      const other = await refusal(
        sessions.create(OTHER, { platformName: 'Android', 'xenon:lease': lease.leaseId }),
      );
      expect(other).to.include({ status: 403, code: 'lease_not_held' });
      const onLease = await sessions.create(ME, {
        platformName: 'Android',
        'xenon:lease': lease.leaseId,
      });
      expect(onLease.status).to.equal('ALLOCATED');
      expect((onLease as any).device.udid).to.equal('pixel');
      await sessions.end(onLease.sessionId, ORG);
      // Once cleaned, the device is back with the lease, not in the pool.
      await cleaned();
      expect(await deviceState('pixel')).to.equal(DeviceState.RESERVED);
      await sleep(500);
      await sessions.dispatch();
      expect(await statusOf(plain.sessionId)).to.equal('TIMED_OUT');
      await sdk.release(ORG, lease.leaseId, lease.leaseToken);
      expect(await deviceState('pixel')).to.equal(DeviceState.AVAILABLE);
      // A session queued on a lease that has ended fails rather than taking any device.
      const late = await refusal(
        sessions.create(ME, { platformName: 'Android', 'xenon:lease': lease.leaseId }),
      );
      expect(late.code).to.equal('lease_not_held');
    });

    it('keeps the lease token out of everything a session stores or sends', async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      // A client passes the lease's capabilities on as they are, token and all.
      const run = await sessions.create(ME, lease.appiumCapabilities);
      expect(run.status).to.equal('ALLOCATED');
      const request = await db.sessionRequest.findUnique({ where: { id: run.sessionId } });
      expect(JSON.stringify(request.capabilities)).to.not.contain(lease.leaseToken);
      expect(request.capabilities['xe:options']).to.deep.equal({
        leaseId: lease.leaseId,
        leaseMember: 0,
      });
      const grant = android.executed.find((c: any) => c.command_type === 'lease.grant');
      expect(JSON.stringify(grant)).to.not.contain(lease.leaseToken);
      await sessions.end(run.sessionId, ORG);
      await sdk.release(ORG, lease.leaseId, lease.leaseToken);
    });

    it("never gives a lease's device to a caller who only names the lease as a reservation", async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      const bootstrap = { orgId: ORG, actor: { type: 'bootstrap' as const, id: 'bootstrap' } };
      const named = await sessions.create(
        bootstrap,
        { platformName: 'Android', 'xenon:reservedBy': lease.leaseId },
        { queueTimeoutMs: 300 },
      );
      expect(named.status).to.equal('QUEUED');
      await sleep(400);
      await sessions.dispatch();
      expect(await statusOf(named.sessionId)).to.equal('TIMED_OUT');
      expect(await deviceState('pixel')).to.equal(DeviceState.RESERVED);
      await sdk.release(ORG, lease.leaseId, lease.leaseToken);
    });

    it('lets a running session outlive the lease it started on', async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      const run = await sessions.create(ME, {
        platformName: 'Android',
        'xenon:lease': lease.leaseId,
      });
      expect(run.status).to.equal('ALLOCATED');
      await sdk.release(ORG, lease.leaseId, lease.leaseToken);
      expect(await statusOf(run.sessionId)).to.equal('ALLOCATED');
      await sessions.end(run.sessionId, ORG);
      await cleaned();
      expect(await deviceState('pixel')).to.equal(DeviceState.AVAILABLE);
    });

    it('ends after three missed heartbeats, and says so to its holder', async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      const beat = await sdk.heartbeat(ORG, lease.leaseId, lease.leaseToken);
      expect(beat.expiresAt).to.equal(lease.expiresAt);
      // The client went away 2 minutes ago, and the reservation has run out on the clock.
      await db.$executeRawUnsafe(
        `UPDATE sdk_leases SET heartbeat_at = heartbeat_at - interval '2 minutes' WHERE id = $1`,
        lease.leaseId,
      );
      await db.$executeRawUnsafe(
        `UPDATE device_leases SET expires_at = (now() AT TIME ZONE 'utc') - interval '1 second'
          WHERE group_id = $1`,
        lease.leaseId,
      );
      await leases.expireDue();
      expect(await sdk.sweep()).to.equal(1);
      const gone = await refusal(sdk.get(ORG, lease.leaseId, lease.leaseToken));
      expect(gone).to.include({ status: 410, code: 'gone' });
      expect(gone.extra).to.deep.equal({ reason: 'missed_heartbeats' });
      expect((await refusal(sdk.release(ORG, lease.leaseId, lease.leaseToken))).status).to.equal(
        404,
      );
      expect(await deviceState('pixel')).to.equal(DeviceState.AVAILABLE);
    });

    it("needs no heartbeat when it is an agent's, and lasts 15 minutes by default", async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID }, { agent: true })) as any).body;
      expect(lease.expiresAt - Date.now()).to.be.within(14 * 60_000, 16 * 60_000);
      const [reservation] = await db.deviceLease.findMany({ where: { state: 'ACTIVE' } });
      expect(Math.abs(reservation.expiresAt.getTime() - lease.expiresAt)).to.be.below(2_000);
      await db.$executeRawUnsafe(
        `UPDATE sdk_leases SET heartbeat_at = heartbeat_at - interval '1 hour' WHERE id = $1`,
        lease.leaseId,
      );
      expect(await sdk.sweep()).to.equal(0);
      expect((await sdk.get(ORG, lease.leaseId, lease.leaseToken)).status).to.equal('granted');
    });

    it('extends without ever shortening, and never past 24 hours after the grant', async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      const shorter = await sdk.extend(ORG, lease.leaseId, lease.leaseToken, 60_000);
      expect(shorter.expiresAt).to.equal(lease.expiresAt);
      const longer = await sdk.extend(ORG, lease.leaseId, lease.leaseToken, 3_600_000);
      expect(longer.expiresAt - Date.now()).to.be.within(59 * 60_000, 61 * 60_000);
      const capped = await sdk.extend(ORG, lease.leaseId, lease.leaseToken, 48 * 3_600_000);
      const row = await db.sdkLease.findUnique({ where: { id: lease.leaseId } });
      expect(capped.expiresAt - row.grantedAt.getTime()).to.equal(24 * 3_600_000);
      expect(
        (await refusal(sdk.extend(ORG, lease.leaseId, lease.leaseToken, 'x'))).status,
      ).to.equal(400);
    });

    it('answers a wrong token, an unknown lease and another organisation alike', async () => {
      const lease = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      const wrong = await refusal(sdk.heartbeat(ORG, lease.leaseId, 'not-the-token'));
      const unknown = await refusal(sdk.heartbeat(ORG, 'no-such-lease', lease.leaseToken));
      const foreign = await refusal(sdk.heartbeat('org_other', lease.leaseId, lease.leaseToken));
      for (const err of [wrong, unknown, foreign]) {
        expect(err).to.include({ status: 403, code: 'token_mismatch' });
      }
      expect((await refusal(sdk.get(ORG, lease.leaseId, undefined))).code).to.equal(
        'missing_lease_token',
      );
    });

    /** Unplugged two minutes ago. A trigger stamps the change itself, so backdate it after. */
    async function unplug(udid: string) {
      await db.device.updateMany({ where: { udid }, data: { connectionState: 'DISCONNECTED' } });
      await db.device.updateMany({
        where: { udid },
        data: { connectionChangedAt: new Date(Date.now() - 120_000) },
      });
    }

    it('ends a group lease when one of its devices is lost, but not a lease of one device', async () => {
      const pair = (
        (await sdk.create(ME, {
          members: [{ filters: ANDROID }, { filters: IOS }],
        })) as any
      ).body;
      await unplug('iphone');
      expect(await sdk.sweep()).to.equal(1);
      const gone = await refusal(sdk.get(ORG, pair.leaseId, pair.leaseToken));
      expect(gone.extra.reason).to.equal('member 1 (iphone) disconnected');
      expect(await deviceState('pixel')).to.equal(DeviceState.AVAILABLE);
      // A lease of one device keeps going while its device is away.
      const single = ((await sdk.create(ME, { filters: ANDROID })) as any).body;
      await unplug('pixel');
      expect(await sdk.sweep()).to.equal(0);
      expect((await sdk.get(ORG, single.leaseId, single.leaseToken)).status).to.equal('granted');
    });

    it('leaves the line, holding nothing, when a waiting lease misses its heartbeats', async () => {
      await sessions.create(ME, { platformName: 'iOS' });
      const waiting = (
        (await sdk.create(ME, {
          members: [{ filters: ANDROID }, { filters: IOS }],
          waitMs: 60_000,
        })) as any
      ).body;
      expect(waiting.status).to.equal('waiting');
      // It holds the free Pixel: a plain session behind it waits.
      const later = await sessions.create(ME, { platformName: 'Android' });
      expect(later.status).to.equal('QUEUED');
      await db.$executeRawUnsafe(
        `UPDATE sdk_leases SET heartbeat_at = heartbeat_at - interval '5 minutes' WHERE id = $1`,
        waiting.leaseId,
      );
      expect(await sdk.sweep()).to.equal(1);
      await sessions.dispatch();
      expect(await statusOf(later.sessionId)).to.equal('ALLOCATED');
      const gone = await refusal(sdk.get(ORG, waiting.leaseId, waiting.leaseToken));
      expect(gone.extra.reason).to.equal('missed_heartbeats');
    });
  });

  describe('the real Hub: the plugin path, /xenon/mcp and the WebDriver token', () => {
    let server: http.Server;
    let node: FakeNode;
    let key: string;
    let keyId: string;
    const BOOTSTRAP = 'bootstrap-sdk-leases';

    before(async () => {
      await db.sdkLease.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll',
        apiKey: BOOTSTRAP,
        allowedOrigins: [],
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await node.connect({ name: 'linux-1', enrollmentToken: 'enroll' });
      node.inventory([{ udid: 'pixel', platform: 'android' }]);
      for (let i = 0; i < 100 && (await db.device.count()) === 0; i++) await sleep(25);
      const sa = await db.serviceAccount.create({
        data: { organizationId: ORG, name: 'agent', role: 'engineer', createdBy: 'test' },
      });
      const created = await new ApiKeyService(db).create({
        orgId: ORG,
        owner: { type: 'service_account', id: sa.id },
        name: 'agent-key',
        scopes: 'all',
      });
      key = created.key;
      keyId = created.record.id;
    });

    after(async () => {
      await node?.crash();
      if (server) await new Promise((resolve) => server.close(resolve));
    });

    const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    it("serves the plugin's own path beside /v1/sdk", async () => {
      const version = await request(server)
        .get('/xenon/api/sdk/version')
        .set('Authorization', `Bearer ${key}`)
        .expect(200);
      expect(version.body.supports).to.include.members(['leases', 'lease-queue']);
      const created = await request(server)
        .post('/xenon/api/sdk/leases')
        .set('Authorization', `Bearer ${key}`)
        .send({ filters: { platform: 'android' } })
        .expect(201);
      // A plain REST lease is never heartbeat-free, whatever the body says.
      const row = await db.sdkLease.findUnique({ where: { id: created.body.leaseId } });
      expect(row.heartbeatFree).to.equal(false);
      await request(server)
        .delete(`/xenon/api/v1/sdk/leases/${created.body.leaseId}`)
        .set('Authorization', `Bearer ${key}`)
        .set('x-xenon-lease-token', created.body.leaseToken)
        .expect(204);
      await request(server)
        .delete(`/xenon/api/sdk/leases/${created.body.leaseId}`)
        .set('Authorization', `Bearer ${key}`)
        .set('x-xenon-lease-token', created.body.leaseToken)
        .expect(404);
    });

    async function mcp(headers: Record<string, string>) {
      const client = new Client({ name: 'sdk-leases-test', version: '0.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(`${base()}/xenon/mcp`), {
        requestInit: { headers },
      });
      await client.connect(transport);
      return client;
    }
    const json = (result: any) => JSON.parse(result.content[0].text);

    it('refuses /xenon/mcp without a key, with a cookie alone, and from another page', async () => {
      await request(server).post('/xenon/mcp').send({}).expect(401);
      await request(server)
        .post('/xenon/mcp')
        .set('Cookie', 'xenon_session=anything')
        .send({})
        .expect(401);
      await request(server)
        .post('/xenon/mcp')
        .set('Origin', 'https://evil.example')
        .set('Authorization', `Bearer ${key}`)
        .send({})
        .expect(403);
      await request(server).get('/xenon/mcp').set('Authorization', `Bearer ${key}`).expect(405);
    });

    it('leases a device for an agent and hands out a WebDriver-only credential', async () => {
      const client = await mcp({ Authorization: `Bearer ${key}` });
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).to.include.members([
          'xenon_lab_info',
          'xenon_list_devices',
          'xenon_acquire_device',
          'xenon_release_device',
          'xenon_extend_device',
          'xenon_session_capabilities',
        ]);
        const info = json(await client.callTool({ name: 'xenon_lab_info', arguments: {} }));
        expect(info).to.include({ organizationId: ORG, actorType: 'service_account' });

        const acquired = json(
          await client.callTool({ name: 'xenon_acquire_device', arguments: { udid: 'pixel' } }),
        );
        expect(acquired).to.include({ udid: 'pixel', host: 'linux-1' });
        const row = await db.sdkLease.findUnique({ where: { id: acquired.lockId } });
        expect(row.heartbeatFree).to.equal(true);
        const listed = json(
          await client.callTool({ name: 'xenon_list_devices', arguments: { platform: 'android' } }),
        );
        expect(listed[0]).to.include({ udid: 'pixel', busy: true });
        expect(listed[0].myLease.lockId).to.equal(acquired.lockId);
        const again = await client.callTool({
          name: 'xenon_acquire_device',
          arguments: { udid: 'pixel' },
        });
        expect(again.isError).to.equal(true);
        expect(json(again).error).to.equal('all_matching_busy');

        const caps = json(
          await client.callTool({
            name: 'xenon_session_capabilities',
            arguments: {
              lockId: acquired.lockId,
              leaseToken: acquired.leaseToken,
              capabilities: { 'appium:appPackage': 'com.android.settings', 'xenon:lease': 'x' },
            },
          }),
        );
        expect(caps.capabilities.alwaysMatch).to.include({
          'xenon:lease': acquired.lockId,
          'appium:udid': 'pixel',
          'appium:appPackage': 'com.android.settings',
        });
        expect(caps.ignored).to.deep.equal(['xenon:lease']);
        // The lease token is not in the session's capabilities, nor the caller's key anywhere.
        expect(JSON.stringify(caps.capabilities)).to.not.contain(acquired.leaseToken);
        expect(JSON.stringify(caps)).to.not.contain(key);
        const url = new URL(caps.remoteServerUrl);
        expect(url.pathname).to.equal('/wd/hub');
        expect(url.password.startsWith('xwd1.')).to.equal(true);
        const basic = `Basic ${Buffer.from(`xenon-session:${decodeURIComponent(url.password)}`).toString('base64')}`;
        // It signs in to /wd/hub (an unknown session, not an unknown caller) and nowhere else.
        const wd = await request(server)
          .get('/wd/hub/session/nope/url')
          .set('Authorization', basic);
        expect(wd.status).to.not.equal(401);
        await request(server).get('/xenon/api/v1/devices').set('Authorization', basic).expect(401);
        await request(server).post('/xenon/mcp').set('Authorization', basic).send({}).expect(401);

        const extended = json(
          await client.callTool({
            name: 'xenon_extend_device',
            arguments: { lockId: acquired.lockId, leaseToken: acquired.leaseToken },
          }),
        );
        expect(extended.lockId).to.equal(acquired.lockId);
        const released = json(
          await client.callTool({
            name: 'xenon_release_device',
            arguments: { udid: 'pixel', lockId: acquired.lockId, leaseToken: acquired.leaseToken },
          }),
        );
        expect(released).to.deep.equal({ released: true });

        // Revoking the key that minted the WebDriver token refuses the token at once.
        await new ApiKeyService(db).revoke(ORG, keyId);
        const after = await request(server)
          .get('/wd/hub/session/nope/url')
          .set('Authorization', basic);
        expect(after.status).to.equal(401);
      } finally {
        await client.close();
      }
    });

    it('serves a viewer only the tools a viewer may call', async () => {
      const sa = await db.serviceAccount.create({
        data: { organizationId: ORG, name: 'watcher', role: 'viewer', createdBy: 'test' },
      });
      const viewer = await new ApiKeyService(db).create({
        orgId: ORG,
        owner: { type: 'service_account', id: sa.id },
        name: 'viewer-key',
        scopes: 'all',
      });
      const client = await mcp({ 'X-Xenon-API-Key': viewer.key });
      try {
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).to.deep.equal([
          'xenon_build_report',
          'xenon_healing_events',
          'xenon_lab_info',
          'xenon_list_apps',
          'xenon_list_devices',
          'xenon_selector_health',
          'xenon_session_report',
        ]);
      } finally {
        await client.close();
      }
    });
  });
});
