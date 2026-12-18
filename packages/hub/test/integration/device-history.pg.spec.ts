/**
 * Device state history (DEV-010, XEN-101): every change of a device's lifecycle or connection state
 * leaves a `device_events` row saying what caused it and who. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { targetOf } from '../support/deviceTarget';
import express from 'express';
import request from 'supertest';
import type { Principal } from '../../src/auth/principal';
import { makeV1DeviceRouter } from '../../src/routers/v1-device.router';
import { withAuditContext } from '../../src/audit/context';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { DeviceAdminService } from '../../src/device/DeviceAdminService';
import { LeaseService } from '../../src/lease/LeaseService';
import { DeviceRegistry } from '../../src/node-gateway/DeviceRegistry';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import { cleanDevices } from '../support/cleanDevices';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const NODE = { id: 'node-1', name: 'mac-1' };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (udid: string, ready = true) => ({
  udid,
  platform: 'android' as const,
  os_version: '14',
  ready,
});

(TEST_DATABASE_URL ? describe : describe.skip)('Device state history (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let registry: DeviceRegistry;
  let leases: LeaseService;
  let admin: DeviceAdminService;

  const history = async (udid: string) => {
    const device = await db.device.findFirst({ where: { udid } });
    const rows = await db.deviceStateEvent.findMany({
      where: { deviceId: device.id },
      orderBy: { id: 'asc' },
    });
    return rows.map((r: any) => ({
      kind: r.kind,
      from: r.fromState,
      to: r.toState,
      event: r.event,
      cause: r.cause,
      actor: `${r.actorType}:${r.actorId}`,
      ref: r.ref,
      org: r.organizationId,
    }));
  };

  before(() => {
    testDb = createTestDb('device_history_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    registry = new DeviceRegistry(db);
    leases = new LeaseService(db);
    admin = new DeviceAdminService(db);
  });

  it('records a new device, its unplug and its return as the Node reported them', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    await registry.reconcile(NODE, []);
    await registry.reconcile(NODE, [reported('a', false)]);
    await registry.markNodeDisconnected(NODE.id);

    const node = 'node:node-1';
    expect(await history('a')).to.deep.equal([
      {
        kind: 'lifecycle',
        from: null,
        to: 'AVAILABLE',
        event: 'REGISTER+READY',
        cause: 'inventory',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: null,
        to: 'CONNECTED',
        event: 'REPORTED_READY',
        cause: 'inventory',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: 'CONNECTED',
        to: 'DISCONNECTED',
        event: 'LOST',
        cause: 'inventory.missing',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: 'DISCONNECTED',
        to: 'NOT_READY',
        event: 'REPORTED_NOT_READY',
        cause: 'inventory',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
      {
        kind: 'connection',
        from: 'NOT_READY',
        to: 'DISCONNECTED',
        event: 'LOST',
        cause: 'node.disconnected',
        actor: node,
        ref: 'node-1',
        org: ORG,
      },
    ]);
  });

  it('a report that changes nothing records nothing', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    const before = (await history('a')).length;
    await registry.reconcile(NODE, [reported('a')]);
    expect(await history('a')).to.have.length(before);
  });

  it('names the lease, and who asked, for grants, releases and expiries', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    const asUser = <T>(fn: () => Promise<T>) =>
      withAuditContext({ actor: { type: 'user', id: 'u-1' }, ip: null }, fn);

    const first = (await asUser(() =>
      leases.acquire({
        organizationId: ORG,
        owner: { type: 'session', id: 's-1' },
        ttlMs: 60_000,
        udid: 'a',
      }),
    ))!;
    await asUser(() => leases.release(first.lease.id, first.lease.fencingToken));
    await cleanDevices(db);
    const second = (await leases.acquire({
      organizationId: ORG,
      owner: { type: 'session', id: 's-2' },
      ttlMs: 100,
      udid: 'a',
    }))!;
    await sleep(200);
    await asUser(() => leases.expireDue());

    const lifecycle = (await history('a')).filter((r: any) => r.kind === 'lifecycle').slice(1);
    const cleaned = lifecycle.find((r: any) => r.cause === 'cleanup.succeeded');
    expect(cleaned?.ref).to.be.a('string');
    expect(lifecycle.map((r: any) => [r.from, r.to, r.cause, r.actor, r.ref])).to.deep.equal([
      ['AVAILABLE', 'LEASED', 'lease.acquired', 'user:u-1', first.lease.id],
      ['LEASED', 'CLEANUP', 'lease.released', 'user:u-1', first.lease.id],
      // The cleanup round, by its id, is the Hub's doing.
      ['CLEANUP', 'AVAILABLE', 'cleanup.succeeded', 'system:hub', cleaned.ref],
      ['AVAILABLE', 'LEASED', 'lease.acquired', 'system:hub', second.lease.id],
      // Expiry is the Hub's doing even when a request's sweep found it.
      ['LEASED', 'CLEANUP', 'lease.expired', 'system:hub', second.lease.id],
    ]);
    // Every ended ownership lease opens a cleanup round: never straight back (ADR-0013).
    const released = (
      await db.deviceStateEvent.findMany({ where: { cause: 'lease.released' } })
    )[0];
    expect(released.event).to.equal('RELEASE');
  });

  it('records operator changes with the operator and the reason', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    await withAuditContext({ actor: { type: 'user', id: 'ops' }, ip: null }, async () => {
      await admin.enterMaintenance(ORG, await targetOf(db, ORG, 'a'), 'battery swollen');
      await admin.exitMaintenance(ORG, await targetOf(db, ORG, 'a'));
    });
    const rows = await db.deviceStateEvent.findMany({
      where: { kind: 'lifecycle', cause: { startsWith: 'device.' } },
      orderBy: { id: 'asc' },
    });
    expect(rows.map((r: any) => [r.toState, r.event, r.cause, r.actorId, r.reason])).to.deep.equal([
      ['MAINTENANCE', 'ENTER_MAINTENANCE', 'device.maintenance_enter', 'ops', 'battery swollen'],
      ['AVAILABLE', 'EXIT_MAINTENANCE', 'device.maintenance_exit', 'ops', null],
    ]);
  });

  it('still records a change whose writer named no cause', async () => {
    await registry.reconcile(NODE, [reported('a')]);
    await db.device.updateMany({ where: { udid: 'a' }, data: { lifecycleState: 'MAINTENANCE' } });
    const last = (await history('a')).pop();
    expect(last).to.include({
      kind: 'lifecycle',
      from: 'AVAILABLE',
      to: 'MAINTENANCE',
      cause: null,
    });
  });

  describe('GET /xenon/api/v1/devices/:id/history', () => {
    const asOrg = (orgId: string, role = 'viewer') => {
      const app = express();
      app.use((req, _res, next) => {
        (req as any).principal = {
          orgId,
          role,
          actor: { type: 'user', id: 'reader' },
          scopes: 'all',
          platformAdmin: false,
          via: 'session',
        } as unknown as Principal;
        next();
      });
      app.use('/devices', makeV1DeviceRouter(db, { isConnected: () => true }));
      return app;
    };
    const idOf = async (udid: string) => (await db.device.findFirst({ where: { udid } })).id;

    it('lists the history newest first, in pages, filtered by kind', async () => {
      await registry.reconcile(NODE, [reported('a')]);
      await registry.reconcile(NODE, []);
      await registry.reconcile(NODE, [reported('a')]);
      const id = await idOf('a');
      const app = asOrg(ORG);

      const all = (await request(app).get(`/devices/${id}/history`).expect(200)).body;
      expect(all.next).to.equal(null);
      expect(all.events.map((e: any) => [e.kind, e.to])).to.deep.equal([
        ['connection', 'CONNECTED'],
        ['connection', 'DISCONNECTED'],
        ['connection', 'CONNECTED'],
        ['lifecycle', 'AVAILABLE'],
      ]);
      expect(all.events[1]).to.include({
        from: 'CONNECTED',
        event: 'LOST',
        cause: 'inventory.missing',
        ref: NODE.id,
      });
      expect(all.events[1].actor).to.deep.equal({ type: 'node', id: NODE.id });
      expect(Date.parse(all.events[1].at)).to.be.a('number').and.not.NaN;

      const first = (await request(app).get(`/devices/${id}/history?limit=3`).expect(200)).body;
      expect(first.events).to.have.length(3);
      const second = (
        await request(app).get(`/devices/${id}/history?limit=3&cursor=${first.next}`).expect(200)
      ).body;
      expect(second).to.deep.equal({ events: [all.events[3]], next: null });

      const lifecycle = (
        await request(app).get(`/devices/${id}/history?kind=lifecycle`).expect(200)
      ).body;
      expect(lifecycle.events.map((e: any) => e.to)).to.deep.equal(['AVAILABLE']);
    });

    it("answers 404 for another organisation's device, as for an unknown id", async () => {
      await db.organization.upsert({
        where: { id: 'org_hist_other' },
        create: { id: 'org_hist_other', name: 'Other', slug: 'hist-other' },
        update: {},
      });
      await registry.reconcile(NODE, [reported('a')]);
      const id = await idOf('a');
      const other = asOrg('org_hist_other');
      const hidden = await request(other).get(`/devices/${id}/history`).expect(404);
      const unknown = await request(other).get('/devices/no-such-id/history').expect(404);
      expect(hidden.body).to.deep.equal(unknown.body);
    });

    it("never shows a device's history from before it moved organisation", async () => {
      await db.organization.upsert({
        where: { id: 'org_hist_new' },
        create: { id: 'org_hist_new', name: 'New', slug: 'hist-new' },
        update: {},
      });
      await registry.reconcile(NODE, [reported('a')]);
      await db.device.updateMany({
        where: { udid: 'a' },
        data: { organizationId: 'org_hist_new' },
      });
      await registry.reconcile(NODE, []);
      const id = await idOf('a');
      const page = (await request(asOrg('org_hist_new')).get(`/devices/${id}/history`).expect(200))
        .body;
      expect(page.events.map((e: any) => e.to)).to.deep.equal(['DISCONNECTED']);
    });

    it('refuses a bad query', async () => {
      await registry.reconcile(NODE, [reported('a')]);
      const id = await idOf('a');
      const app = asOrg(ORG);
      for (const q of ['kind=other', 'limit=0', 'limit=501', 'limit=x', 'cursor=abc']) {
        await request(app).get(`/devices/${id}/history?${q}`).expect(400);
      }
    });
  });
});
