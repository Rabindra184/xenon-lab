/**
 * Node gateway, device registry and lease-backed sessions against a real Postgres, driven by
 * the fake Node. Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { targetOf } from '../support/deviceTarget';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { ConnectionState, DeviceState } from '@xenon-device-management/core';
import express from 'express';
import request from 'supertest';
import { listenLocal } from '../support/listenLocal';
import type { Principal } from '../../src/auth/principal';
import { DeviceAdminService, DeviceNotFoundError } from '../../src/device/DeviceAdminService';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { makeV1DeviceRouter } from '../../src/routers/v1-device.router';
import { makeV1NodeRouter } from '../../src/routers/v1-node.router';
import { LeaseService } from '../../src/lease/LeaseService';
import { CommandError, NodeGateway } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import type { AllocatedSession } from '../../src/session/LeasedSessionService';
import { FakeNode, HubRefused } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
/** Who creates the sessions in this suite. */
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };

const ENROLLMENT_TOKEN = 'test-enrollment-token';

(TEST_DATABASE_URL ? describe : describe.skip)('Node gateway v1 (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let cleanup: DeviceCleanupService;
  /** Finish the cleanup rounds ended ownership leases opened (ADR-0013). */
  async function settle(): Promise<void> {
    await cleanup.sweep();
    await cleanup.idle();
  }
  let leases: LeaseService;
  let sessions: LeasedSessionService;
  let url: string;
  const nodes: FakeNode[] = [];

  const newNode = (): FakeNode => {
    const node = new FakeNode(url);
    nodes.push(node);
    return node;
  };

  /** Enroll a node and report devices; resolves once the Hub has stored the inventory. */
  async function enrolled(name: string, udids: string[]): Promise<FakeNode> {
    const node = newNode();
    await node.connect({ name, enrollmentToken: ENROLLMENT_TOKEN });
    await report(node, udids);
    return node;
  }

  async function report(node: FakeNode, udids: string[]): Promise<void> {
    const stored = once(gateway, 'inventory');
    node.inventory(udids.map((udid) => ({ udid })));
    await stored;
  }

  const stateOf = async (udid: string): Promise<string | undefined> =>
    (await db.device.findFirst({ where: { udid } }))?.lifecycleState;
  const connectionOf = async (udid: string): Promise<string | undefined> =>
    (await db.device.findFirst({ where: { udid } }))?.connectionState;

  async function error<T>(promise: Promise<T>): Promise<any> {
    return promise.then(
      () => undefined,
      (e) => e,
    );
  }

  before(() => {
    testDb = createTestDb('gateway_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    await db.node.deleteMany();
    server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws/nodes`;
    gateway = new NodeGateway({
      db,
      enrollmentToken: ENROLLMENT_TOKEN,
      deadAfterMs: 600,
      ackTimeoutMs: 300,
      helloTimeoutMs: 400,
    });
    gateway.attach(server);
    cleanup = new DeviceCleanupService({ db, gateway });
    leases = new LeaseService(db);
    sessions = new LeasedSessionService({
      leases,
      queue: new SessionQueue(db),
      gateway,
      commandTimeoutMs: 1_000,
      maxGrantAttempts: 1,
    });
  });

  afterEach(async () => {
    for (const node of nodes.splice(0)) await node.crash();
    await gateway.close();
    await new Promise((resolve) => server.close(resolve));
  });

  describe('enrollment and identity', () => {
    it('issues a credential on enrollment and stores only its hash', async () => {
      const node = newNode();
      const welcome = await node.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      expect(welcome.credential).to.be.a('string').with.length.greaterThan(30);
      const row = await db.node.findUnique({ where: { id: welcome.node_id } });
      expect(row.status).to.equal('ONLINE');
      expect(row.credentialHash).to.not.equal(welcome.credential);
      expect(JSON.stringify(row)).to.not.include(welcome.credential!);
    });

    it('reconnects with the credential and keeps the same node id', async () => {
      const node = newNode();
      const first = await node.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      await node.disconnect();
      const second = await node.reconnect('mac-1');
      expect(second.node_id).to.equal(first.node_id);
      expect(second.credential).to.equal(undefined);
    });

    it('refuses a wrong enrollment token, a wrong credential and an unknown node', async () => {
      const bad = await error(newNode().connect({ name: 'x', enrollmentToken: 'nope' }));
      expect(bad).to.be.instanceOf(HubRefused);
      expect(bad.payload.code).to.equal('unauthorized');

      const node = newNode();
      await node.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      const wrong = await error(
        newNode().connect({ name: 'mac-1', nodeId: node.nodeId!, credential: 'guess' }),
      );
      expect(wrong.payload.code).to.equal('unauthorized');
      const unknown = await error(
        newNode().connect({ name: 'ghost', nodeId: 'no-such-node', credential: 'x' }),
      );
      expect(unknown.payload.code).to.equal('unauthorized');
      expect(await db.node.count()).to.equal(1);
    });

    it('re-enrolling a name locks out the previous credential', async () => {
      const original = newNode();
      await original.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      const oldCredential = original.credential!;
      const replacement = newNode();
      await replacement.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      expect(replacement.nodeId).to.equal(original.nodeId);
      const stale = await error(
        newNode().connect({ name: 'mac-1', nodeId: original.nodeId!, credential: oldCredential }),
      );
      expect(stale.payload.code).to.equal('unauthorized');
    });

    it('closes a connection that sends a malformed or out-of-order message', async () => {
      const early = newNode();
      const refused = error(early.connect({ name: 'never-says-hello' }));
      expect((await refused).payload.code).to.equal('unauthorized');

      const node = newNode();
      await node.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      // Wait for the Hub's own record of the disconnect, not just the client socket closing.
      const down = once(gateway, 'node:down');
      node.sendRaw('{"protocol_version":1,"seq":5,"type":"node.shell","payload":{}}');
      await node.whenClosed();
      await down;
      expect(gateway.isConnected(node.nodeId!)).to.equal(false);
    });
  });

  describe('organisation', () => {
    const ORG_B = 'org_b';
    const orgOf = async (udid: string) =>
      (await db.device.findFirst({ where: { udid } }))?.organizationId;

    beforeEach(async () => {
      await db.organization.upsert({
        where: { id: ORG_B },
        create: { id: ORG_B, name: 'Org B', slug: 'org-b' },
        update: {},
      });
    });

    it('puts an enrolled Node and its devices in the default organisation', async () => {
      const node = await enrolled('mac-1', ['pixel-1']);
      expect((await db.node.findUnique({ where: { id: node.nodeId } })).organizationId).to.equal(
        ORG,
      );
      expect(await orgOf('pixel-1')).to.equal(ORG);
    });

    it("moves a Node's devices with it on the next inventory, new ones included", async () => {
      const node = await enrolled('mac-1', ['pixel-1']);
      await db.node.update({ where: { id: node.nodeId }, data: { organizationId: ORG_B } });
      await report(node, ['pixel-1', 'pixel-2']);
      expect(await orgOf('pixel-1')).to.equal(ORG_B);
      expect(await orgOf('pixel-2')).to.equal(ORG_B);

      // The shared token cannot re-enroll the name now that it belongs to another organisation
      // (ADR-0016): it would take over that organisation's Node.
      await node.disconnect();
      const again = newNode();
      const refused = await error(
        again.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN }),
      );
      expect(refused).to.be.instanceOf(HubRefused);
      expect(refused.payload.message).to.include('another organisation');
      expect((await db.node.findUnique({ where: { id: node.nodeId } })).organizationId).to.equal(
        ORG_B,
      );
      // Its own credential still works, and it stays where it was moved.
      await again.connect({ name: 'mac-1', nodeId: node.nodeId!, credential: node.credential! });
      await report(again, ['pixel-1']);
      expect(await orgOf('pixel-1')).to.equal(ORG_B);
    });

    /** GET /xenon/api/v1/devices as a caller in `orgId`. */
    async function listedFor(orgId: string): Promise<string[]> {
      return (await listBodyFor(orgId)).map((d: any) => d.udid).sort();
    }

    async function listBodyFor(orgId: string): Promise<any[]> {
      const app = express();
      app.use((req, _res, next) => {
        req.principal = {
          orgId,
          actor: { type: 'user', id: 'tester' },
          role: 'org_admin',
          platformAdmin: false,
          scopes: 'all',
          via: 'key',
        } as Principal;
        next();
      });
      app.use('/devices', makeV1DeviceRouter(db, gateway));
      const res = await request(await listenLocal(app))
        .get('/devices')
        .expect(200);
      return res.body;
    }

    it('lists why a device is not ready, only while it is not ready', async () => {
      const node = await enrolled('mac-1', ['a']);
      const reportOnly = async (devices: object[]) => {
        const stored = once(gateway, 'inventory');
        node.inventory(devices);
        await stored;
        const [row] = await listBodyFor(ORG);
        return { connectionState: row.connectionState, notReadyReason: row.notReadyReason };
      };
      const unready = { udid: 'a', ready: false, not_ready_reason: 'unauthorized' };

      expect(await reportOnly([unready])).to.deep.equal({
        connectionState: 'NOT_READY',
        notReadyReason: 'unauthorized',
      });
      expect(await reportOnly([{ udid: 'a' }])).to.deep.equal({
        connectionState: 'CONNECTED',
        notReadyReason: null,
      });
      // An older Node says only that it is not ready.
      expect(await reportOnly([{ udid: 'a', ready: false }])).to.deep.equal({
        connectionState: 'NOT_READY',
        notReadyReason: null,
      });
      await reportOnly([unready]);
      expect(await reportOnly([])).to.deep.equal({
        connectionState: 'DISCONNECTED',
        notReadyReason: null,
      });
    });

    it('lists Nodes with live connection, version and device counts', async () => {
      const node = await enrolled('mac-1', ['pixel-1', 'pixel-2']);
      await leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's-1' },
        ttlMs: 60_000,
        udid: 'pixel-2',
      });
      const app = express();
      app.use((req, _res, next) => {
        req.principal = {
          orgId: ORG,
          actor: { type: 'user', id: 'tester' },
          role: 'viewer',
          platformAdmin: false,
          scopes: 'all',
          via: 'key',
        } as Principal;
        next();
      });
      app.use('/nodes', makeV1NodeRouter(db, gateway));
      const list = async () =>
        (
          await request(await listenLocal(app))
            .get('/nodes')
            .expect(200)
        ).body as any[];

      const [row] = await list();
      expect(row).to.include({
        id: node.nodeId,
        name: 'mac-1',
        online: true,
        deviceCount: 2,
        devicesBusy: 1,
      });
      expect(row.enrolledAt).to.be.a('string');

      const down = once(gateway, 'node:down');
      await node.crash();
      await down;
      const [after] = await list();
      expect(after.online).to.equal(false);
    });

    it('lists tags, battery, the session holding a device and its reservation', async () => {
      await enrolled('mac-1', ['pixel-1', 'pixel-2', 'pixel-3']);
      await db.device.updateMany({
        where: { udid: 'pixel-1' },
        data: {
          tags: JSON.stringify(['smoke', 'payments']),
          batteryLevel: 81,
          thermalStatus: 'fair',
        },
      });
      // Older writers stored tags comma-separated.
      await db.device.updateMany({ where: { udid: 'pixel-3' }, data: { tags: 'nightly, beta' } });
      const reservation = await leases.reserve({
        organizationId: ORG,
        udid: 'pixel-1',
        reservedBy: 'alice',
        ttlMs: 60_000,
      });
      await leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's-1' },
        ttlMs: 60_000,
        udid: 'pixel-2',
      });

      const byUdid = new Map((await listBodyFor(ORG)).map((d: any) => [d.udid, d]));
      expect(byUdid.get('pixel-1')).to.include({
        batteryLevel: 81,
        thermalStatus: 'fair',
        reservedBy: 'alice',
        sessionId: null,
      });
      expect(byUdid.get('pixel-1').tags).to.deep.equal(['smoke', 'payments']);
      expect(byUdid.get('pixel-1').reservedUntil).to.equal(
        new Date((reservation as any).lease.expiresAt).toISOString(),
      );
      expect(byUdid.get('pixel-2')).to.include({ sessionId: 's-1', reservedBy: null });
      expect(byUdid.get('pixel-3').tags).to.deep.equal(['nightly', 'beta']);
      expect(byUdid.get('pixel-3')).to.include({ batteryLevel: null, sessionId: null });
    });

    it("lists each device's capabilities, unknown for an older Node, and never keeps a stale list", async () => {
      const node = await enrolled('mac-1', []);
      const send = async (devices: any[]) => {
        const stored = once(gateway, 'inventory');
        node.inventory(devices);
        await stored;
      };
      await send([
        { udid: 'pixel-1', capabilities: ['device.screenshot', 'app.launch'] },
        { udid: 'iphone-1', platform: 'ios', capabilities: ['app.install'] },
        // An older Node says nothing: unknown, not "none".
        { udid: 'pixel-old' },
      ]);
      let byUdid = new Map((await listBodyFor(ORG)).map((d: any) => [d.udid, d]));
      expect(byUdid.get('pixel-1').capabilities).to.deep.equal(['device.screenshot', 'app.launch']);
      expect(byUdid.get('iphone-1').capabilities).to.deep.equal(['app.install']);
      expect(byUdid.get('pixel-old').capabilities).to.equal(null);

      // The Node is downgraded: the next report carries no list, and none is kept.
      await send([{ udid: 'pixel-1' }, { udid: 'iphone-1', platform: 'ios', capabilities: [] }]);
      byUdid = new Map((await listBodyFor(ORG)).map((d: any) => [d.udid, d]));
      expect(byUdid.get('pixel-1').capabilities).to.equal(null);
      expect(byUdid.get('iphone-1').capabilities).to.deep.equal([]);
    });

    it('moves an unplugged device with its Node too', async () => {
      const node = await enrolled('mac-1', ['pixel-1', 'pixel-2']);
      await report(node, ['pixel-1']);
      expect(await stateOf('pixel-2')).to.equal(DeviceState.AVAILABLE);
      expect(await connectionOf('pixel-2')).to.equal(ConnectionState.DISCONNECTED);

      await db.node.update({ where: { id: node.nodeId }, data: { organizationId: ORG_B } });
      await report(node, ['pixel-1']);
      expect(await orgOf('pixel-2')).to.equal(ORG_B);
      expect(await listedFor(ORG)).to.deep.equal([]);
      expect(await listedFor(ORG_B)).to.deep.equal(['pixel-1', 'pixel-2']);
      const admin = new DeviceAdminService(db);
      expect(
        await error(admin.enterMaintenance(ORG, await targetOf(db, ORG, 'pixel-2'))),
      ).to.be.instanceOf(DeviceNotFoundError);
      expect(await stateOf('pixel-2')).to.equal(DeviceState.AVAILABLE);
      expect(await connectionOf('pixel-2')).to.equal(ConnectionState.DISCONNECTED);
    });

    it("ends the old organisation's leases and reservations when the Node moves", async () => {
      const node = await enrolled('mac-1', ['pixel-1', 'pixel-2', 'pixel-3']);
      const reservation = await leases.reserve({
        organizationId: ORG,
        udid: 'pixel-1',
        reservedBy: 'alice',
        ttlMs: 60_000,
      });
      const session = await leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's-1' },
        ttlMs: 60_000,
        udid: 'pixel-2',
      });
      // Reserved while unplugged: the reservation must end too.
      const unplugged = await leases.reserve({
        organizationId: ORG,
        udid: 'pixel-3',
        reservedBy: 'alice',
        ttlMs: 60_000,
      });
      await report(node, ['pixel-1', 'pixel-2']);
      expect(await stateOf('pixel-1')).to.equal(DeviceState.RESERVED);
      expect(await stateOf('pixel-2')).to.equal(DeviceState.LEASED);
      // Unplugged, still reserved: the connection changed, not what the device is for.
      expect(await stateOf('pixel-3')).to.equal(DeviceState.RESERVED);
      expect(await connectionOf('pixel-3')).to.equal(ConnectionState.DISCONNECTED);

      await db.node.update({ where: { id: node.nodeId }, data: { organizationId: ORG_B } });
      await report(node, ['pixel-1', 'pixel-2']);

      for (const held of [reservation, session, unplugged]) {
        const row = await db.deviceLease.findUnique({ where: { id: held!.lease.id } });
        expect(row).to.include({ state: 'RELEASED', releaseReason: 'organization_changed' });
      }
      expect(await leases.listActive(ORG, 'RESERVATION')).to.deep.equal([]);
      expect(await stateOf('pixel-1')).to.equal(DeviceState.AVAILABLE);
      // The session's device is wiped before it is anyone's (ADR-0013).
      expect(await stateOf('pixel-2')).to.equal(DeviceState.CLEANUP);
      await settle();
      expect(await stateOf('pixel-2')).to.equal(DeviceState.AVAILABLE);
      expect(await stateOf('pixel-3')).to.equal(DeviceState.AVAILABLE);
      // No active lease is left whose organisation differs from its device's.
      const mismatched = await db.$queryRawUnsafe(
        `SELECT l.id FROM device_leases l JOIN "Device" d ON d.id = l.device_id
          WHERE l.state = 'ACTIVE' AND l.organization_id <> d.organization_id`,
      );
      expect(mismatched).to.deep.equal([]);

      // The device is org B's to reserve now; and the unplugged one returns free, not RESERVED.
      const ofB = await leases.reserve({
        organizationId: ORG_B,
        udid: 'pixel-1',
        reservedBy: 'bob',
        ttlMs: 60_000,
      });
      expect(ofB).to.not.equal(null);
      await report(node, ['pixel-1', 'pixel-2', 'pixel-3']);
      expect(await stateOf('pixel-3')).to.equal(DeviceState.AVAILABLE);
    });
  });

  describe('inventory and liveness', () => {
    it('registers reported devices as AVAILABLE, and not-ready ones as REGISTERED', async () => {
      const node = newNode();
      await node.connect({ name: 'mac-1', enrollmentToken: ENROLLMENT_TOKEN });
      const stored = once(gateway, 'inventory');
      node.inventory([
        { udid: 'pixel', os_version: '17' },
        { udid: 'locked', ready: false },
      ]);
      await stored;
      const pixel = await db.device.findFirst({ where: { udid: 'pixel' } });
      expect(pixel).to.include({ lifecycleState: 'AVAILABLE', host: 'mac-1', sdk: '17' });
      expect(pixel.nodeId).to.equal(node.nodeId);
      expect(await stateOf('locked')).to.equal(DeviceState.REGISTERED);
      expect(pixel.connectionState).to.equal(ConnectionState.CONNECTED);
      expect(await connectionOf('locked')).to.equal(ConnectionState.NOT_READY);
    });

    it('marks a device missing from the next snapshot DISCONNECTED, then recovers it', async () => {
      const node = await enrolled('mac-1', ['a', 'b']);
      await report(node, ['a']);
      expect(await connectionOf('b')).to.equal(ConnectionState.DISCONNECTED);
      expect(await stateOf('b')).to.equal(DeviceState.AVAILABLE);
      expect(await connectionOf('a')).to.equal(ConnectionState.CONNECTED);
      const unplugged = await leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's' },
        ttlMs: 60_000,
        udid: 'b',
      });
      expect(unplugged).to.equal(null);
      await report(node, ['a', 'b']);
      expect(await connectionOf('b')).to.equal(ConnectionState.CONNECTED);
      expect(await stateOf('b')).to.equal(DeviceState.AVAILABLE);
    });

    it('a device reported but not ready is kept out of allocation until it is ready', async () => {
      const node = await enrolled('mac-1', ['a']);
      const stored = once(gateway, 'inventory');
      node.inventory([{ udid: 'a', ready: false }]);
      await stored;
      expect(await connectionOf('a')).to.equal(ConnectionState.NOT_READY);
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
      const take = () =>
        leases.acquire({
          organizationId: ORG,
          owner: { type: 'session', id: 's' },
          ttlMs: 60_000,
          udid: 'a',
        });
      expect(await take()).to.equal(null);
      await report(node, ['a']);
      expect(await take()).to.not.equal(null);
    });

    it('a Node crash makes its devices unreachable and the Node OFFLINE', async () => {
      const node = await enrolled('mac-1', ['a']);
      const other = await enrolled('linux-1', ['z']);
      const down = once(gateway, 'node:down');
      await node.crash();
      await down;
      expect(await connectionOf('a')).to.equal(ConnectionState.DISCONNECTED);
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
      expect(await connectionOf('z')).to.equal(ConnectionState.CONNECTED);
      expect(await stateOf('z')).to.equal(DeviceState.AVAILABLE);
      expect((await db.node.findUnique({ where: { id: node.nodeId } })).status).to.equal('OFFLINE');
      expect(gateway.isConnected(other.nodeId!)).to.equal(true);
      expect(
        await leases.acquire({
          organizationId: ORG,
          owner: { type: 'session', id: 's' },
          ttlMs: 60_000,
          udid: 'a',
        }),
      ).to.equal(null);
    });

    it('still marks a Node OFFLINE when it drops after heartbeating', async () => {
      const node = await enrolled('mac-1', ['a']);
      const before = (await db.node.findUnique({ where: { id: node.nodeId } })).lastHeartbeatAt;
      await new Promise((resolve) => setTimeout(resolve, 20));
      node.heartbeat();
      for (let i = 0; i < 50; i++) {
        const now = (await db.node.findUnique({ where: { id: node.nodeId } })).lastHeartbeatAt;
        if (now.getTime() !== before.getTime()) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const down = once(gateway, 'node:down');
      await node.crash();
      await down;
      expect((await db.node.findUnique({ where: { id: node.nodeId } })).status).to.equal('OFFLINE');
      expect(await connectionOf('a')).to.equal(ConnectionState.DISCONNECTED);
    });

    it('ignores a late close from a Hub the Node has already left for another', async () => {
      const node = await enrolled('mac-1', ['a']);
      // Hub B, sharing the database: the Node reconnects there before Hub A sees its old socket go.
      const serverB = http.createServer();
      await new Promise<void>((resolve) => serverB.listen(0, '127.0.0.1', resolve));
      const gatewayB = new NodeGateway({ db, enrollmentToken: ENROLLMENT_TOKEN });
      gatewayB.attach(serverB);
      const moved = new FakeNode(
        `ws://127.0.0.1:${(serverB.address() as AddressInfo).port}/ws/nodes`,
      );
      try {
        await moved.connect({ name: 'mac-1', nodeId: node.nodeId!, credential: node.credential! });
        const stored = once(gatewayB, 'inventory');
        moved.inventory([{ udid: 'a' }]);
        await stored;

        const down = once(gateway, 'node:down');
        await node.crash();
        const [event] = await down;

        expect(event.devices).to.equal(0);
        expect((await db.node.findUnique({ where: { id: node.nodeId } })).status).to.equal(
          'ONLINE',
        );
        expect(await connectionOf('a')).to.equal(ConnectionState.CONNECTED);
        expect(gatewayB.isConnected(node.nodeId!)).to.equal(true);
      } finally {
        await moved.crash();
        await gatewayB.close();
        await new Promise((resolve) => serverB.close(resolve));
      }
    });

    it('drops a Node that stops sending heartbeats', async () => {
      const node = await enrolled('mac-1', ['a']);
      const [event] = await once(gateway, 'node:down');
      expect(event.nodeId).to.equal(node.nodeId);
      expect(await connectionOf('a')).to.equal(ConnectionState.DISCONNECTED);
    });

    it('keeps a Node that heartbeats alive past the dead-after window', async () => {
      const node = await enrolled('mac-1', ['a']);
      for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 200));
        node.heartbeat();
      }
      expect(gateway.isConnected(node.nodeId!)).to.equal(true);
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
    });

    it('a leased device stays owned across a Node reconnect', async () => {
      const node = await enrolled('mac-1', ['a']);
      const session = (await sessions.create(ME, { platformName: 'Android' })) as AllocatedSession;
      expect(session.status).to.equal('ALLOCATED');

      const down = once(gateway, 'node:down');
      await node.crash();
      await down;
      // Still leased while unreachable: a missing heartbeat never frees a device.
      expect(await stateOf('a')).to.equal(DeviceState.LEASED);
      expect(await connectionOf('a')).to.equal(ConnectionState.DISCONNECTED);

      await node.reconnect('mac-1');
      await report(node, ['a']);
      expect(await stateOf('a')).to.equal(DeviceState.LEASED);
      expect(await connectionOf('a')).to.equal(ConnectionState.CONNECTED);
      expect(await leases.isCurrent(session.device.id, BigInt(session.fencingToken))).to.equal(
        true,
      );
      expect((await sessions.create(ME, { platformName: 'Android' })).status).to.equal('QUEUED');
    });
  });

  describe('health monitoring (docs/adr/0023)', () => {
    const GiB = 1024 ** 3;
    const host = {
      cpu_count: 8,
      load_1m: 1.5,
      memory_total_bytes: 16 * GiB,
      memory_available_bytes: 6 * GiB,
      disk_total_bytes: 500 * GiB,
      disk_free_bytes: 100 * GiB,
    };

    async function sample(node: FakeNode, health: any): Promise<void> {
      const stored = once(gateway, 'health');
      node.heartbeat(health);
      await stored;
    }

    function as(path: string, router: express.Router): Promise<any[]> {
      const app = express();
      app.use((req, _res, next) => {
        req.principal = {
          orgId: ORG,
          actor: { type: 'user', id: 'tester' },
          role: 'viewer',
          platformAdmin: false,
          scopes: 'all',
          via: 'key',
        } as Principal;
        next();
      });
      app.use(path, router);
      return listenLocal(app).then(
        async (server) => (await request(server).get(path).expect(200)).body,
      );
    }

    it("stores each device sample on that Node's device only, and serves it with warnings", async () => {
      const node = await enrolled('mac-1', ['pixel', 'iphone']);
      // The same udid on another Node is another device: its row must not take this sample.
      await enrolled('mac-2', ['pixel']);
      const before = await db.device.findFirst({ where: { udid: 'pixel', host: 'mac-1' } });
      const eventsBefore = await db.deviceStateEvent.count();
      await sample(node, {
        sampled_at: '2026-11-25T12:00:00.000Z',
        host,
        devices: [
          {
            udid: 'pixel',
            battery: { level_percent: 12, charging: false, temperature_c: 31.5 },
            storage: { total_bytes: 64 * GiB, free_bytes: 30 * GiB },
            memory: { total_bytes: 8 * GiB, available_bytes: 3 * GiB },
            thermal: 'none',
          },
          {
            udid: 'iphone',
            battery: { level_percent: 65, charging: true },
            unsupported: ['memory', 'temperature', 'thermal'],
          },
          { udid: 'not-attached-here', battery: { level_percent: 1 } },
        ],
      });

      const pixel = await db.device.findFirst({ where: { udid: 'pixel', host: 'mac-1' } });
      expect(pixel.health).to.deep.include({
        sampledAt: '2026-11-25T12:00:00.000Z',
        thermal: 'none',
      });
      expect(pixel.healthReportedAt).to.be.instanceOf(Date);
      // A sample is not a change of the device: cleanup ordering and history stay as they were.
      expect(pixel.updatedAt.getTime()).to.equal(before.updatedAt.getTime());
      expect(await db.deviceStateEvent.count()).to.equal(eventsBefore);
      const other = await db.device.findFirst({ where: { udid: 'pixel', host: 'mac-2' } });
      expect(other.health).to.equal(null);
      expect(await db.device.count({ where: { udid: 'not-attached-here' } })).to.equal(0);

      const listed = await as('/devices', makeV1DeviceRouter(db, gateway));
      const row = listed.find((d: any) => d.udid === 'pixel' && d.nodeName === 'mac-1');
      expect(row.health.battery).to.deep.equal({
        level_percent: 12,
        charging: false,
        temperature_c: 31.5,
      });
      expect(row.batteryLevel).to.equal(12);
      expect(row.healthWarnings).to.deep.equal(['battery_low']);
      const iphone = listed.find((d: any) => d.udid === 'iphone');
      expect(iphone.health.unsupported).to.deep.equal(['memory', 'temperature', 'thermal']);
      expect(iphone.healthWarnings).to.deep.equal([]);
    });

    it('serves a Node as online, degraded with reasons, then offline', async () => {
      const node = await enrolled('mac-1', ['pixel']);
      const list = () => as('/nodes', makeV1NodeRouter(db, gateway));

      // An older Node never sends a sample: online.
      expect((await list())[0]).to.include({ status: 'online', hostHealth: null });

      await sample(node, { sampled_at: '2026-11-25T12:00:00Z', host });
      let [row] = await list();
      expect(row).to.include({ status: 'online' });
      expect(row.degradedReasons).to.deep.equal([]);
      expect(row.hostHealth).to.deep.equal(host);

      await sample(node, {
        sampled_at: '2026-11-25T12:01:00Z',
        host: { ...host, disk_free_bytes: 1 * GiB, memory_available_bytes: 200 * 1024 ** 2 },
      });
      [row] = await list();
      expect(row.status).to.equal('degraded');
      expect(row.degradedReasons).to.deep.equal(['host_disk_low', 'host_memory_low']);

      // Degraded is information only: the Node's device is still granted.
      const lease = await leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's-1' },
        ttlMs: 60_000,
        udid: 'pixel',
      });
      expect(lease).to.not.equal(null);

      const down = once(gateway, 'node:down');
      await node.crash();
      await down;
      [row] = await list();
      expect(row.status).to.equal('offline');
    });

    it('judges a reconnected Node only on what it reports on the new connection', async () => {
      const node = await enrolled('mac-1', ['pixel']);
      await sample(node, { sampled_at: '2026-11-25T12:00:00Z', host });
      // The sample is long past, as after an outage or a restart with sampling turned off.
      await db.$executeRawUnsafe(
        `UPDATE nodes SET health_reported_at = health_reported_at - interval '1 hour' WHERE id = $1`,
        node.nodeId,
      );
      expect((await as('/nodes', makeV1NodeRouter(db, gateway)))[0].status).to.equal('degraded');
      await node.disconnect();
      await node.reconnect('mac-1');
      const [row] = await as('/nodes', makeV1NodeRouter(db, gateway));
      expect(row).to.include({ status: 'online', hostHealth: null, healthReportedAt: null });
    });

    it('drops the connection of a Node that sends a malformed sample', async () => {
      const node = await enrolled('mac-1', ['pixel']);
      const down = once(gateway, 'node:down');
      node.heartbeat({
        sampled_at: 'x',
        devices: [{ udid: 'pixel', battery: { level_percent: 300 } }],
      } as any);
      await down;
      const pixel = await db.device.findFirst({ where: { udid: 'pixel' } });
      expect(pixel.health).to.equal(null);
    });
  });

  describe('commands', () => {
    const command = (node: FakeNode, extra: object = {}) =>
      gateway.sendCommand(node.nodeId!, {
        commandType: 'lease.grant',
        deviceUdid: 'a',
        fencingToken: 10n,
        timeoutMs: 800,
        ...extra,
      });

    it('returns the result of an acknowledged command', async () => {
      const node = await enrolled('mac-1', ['a']);
      expect(await command(node)).to.deep.equal({ echoed: 'lease.grant' });
      expect(node.commands[0]).to.include({ device_udid: 'a', fencing_token: '10' });
    });

    it('reports rejection, failure, silence and a missing result as distinct errors', async () => {
      const node = await enrolled('mac-1', ['a']);
      const outcome = async (behaviour: FakeNode['behaviour'], token: bigint) => {
        node.behaviour = behaviour;
        // Shorter than the gateway's dead-after window, so the Node is not dropped first.
        const e = await error(command(node, { fencingToken: token, timeoutMs: 350 }));
        expect(e).to.be.instanceOf(CommandError);
        return [e.code, e.outcomeUnknown];
      };
      expect(await outcome('reject', 11n)).to.deep.equal(['rejected', false]);
      expect(await outcome('error', 12n)).to.deep.equal(['failed', false]);
      expect(await outcome('silent', 13n)).to.deep.equal(['not_acknowledged', true]);
      expect(await outcome('ack-only', 14n)).to.deep.equal(['timeout', true]);
    });

    it('fails fast for an offline Node and when the Node drops mid-command', async () => {
      const offline = await error(command({ nodeId: 'not-connected' } as FakeNode));
      expect([offline.code, offline.outcomeUnknown]).to.deep.equal(['node_offline', false]);

      const node = await enrolled('mac-1', ['a']);
      node.behaviour = 'ack-only';
      const inFlight = error(command(node, { timeoutMs: 5_000 }));
      await new Promise((resolve) => setTimeout(resolve, 100));
      await node.crash();
      const dropped = await inFlight;
      expect([dropped.code, dropped.outcomeUnknown]).to.deep.equal(['node_disconnected', true]);
    });

    it('a Node runs a re-sent command id once and refuses an older fencing token', async () => {
      const node = await enrolled('mac-1', ['a']);
      await command(node, { commandId: 'same', fencingToken: 20n });
      await command(node, { commandId: 'same', fencingToken: 20n });
      expect(node.executed).to.have.length(1);

      const stale = await error(command(node, { fencingToken: 19n }));
      expect(stale.code).to.equal('rejected');
      expect(stale.message).to.equal('stale_fencing_token');
    });
  });

  describe('lease-backed sessions', () => {
    it('leases a device and tells its Node, with the fencing token', async () => {
      const mac = await enrolled('mac-1', ['iphone']);
      const linux = await enrolled('linux-1', ['pixel']);
      await db.device.updateMany({ where: { udid: 'iphone' }, data: { platform: 'ios' } });

      const session = (await sessions.create(ME, { platformName: 'iOS' })) as AllocatedSession;
      expect(session.status).to.equal('ALLOCATED');
      expect(session.device).to.include({ udid: 'iphone', nodeId: mac.nodeId });
      expect(linux.commands).to.have.length(0);
      const grant = mac.commands[0];
      expect(grant).to.include({
        command_type: 'lease.grant',
        device_udid: 'iphone',
        fencing_token: session.fencingToken,
      });
      expect(grant.params).to.include({ lease_id: session.leaseId, owner_id: session.sessionId });
      expect(await stateOf('iphone')).to.equal(DeviceState.LEASED);
    });

    it('queues when nothing matches', async () => {
      await enrolled('mac-1', ['pixel']);
      expect((await sessions.create(ME, { platformName: 'iOS' })).status).to.equal('QUEUED');
    });

    it('releases the lease when the Node refuses or never answers', async () => {
      const node = await enrolled('mac-1', ['a']);
      for (const [behaviour, reason] of [
        ['reject', 'rejected'],
        ['silent', 'not_acknowledged'],
      ] as const) {
        node.behaviour = behaviour;
        const outcome = await sessions.create(ME, { platformName: 'Android' });
        expect(outcome).to.include({ status: 'FAILED', reason });
        expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
      }
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);

      // The device is usable again, and the new grant fences out the abandoned ones.
      node.behaviour = 'ok';
      const next = (await sessions.create(ME, { platformName: 'Android' })) as AllocatedSession;
      expect(next.status).to.equal('ALLOCATED');
      expect(node.newestToken.get('a')).to.equal(BigInt(next.fencingToken));
    });

    it('renew extends the session and end frees the device and tells the Node', async () => {
      const node = await enrolled('mac-1', ['a']);
      const session = (await sessions.create(
        ME,
        { platformName: 'Android' },
        { ttlMs: 2_000 },
      )) as AllocatedSession;
      const renewed = await sessions.renew(session.sessionId, ORG, 60_000);
      expect(Date.parse(renewed!)).to.be.greaterThan(Date.parse(session.expiresAt) + 30_000);

      expect(await sessions.end(session.sessionId, ORG)).to.equal(true);
      expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
      await settle();
      expect(await stateOf('a')).to.equal(DeviceState.AVAILABLE);
      expect(node.commands.map((c) => c.command_type)).to.deep.equal([
        'lease.grant',
        'lease.end',
        'device.cleanup',
      ]);
      expect(node.commands[1].fencing_token).to.equal(session.fencingToken);

      expect(await sessions.end(session.sessionId, ORG)).to.equal(false);
      expect(await sessions.renew(session.sessionId, ORG)).to.equal(null);
    });

    it('ending a session still frees the device when its Node is gone', async () => {
      const node = await enrolled('mac-1', ['a']);
      const session = (await sessions.create(ME, { platformName: 'Android' })) as AllocatedSession;
      const down = once(gateway, 'node:down');
      await node.crash();
      await down;
      expect(await sessions.end(session.sessionId, ORG)).to.equal(true);
      expect(await db.deviceLease.count({ where: { state: 'ACTIVE' } })).to.equal(0);
      // Its round waits for the Node: not cleaned, nor handed out, until it reports it again.
      await settle();
      expect(await stateOf('a')).to.equal(DeviceState.CLEANUP);
      expect(await connectionOf('a')).to.equal(ConnectionState.DISCONNECTED);
      expect((await sessions.create(ME, { platformName: 'Android' })).status).to.equal('QUEUED');
    });
  });
});
