/**
 * Upgrading a running lab to identity and tenancy: a database at the migration before it, holding
 * rows in every table the upgrade touches, is migrated and then served by the real Hub with no
 * identity configuration at all, only the bootstrap XENON_API_KEY (plus XENON_NODE_TOKEN, the
 * shared Node enrollment; it authenticates no user). Everything that
 * was there before is in the default organisation and usable through the bootstrap key: devices
 * listed, an old reservation still held, a new reservation made, a v1 session created and ended
 * on a device row that predates the upgrade.
 *
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import type http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import request from 'supertest';
import { disconnectDb, getDbClient } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { createHubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL } from '../support/testDb';

const PREVIOUS = '20261121030000_device_admin_state';
const KEY = 'upgrade-bootstrap-key';
const coreDir = path.resolve(process.cwd(), '../core');
const prismaDir = path.join(coreDir, 'prisma');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function migrateDeploy(schemaFile: string): void {
  execFileSync('pnpm', ['exec', 'prisma', 'migrate', 'deploy', '--schema', schemaFile], {
    cwd: coreDir,
    env: process.env,
    stdio: 'pipe',
  });
}

/** A copy of the schema and of every migration up to and including `PREVIOUS`. */
function copyUpToPrevious(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xenon-identity-upgrade-'));
  fs.copyFileSync(path.join(prismaDir, 'schema.prisma'), path.join(dir, 'schema.prisma'));
  const target = path.join(dir, 'migrations');
  fs.mkdirSync(target);
  for (const entry of fs.readdirSync(path.join(prismaDir, 'migrations'))) {
    if (entry.localeCompare(PREVIOUS) > 0 && entry !== 'migration_lock.toml') continue;
    fs.cpSync(path.join(prismaDir, 'migrations', entry), path.join(target, entry), {
      recursive: true,
    });
  }
  return dir;
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Upgrade to identity and tenancy, served with only the bootstrap key (real Postgres)',
  function () {
    this.timeout(180_000);

    let schema: string;
    let tmpDir: string;
    let db: any;
    let server: http.Server;
    let node: FakeNode;
    const asKey = { 'X-Xenon-API-Key': KEY };
    const until = async (what: string, check: () => Promise<boolean>) => {
      for (let i = 0; i < 200 && !(await check()); i++) await sleep(25);
      expect(await check(), what).to.equal(true);
    };

    before(async () => {
      schema = `identity_upgrade_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      const url = new URL(TEST_DATABASE_URL!);
      url.searchParams.set('schema', schema);
      process.env.DATABASE_URL = url.toString();

      tmpDir = copyUpToPrevious();
      migrateDeploy(path.join(tmpDir, 'schema.prisma'));
      db = getDbClient();

      // A lab as it stood before the upgrade: one v1 Node with two devices, one of them reserved,
      // an old finished session and its request, a build, an app and a webhook.
      const sql = (text: string) => db.$executeRawUnsafe(text);
      await sql(`INSERT INTO nodes (id, name, status, updated_at)
                 VALUES ('node-old', 'mac-old', 'OFFLINE', now())`);
      await sql(`INSERT INTO "Device" (udid, host, id, node_id, name, platform, sdk,
                   lifecycle_state, "updatedAt")
                 VALUES ('pixel-old', 'mac-old', 'dev-old', 'node-old', 'Pixel', 'android', '14',
                   'AVAILABLE', now()),
                        ('pixel-reserved', 'mac-old', 'dev-reserved', 'node-old', 'Pixel 2',
                   'android', '14', 'RESERVED', now())`);
      await sql(`INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                   expires_at, note)
                 VALUES ('lease-reserved', 'dev-reserved', 'RESERVATION', 'ACTIVE', 'reservation',
                   'alice', now() + interval '1 day', 'kept for alice')`);
      await sql(`INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                   expires_at, released_at, release_reason)
                 VALUES ('lease-old', 'dev-old', 'OWNERSHIP', 'RELEASED', 'session', 'sr-old',
                   now(), now(), 'ended_by_client')`);
      await sql(`INSERT INTO session_requests (id, state, capabilities, lease_ttl_ms, lease_id,
                   deadline_at, settled_at)
                 VALUES ('sr-old', 'ENDED', '{"platformName":"Android"}'::jsonb, 60000,
                   'lease-old', now(), now())`);
      await sql(
        `INSERT INTO "Build" (id, name, "updatedAt") VALUES ('build-old', 'nightly', now())`,
      );
      await sql(`INSERT INTO "Session" (id, build_id, status, desired_capabilities,
                   session_capabilities, node_id, has_live_video, device_udid, device_platform,
                   device_version, "updatedAt")
                 VALUES ('sr-old', 'build-old', 'success', '{}', '{}', 'node-old', false,
                   'pixel-old', 'android', '14', now())`);
      await sql(`INSERT INTO "App" (id, name, filename, filepath, mimetype, size, "updatedAt")
                 VALUES ('app-old', 'a', 'a.apk', '/tmp/a.apk', 'application/octet-stream', 1,
                   now())`);
      await sql(`INSERT INTO "WebhookConfig" (id, url, events, "updatedAt")
                 VALUES ('hook-old', 'http://127.0.0.1:9/hook', '["session.end"]', now())`);

      migrateDeploy('prisma/schema.prisma');

      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: KEY,
        allowedOrigins: [],
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    });

    after(async () => {
      await node?.crash();
      const settled = async () => (await db.node.count({ where: { status: 'ONLINE' } })) === 0;
      for (let i = 0; i < 50 && db && !(await settled()); i++) await sleep(20);
      if (server) await new Promise((resolve) => server.close(resolve));
      if (db) await db.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await disconnectDb();
      if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('has no users, keys or extra organisations: the bootstrap key is the only credential', async () => {
      expect(await db.user.count()).to.equal(0);
      expect(await db.apiKey.count()).to.equal(0);
      expect((await db.organization.findMany()).map((o: any) => o.id)).to.deep.equal([
        DEFAULT_ORG_ID,
      ]);
      await request(server).get('/xenon/api/v1/devices').expect(401);
      const me = await request(server).get('/xenon/api/v1/me').set(asKey).expect(200);
      expect(me.body.organization.id).to.equal(DEFAULT_ORG_ID);
    });

    it('lists the devices that existed before the upgrade', async () => {
      const res = await request(server).get('/xenon/api/v1/devices').set(asKey).expect(200);
      expect(res.body.map((d: any) => [d.id, d.udid, d.state]).sort()).to.deep.equal([
        ['dev-old', 'pixel-old', 'AVAILABLE'],
        ['dev-reserved', 'pixel-reserved', 'RESERVED'],
      ]);
    });

    it('keeps the old reservation and shows old history; old builds keep their organisation', async () => {
      const reservations = await request(server)
        .get('/xenon/api/reservation')
        .set(asKey)
        .expect(200);
      expect(reservations.body.reservations.map((r: any) => [r.udid, r.reservedBy])).to.deep.equal([
        ['pixel-reserved', 'alice'],
      ]);
      const sessions = await request(server).get('/xenon/api/v1/sessions').set(asKey).expect(200);
      expect(JSON.stringify(sessions.body)).to.contain('sr-old');
      for (const [table, id] of [
        ['Build', 'build-old'],
        ['Session', 'sr-old'],
        ['session_requests', 'sr-old'],
        ['device_leases', 'lease-reserved'],
        ['nodes', 'node-old'],
      ]) {
        const rows = await db.$queryRawUnsafe(
          `SELECT organization_id FROM "${table}" WHERE id = $1`,
          id,
        );
        expect(rows[0].organization_id, table).to.equal(DEFAULT_ORG_ID);
      }
    });

    it('re-enrols the old Node and makes and releases a reservation on its device', async () => {
      await node.connect({ name: 'mac-old', enrollmentToken: 'enroll-me' });
      expect(node.nodeId).to.equal('node-old');
      node.inventory([
        { udid: 'pixel-old', os_version: '14' },
        { udid: 'pixel-reserved', os_version: '14' },
      ]);
      await until('old devices online', async () => {
        const res = await request(server).get('/xenon/api/v1/devices').set(asKey);
        // Usable once the Node has reported them, not just once it is connected.
        const usable = (d: any) => d.nodeOnline && d.connectionState === 'CONNECTED';
        return res.body.every?.(usable) && res.body.length === 2;
      });

      const made = await request(server)
        .post('/xenon/api/reservation/pixel-old/reserve')
        .set(asKey)
        .send({ duration: '1h', reason: 'after the upgrade' })
        .expect(200);
      expect(made.body.reservation.udid).to.equal('pixel-old');
      const listed = await request(server).get('/xenon/api/reservation').set(asKey).expect(200);
      expect(listed.body.reservations.map((r: any) => r.udid).sort()).to.deep.equal([
        'pixel-old',
        'pixel-reserved',
      ]);
      await request(server)
        .post('/xenon/api/reservation/pixel-old/release')
        .set(asKey)
        .send({})
        .expect(200);
    });

    it('creates and ends a v1 session on a device row from before the upgrade', async () => {
      const created = await request(server)
        .post('/xenon/api/v1/sessions')
        .set(asKey)
        .send({ capabilities: { platformName: 'Android' }, waitMs: 10_000 })
        .expect(201);
      // The free device, never alice's reserved one.
      expect(created.body.device).to.include({ id: 'dev-old', udid: 'pixel-old' });
      const id = created.body.sessionId;
      const read = await request(server).get(`/xenon/api/v1/sessions/${id}`).set(asKey).expect(200);
      expect(read.body.status).to.equal('ALLOCATED');
      await request(server).delete(`/xenon/api/v1/sessions/${id}`).set(asKey).expect(204);
      const ended = await request(server)
        .get(`/xenon/api/v1/sessions/${id}`)
        .set(asKey)
        .expect(200);
      expect(ended.body.status).to.equal('ENDED');

      const req = await db.sessionRequest.findUnique({ where: { id } });
      expect(req).to.include({ organizationId: DEFAULT_ORG_ID, createdByType: 'bootstrap' });
      const history = await db.session.findUnique({ where: { id } });
      expect(history.organizationId).to.equal(DEFAULT_ORG_ID);
      // The old reservation is untouched.
      const kept = await db.deviceLease.findUnique({ where: { id: 'lease-reserved' } });
      expect(kept).to.include({ state: 'ACTIVE', ownerId: 'alice' });
    });

    it("the bootstrap key's xenon:reservedBy still reaches alice's old reservation", async () => {
      const created = await request(server)
        .post('/xenon/api/v1/sessions')
        .set(asKey)
        .send({
          capabilities: { platformName: 'Android', 'xenon:reservedBy': 'alice' },
          waitMs: 10_000,
        })
        .expect(201);
      expect(created.body.device).to.include({ id: 'dev-reserved', udid: 'pixel-reserved' });
      await request(server)
        .delete(`/xenon/api/v1/sessions/${created.body.sessionId}`)
        .set(asKey)
        .expect(204);
      // Back to alice's reservation between her sessions, once the Hub has had it wiped
      // (ADR-0013): CLEANUP until then, never the general pool.
      let state = (await db.device.findFirst({ where: { id: 'dev-reserved' } })).lifecycleState;
      for (let i = 0; i < 100 && state === 'CLEANUP'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        state = (await db.device.findFirst({ where: { id: 'dev-reserved' } })).lifecycleState;
      }
      expect(state).to.equal('RESERVED');
    });
  },
);
