/**
 * The real Hub server with the v1 gateway wired in: a fake Node enrolls over /ws/nodes and a
 * client leases its device through REST. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import net from 'net';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { createHubServer, type HubServer } from '../../src/server';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

(TEST_DATABASE_URL ? describe : describe.skip)('Hub server v1 wiring (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let server: HubServer;
  let node: FakeNode;
  const API_KEY = 'test-api-key';

  before(async () => {
    testDb = createTestDb('hub_wiring_test');
    server = await createHubServer({
      port: 0,
      dbProvider: 'postgresql',
      databaseUrl: process.env.DATABASE_URL!,
      nodeToken: 'enroll-me',
      apiKey: API_KEY,
      allowedOrigins: [],
      devMode: false,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
  });

  after(async () => {
    await node?.crash();
    // Let the Hub finish recording the disconnect before the schema goes away.
    const settled = async () =>
      (await testDb.db.node.count({ where: { status: 'ONLINE' } })) === 0 &&
      (await testDb.db.device.count({ where: { connectionState: { not: 'DISCONNECTED' } } })) === 0;
    for (let i = 0; i < 50 && !(await settled()); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    if (server) await new Promise((resolve) => server.close(resolve));
    if (testDb) await testDb.drop();
  });

  it('enrolls a Node, leases its device over REST and frees it again', async () => {
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll-me' });
    node.inventory([{ udid: 'pixel-9', os_version: '17' }]);
    for (let i = 0; i < 50 && (await testDb.db.device.count()) === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const body = { capabilities: { platformName: 'Android', 'appium:platformVersion': '17' } };
    await request(server).post('/xenon/api/v1/sessions').send(body).expect(401);

    const created = await request(server)
      .post('/xenon/api/v1/sessions')
      .set('X-Xenon-API-Key', API_KEY)
      .send(body)
      .expect(201);
    expect(created.body).to.include({ status: 'ALLOCATED' });
    expect(created.body.device.udid).to.equal('pixel-9');
    expect(created.body.fencingToken).to.match(/^[0-9]+$/);
    expect(node.commands[0]).to.include({
      command_type: 'lease.grant',
      fencing_token: created.body.fencingToken,
    });

    const queued = await request(server)
      .post('/xenon/api/v1/sessions')
      .set('X-Xenon-API-Key', API_KEY)
      .send(body)
      .expect(202);
    expect(queued.body.status).to.equal('QUEUED');

    // Freeing the device hands it to the waiting request without the client asking again.
    const key = { 'X-Xenon-API-Key': API_KEY };
    const firstUrl = `/xenon/api/v1/sessions/${created.body.sessionId}`;
    const waitingUrl = `/xenon/api/v1/sessions/${queued.body.sessionId}`;
    await request(server).post(`${firstUrl}/renew`).set(key).expect(200);
    await request(server).delete(firstUrl).set(key).expect(204);
    await request(server).delete(firstUrl).set(key).expect(404);
    await request(server).post(`${firstUrl}/renew`).set(key).expect(409);
    expect((await request(server).get(firstUrl).set(key).expect(200)).body.status).to.equal(
      'ENDED',
    );

    // The device is wiped first (ADR-0013), then the waiting request is served.
    let served = await request(server).get(waitingUrl).set(key).expect(200);
    for (let i = 0; i < 100 && served.body.status !== 'ALLOCATED'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      served = await request(server).get(waitingUrl).set(key).expect(200);
    }
    expect(served.body).to.include({ status: 'ALLOCATED' });
    expect(BigInt(served.body.fencingToken) > BigInt(created.body.fencingToken)).to.equal(true);
    expect(node.commands.map((c) => c.command_type)).to.deep.equal([
      'lease.grant',
      'lease.end',
      'device.cleanup',
      'lease.grant',
    ]);

    await request(server).get('/xenon/api/v1/sessions/no-such-session').set(key).expect(404);
    await request(server).delete(waitingUrl).set(key).expect(204);
  });

  it('authenticates the v1 routes, /wd/hub and stream viewers with the bootstrap key', async () => {
    await request(server).get('/xenon/api/v1/devices').expect(401);
    await request(server).get('/xenon/api/v1/devices').set('X-Xenon-API-Key', API_KEY).expect(200);
    // No key is ever read from a URL.
    await request(server).get(`/xenon/api/v1/devices?apiKey=${API_KEY}`).expect(401);

    const refused = await request(server).get('/wd/hub/status').expect(401);
    expect(refused.body.value.error).to.equal('invalid argument');
    await request(server).get(`/wd/hub/status?apiKey=${API_KEY}`).expect(401);
    await request(server).get('/wd/hub/status').set('X-Xenon-API-Key', API_KEY).expect(200);
    const basic = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
    await request(server).get('/wd/hub/status').set('Authorization', basic).expect(200);

    const port = (server.address() as AddressInfo).port;
    const screen = (query: string, headers: Record<string, string> = {}) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${port}/xenon/api/v1/devices/nope/screen?${query}`,
          { headers },
        );
        ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
        ws.on('open', () => {
          ws.close();
          resolve('open');
        });
        ws.on('error', () => resolve('error'));
      });
    expect(await screen('')).to.equal('401');
    expect(await screen('apiKey=wrong')).to.equal('401');
    expect(await screen(`apiKey=${API_KEY}`)).to.equal('401'); // never from the URL
    expect(await screen('', { 'X-Xenon-API-Key': API_KEY })).to.equal('404'); // no such device
  });

  it('survives upgrade requests whose URL cannot be parsed or decoded', async () => {
    const port = (server.address() as AddressInfo).port;
    const raw = (path: string) =>
      new Promise<void>((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
              'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
          );
        });
        sock.on('data', () => sock.destroy());
        sock.on('close', () => resolve());
        sock.on('error', () => resolve());
        setTimeout(() => sock.destroy(), 1_000);
      });
    await raw('//');
    await raw('/xenon/api/v1/devices/%E0%A4%A/screen');
    await raw('/ws/nodes/tunnel/%E0%A4%A');
    await raw('/ws/nodes/media/%E0%A4%A');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await request(server).get('/xenon/health').expect(200);
  });
  it('answers ready once the database is reachable and the v1 path is wired', async () => {
    const res = await request(server).get('/xenon/health/ready').expect(200);
    expect(res.body).to.deep.equal({
      status: 'ready',
      checks: { accepting: 'ok', database: 'ok', api: 'ok' },
    });
  });
  it('fails orphaned running sessions at startup and files them, keeping a live lease running', async () => {
    const db = testDb.db;
    const device = await db.device.create({
      data: {
        udid: 'recovery-phone',
        host: 'mac-9',
        nodeId: 'node-gone',
        platform: 'android',
        sdk: '15',
        lifecycleState: 'LEASED',
        connectionState: 'DISCONNECTED',
      },
    });
    await db.deviceLease.create({
      data: {
        deviceId: device.id,
        kind: 'OWNERSHIP',
        ownerType: 'session',
        ownerId: 'recovery-live',
        organizationId: 'org_default',
        expiresAt: new Date(Date.now() + 10 * 60_000),
      },
    });
    const row = (id: string) => ({
      id,
      status: 'running',
      desiredCapabilities: '{}',
      sessionCapabilities: '{}',
      nodeId: 'node-gone',
      hasLiveVideo: false,
      deviceUdid: 'recovery-phone',
      devicePlatform: 'android',
      deviceVersion: '15',
      startTime: new Date(),
    });
    await db.session.createMany({ data: [row('recovery-orphan'), row('recovery-live')] });

    expect(await server.recoverOrphanedSessions()).to.equal(1);

    expect(await db.session.findUnique({ where: { id: 'recovery-live' } })).to.include({
      status: 'running',
    });
    // Filed by the v1 path's failure analysis, after the end commits.
    let orphan: any = null;
    for (let i = 0; i < 100; i++) {
      orphan = await db.session.findUnique({ where: { id: 'recovery-orphan' } });
      if (orphan.failureCategory) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(orphan).to.include({
      status: 'failed',
      failureReason: 'hub_restart',
      failureCategory: 'HUB_RESTART',
    });

    await db.deviceLease.deleteMany({ where: { deviceId: device.id } });
    await db.session.deleteMany({ where: { id: { in: ['recovery-orphan', 'recovery-live'] } } });
    await db.device.delete({ where: { id: device.id } });
  });
});
