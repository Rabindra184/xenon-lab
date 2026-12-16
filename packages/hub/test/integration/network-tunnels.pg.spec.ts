/**
 * Private-network tunnels (ADR-0025) on the real Hub with a real Postgres: who may attach a
 * client, who may give a session a tunnel, that a refusal takes no lease, that the Hub relays a
 * phone's stream to the owner's client only (and only to allowed hosts), and the audit trail.
 * Skipped unless XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { WebSocket } from 'ws';
import { ApiKeyService } from '../../src/auth/ApiKeyService';
import { createHubServer } from '../../src/server';
import {
  FRAME_ACK,
  FRAME_CLOSE,
  FRAME_DATA,
  MAX_DATA_BYTES,
  STREAM_WINDOW_BYTES,
  FRAME_OPEN,
  FRAME_OPENED,
  decodeFrame,
  encodeFrame,
  type Frame,
} from '../../src/network/frames';
import { TunnelClient, parseHostRule } from '../../../tunnel/src/index';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG_A = 'org_tun_a';
const ORG_B = 'org_tun_b';
const V1 = '/xenon/api/v1/network-tunnels';
const MIB = 1024 * 1024;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Headers = Record<string, string>;

/** Frames a fake Node receives on its network channel. */
function framesOf(ws: WebSocket): Frame[] {
  const frames: Frame[] = [];
  ws.on('message', (data) => {
    const f = decodeFrame(data as Buffer);
    if (f) frames.push(f);
  });
  return frames;
}

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Private-network tunnels (real Hub, real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let keys: ApiKeyService;
    let server: http.Server;
    let port: number;
    let node: FakeNode;
    let oldNode: FakeNode;
    /** Engineers of A: the owner of the tunnels below, and a colleague. */
    let owner: { headers: Headers; key: string; id: string; actorId: string };
    let colleague: { headers: Headers; key: string };
    let adminA: { headers: Headers; key: string };
    let adminB: { headers: Headers; key: string };
    let target: http.Server;
    let targetPort: number;
    let n = 0;
    const clients: TunnelClient[] = [];

    const call = (method: 'get' | 'post' | 'delete', path: string, h: Headers, body?: object) => {
      const r = (request(server) as any)[method](path).set(h);
      return body === undefined ? r : r.send(body);
    };
    const until = async (what: string, check: () => Promise<boolean> | boolean, tries = 200) => {
      for (let i = 0; i < tries && !(await check()); i++) await sleep(25);
      expect(await check(), what).to.equal(true);
    };
    const basic = (key: string) => `Basic ${Buffer.from(`xenon:${key}`).toString('base64')}`;
    const newSession = (key: string, caps: object) =>
      request(server)
        .post('/wd/hub/session')
        .set('Authorization', basic(key))
        .send({
          capabilities: {
            alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 2_000, ...caps },
            firstMatch: [{}],
          },
        });
    const quit = (key: string, id: string) =>
      request(server).delete(`/wd/hub/session/${id}`).set('Authorization', basic(key));

    async function principalKey(orgId: string, role: string) {
      const sa = await db.serviceAccount.create({
        data: { organizationId: orgId, name: `sa-${++n}`, role, createdBy: 'test' },
      });
      const created = await keys.create({
        orgId,
        owner: { type: 'service_account', id: sa.id },
        name: `key-${n}`,
        scopes: 'all',
      });
      return {
        headers: { 'X-Xenon-API-Key': created.key },
        key: created.key,
        id: created.record.id,
        actorId: sa.id,
      };
    }

    async function tunnelOf(h: Headers, hosts = [`127.0.0.1:${targetPort}`, 'localhost:3000']) {
      const res = await call('post', V1, h, { name: `t${++n}`, hosts }).expect(201);
      return res.body.id as string;
    }

    /** The upgrade's answer: 'open', or the HTTP status it was refused with. */
    function attachStatus(tunnelId: string, h: Headers): Promise<string> {
      return new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}${V1}/${tunnelId}/connect`, { headers: h });
        ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
        ws.on('open', () => {
          ws.close();
          resolve('open');
        });
        ws.on('error', () => resolve('error'));
      });
    }

    async function attach(tunnelId: string, key: string, allow: string[]) {
      const client = new TunnelClient({
        hubUrl: `http://127.0.0.1:${port}`,
        tunnelId,
        apiKey: key,
        allow: allow.map((a) => parseHostRule(a)!),
      });
      await client.connect();
      clients.push(client);
      await until('client attached', async () => {
        const res = await call('get', `${V1}/${tunnelId}`, owner.headers);
        return res.body.connected === true;
      });
      return client;
    }

    /** The tunnel Node's devices; its iPhone set up for network routing (ADR-0025) or not. */
    const inventory = (iphoneSetUp: boolean) =>
      [
        { udid: 'pixel-tun' },
        {
          udid: 'iphone-tun',
          platform: 'ios',
          capabilities: iphoneSetUp ? ['network.capture', 'network.tunnel'] : ['network.capture'],
        },
      ] as any[];
    const iphoneLists = async (capability: string) => {
      const d = await db.device.findFirst({ where: { udid: 'iphone-tun' } });
      return JSON.parse(d?.reportedCapabilities ?? '[]').includes(capability);
    };

    const leases = () => db.deviceLease.count({ where: { state: 'ACTIVE', kind: 'OWNERSHIP' } });
    const auditOf = (action: string, tunnelId: string) =>
      db.auditEvent.findMany({
        where: { action, targetId: tunnelId },
        orderBy: { occurredAt: 'asc' },
      });

    before(async () => {
      testDb = createTestDb('network_tunnels_test');
      db = testDb.db;
      keys = new ApiKeyService(db);
      await db.organization.create({ data: { id: ORG_A, name: 'Tun A', slug: 'tun-a' } });
      await db.organization.create({ data: { id: ORG_B, name: 'Tun B', slug: 'tun-b' } });
      owner = await principalKey(ORG_A, 'engineer');
      colleague = await principalKey(ORG_A, 'engineer');
      adminA = await principalKey(ORG_A, 'org_admin');
      adminB = await principalKey(ORG_B, 'org_admin');

      // The private server: reachable here, served to the phone only through a tunnel.
      target = http.createServer((req, res) => {
        if (req.method === 'POST') {
          // Counts what came up, then sends a mebibyte back.
          let received = 0;
          req.on('data', (chunk) => (received += chunk.length));
          req.on('end', () => {
            res.writeHead(200, {
              'Content-Type': 'text/plain',
              'Content-Length': String(MIB),
              'X-Received': String(received),
            });
            res.end(Buffer.alloc(MIB, 'x'));
          });
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(`private ${req.url}`);
      });
      await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
      targetPort = (target.address() as AddressInfo).port;

      server = await createHubServer({
        port: 0,
        dbProvider: 'postgresql',
        databaseUrl: process.env.DATABASE_URL!,
        nodeToken: 'enroll-me',
        apiKey: `bootstrap-${randomUUID()}`,
        allowedOrigins: [],
        devMode: false,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
      const token = (
        await call('post', '/xenon/api/v1/node-enrollment-tokens', adminA.headers, {
          name: 'n',
        }).expect(201)
      ).body.token;
      const oldToken = (
        await call('post', '/xenon/api/v1/node-enrollment-tokens', adminA.headers, {
          name: 'o',
        }).expect(201)
      ).body.token;
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      oldNode = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      const supported = [
        'lease.grant',
        'lease.end',
        'stream.open',
        'stream.close',
        'automation.start',
        'automation.stop',
      ];
      await node.connect({
        name: 'mac-tun',
        enrollmentToken: token,
        supportedCommands: [...supported, 'network.tunnel'],
      });
      // An older Node that does not serve tunnels.
      await oldNode.connect({
        name: 'mac-old',
        enrollmentToken: oldToken,
        supportedCommands: supported,
      });
      node.inventory(inventory(true));
      oldNode.inventory([{ udid: 'pixel-old' }]);
      await until(
        'devices registered',
        async () => (await db.device.count({ where: { organizationId: ORG_A } })) === 3,
      );
    });

    after(async () => {
      clients.forEach((c) => c.close());
      await node?.crash();
      await oldNode?.crash();
      // Let the Hub record both disconnects before the schema goes.
      for (let i = 0; i < 80; i++) {
        if ((await db.node.count({ where: { status: 'ONLINE' } })) === 0) break;
        await sleep(25);
      }
      if (server) await new Promise((resolve) => server.close(resolve));
      if (target) await new Promise((resolve) => target.close(resolve));
      if (testDb) await testDb.drop();
    });

    afterEach(async () => {
      clients.splice(0).forEach((c) => c.close());
      await until('no session left running', async () => (await leases()) === 0);
    });

    describe('the tunnel resource', () => {
      it('creates a tunnel for the caller with a canonical allowlist, and refuses bad hosts', async () => {
        const res = await call('post', V1, owner.headers, {
          name: 'staging',
          hosts: ['Staging.Corp:443', '*.internal:*', 'staging.corp:443'],
        }).expect(201);
        expect(res.body.hosts).to.deep.equal(['staging.corp:443', '*.internal:*']);
        expect(res.body.createdBy).to.deep.equal({ type: 'service_account', id: owner.actorId });
        expect(res.body).to.include({ state: 'open', connected: false });
        for (const hosts of [[], ['no-port'], ['a b:1'], ['x:0'], 'x:1']) {
          await call('post', V1, owner.headers, { hosts }).expect(400);
        }
        await call('post', V1, owner.headers, { hosts: ['a:1'], expiresInMinutes: 99_999 }).expect(
          400,
        );
      });

      it('is closed by its owner or an org admin, not by a colleague; another organisation sees 404', async () => {
        const id = await tunnelOf(owner.headers);
        await call('delete', `${V1}/${id}`, colleague.headers).expect(403);
        await call('get', `${V1}/${id}`, adminB.headers).expect(404);
        await call('delete', `${V1}/${id}`, adminB.headers).expect(404);
        const closed = await call('delete', `${V1}/${id}`, adminA.headers).expect(200);
        expect(closed.body).to.include({ state: 'closed', closedReason: 'deleted' });
        const other = await tunnelOf(owner.headers);
        await call('delete', `${V1}/${other}`, owner.headers).expect(200);
      });
    });

    describe('attaching a client', () => {
      it('admits only the owner: not a colleague, not an org admin, not another organisation', async () => {
        const id = await tunnelOf(owner.headers);
        expect(await attachStatus(id, colleague.headers)).to.equal('403');
        expect(await attachStatus(id, adminA.headers)).to.equal('403');
        expect(await attachStatus(id, adminB.headers)).to.equal('404');
        expect(await attachStatus(`missing-${randomUUID()}`, adminB.headers)).to.equal('404');
        expect(await attachStatus(id, {})).to.equal('401');
        expect(await attachStatus(id, owner.headers)).to.equal('open');
        const refused = await auditOf('network_tunnel.connect', id);
        expect(refused.map((e: any) => [e.outcome, e.reason])).to.deep.include([
          'failure',
          'not_owner',
        ]);
        // Another organisation's attempt leaves no trace in A's trail.
        expect(refused.every((e: any) => e.organizationId === ORG_A)).to.equal(true);
      });

      it('allows one client at a time, and drops it when the tunnel is closed', async () => {
        const id = await tunnelOf(owner.headers);
        const client = await attach(id, owner.key, ['*:*']);
        expect(await attachStatus(id, owner.headers)).to.equal('409');
        await call('delete', `${V1}/${id}`, owner.headers).expect(200);
        await client.closed();
        expect(await attachStatus(id, owner.headers)).to.equal('410');
      });

      it('drops the client when its key is revoked', async () => {
        const holder = await principalKey(ORG_A, 'engineer');
        const id = await tunnelOf(holder.headers);
        const client = await attach(id, holder.key, ['*:*']);
        await keys.revoke(ORG_A, holder.id);
        const dropped = await Promise.race([
          client.closed().then(() => true),
          sleep(6_000).then(() => false),
        ]);
        expect(dropped, 'client dropped within the re-check').to.equal(true);
      });
    });

    describe('using a tunnel in a session', () => {
      it('refuses a colleague, an org admin and another organisation before any device is leased', async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, ['*:*']);
        const asColleague = await newSession(colleague.key, { 'xenon:networkTunnel': id });
        expect([asColleague.status, asColleague.body.value.message]).to.deep.equal([
          403,
          'network tunnel belongs to another user',
        ]);
        const asAdmin = await newSession(adminA.key, { 'xenon:networkTunnel': id });
        expect(asAdmin.status).to.equal(403);
        // Another organisation's tunnel answers exactly like one that does not exist.
        const asB = await newSession(adminB.key, { 'xenon:networkTunnel': id });
        const missing = `missing-${randomUUID()}`;
        const unknown = await newSession(adminB.key, { 'xenon:networkTunnel': missing });
        expect(asB.status).to.equal(400);
        expect(asB.body.value.message.replace(id, '<id>')).to.equal(
          unknown.body.value.message.replace(missing, '<id>'),
        );
        expect(await leases()).to.equal(0);
        expect(await db.sessionRequest.count()).to.equal(0);
        const uses = await auditOf('network_tunnel.use', id);
        expect(uses.map((e: any) => e.reason)).to.deep.equal(['not_owner', 'not_owner']);
      });

      it('refuses an owner whose client is not attached, and ports outside the allowlist', async () => {
        const id = await tunnelOf(owner.headers);
        const detached = await newSession(owner.key, { 'xenon:networkTunnel': id });
        expect(detached.status).to.equal(400);
        expect(detached.body.value.message).to.match(/no client attached/);
        await attach(id, owner.key, ['*:*']);
        const port = await newSession(owner.key, {
          'xenon:networkTunnel': id,
          'xenon:networkPorts': [4444],
        });
        expect(port.status).to.equal(400);
        expect(await leases()).to.equal(0);
      });

      it('refuses iOS tunnel sessions with ports, with networkProxy false, on a simulator, or with no iPhone set up', async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, ['*:*']);
        const ios = (caps: object) =>
          newSession(owner.key, { platformName: 'iOS', 'xenon:networkTunnel': id, ...caps });
        const ports = await ios({ 'xenon:networkPorts': [3000] });
        expect([ports.status, ports.body.value.message]).to.deep.equal([
          400,
          'xenon:networkPorts is not available on iOS: the phone sends localhost directly, see docs/adr/0025',
        ]);
        const noProxy = await ios({ 'xenon:networkProxy': false });
        expect(noProxy.status).to.equal(400);
        expect(noProxy.body.value.message).to.match(/xenon:networkProxy .*iOS/);
        const simulator = await ios({ 'xenon:deviceType': 'simulator' });
        expect(simulator.status).to.equal(400);
        expect(simulator.body.value.message).to.match(/simulators/);
        node.inventory(inventory(false));
        await until('iPhone no longer set up', async () => !(await iphoneLists('network.tunnel')));
        try {
          const none = await ios({});
          expect([none.status, none.body.value.message]).to.deep.equal([
            400,
            'No iPhone here is set up for network tunnels: run xenon-node ios-capture-setup --udid <udid> on its Node (with XENON_IOS_CAPTURE_PRIVATE on) and follow the steps it prints (docs/adr/0025)',
          ]);
        } finally {
          node.inventory(inventory(true));
          await until('iPhone set up again', () => iphoneLists('network.tunnel'));
        }
        expect(await leases()).to.equal(0);
        expect(await db.sessionRequest.count()).to.equal(0);
      });

      it('ends, unquarantined, a session naming no platform on an iPhone that cannot serve its tunnel', async () => {
        const startsOnIphone = () =>
          node.commands.filter(
            (c) => c.command_type === 'automation.start' && c.device_udid === 'iphone-tun',
          ).length;
        const startsBefore = startsOnIphone();
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, ['*:*']);
        // Naming no platform skips the iOS checks made before the lease; the grant still checks.
        const noPlatform = (caps: object) =>
          newSession(owner.key, {
            platformName: undefined,
            'xenon:networkTunnel': id,
            'appium:udid': 'iphone-tun',
            ...caps,
          });
        const backAvailable = () =>
          until('iPhone back', async () => {
            const d = await db.device.findFirst({ where: { udid: 'iphone-tun' } });
            return d.lifecycleState === 'AVAILABLE' && d.grantFailures === 0;
          });
        const ports = await noPlatform({ 'xenon:networkPorts': [3000] });
        expect(ports.status).to.equal(500);
        expect(ports.body.value.message).to.match(/takes no xenon:networkPorts/);
        await backAvailable();
        node.inventory(inventory(false));
        await until('iPhone no longer set up', async () => !(await iphoneLists('network.tunnel')));
        try {
          const res = await noPlatform({});
          expect(res.status).to.equal(500);
          expect(res.body.value.message).to.equal(
            'Xenon could not route the tunnel: the iPhone does not serve network tunnels',
          );
          await backAvailable();
        } finally {
          node.inventory(inventory(true));
          await until('iPhone set up again', () => iphoneLists('network.tunnel'));
        }
        expect(startsOnIphone()).to.equal(startsBefore);
      });

      it("routes an iPhone's stream to the owner's client when the iPhone lists network.tunnel", async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, [`127.0.0.1:${targetPort}`]);
        const created = await newSession(owner.key, {
          platformName: 'iOS',
          'xenon:networkTunnel': id,
          'appium:udid': 'iphone-tun',
        }).expect(200);
        const sessionId = created.body.value.sessionId;
        const params = node.netParams[node.netParams.length - 1];
        expect(params).to.include({ proxy: true });
        expect(params.ports).to.deep.equal([]);
        const channel = node.netChannels.get(params.channel_id)!;
        const frames = framesOf(channel);

        channel.send(encodeFrame(FRAME_OPEN, 1, '10.0.0.1:22'));
        await until('refused', () => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 1));
        expect(frames.find((f) => f.stream === 1)!.payload.toString()).to.equal(
          'host not in this tunnel',
        );

        channel.send(encodeFrame(FRAME_OPEN, 2, `127.0.0.1:${targetPort}`));
        await until('opened', () => frames.some((f) => f.type === FRAME_OPENED && f.stream === 2));
        channel.send(
          encodeFrame(FRAME_DATA, 2, `GET /hello HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`),
        );
        await until('answered', () =>
          frames.some((f) => f.type === FRAME_DATA && f.stream === 2 && f.payload.length === 0),
        );
        channel.send(encodeFrame(FRAME_DATA, 2));
        await until('closed', () => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 2));
        const body = Buffer.concat(
          frames.filter((f) => f.type === FRAME_DATA && f.stream === 2).map((f) => f.payload),
        ).toString();
        expect(body).to.match(/^HTTP\/1.1 200/);
        expect(body).to.contain('private /hello');

        await quit(owner.key, sessionId).expect(200);
        await until('channel closed', () => channel.readyState === WebSocket.CLOSED);
        const uses = await auditOf('network_tunnel.use', id);
        expect(uses).to.have.length(1);
        expect(JSON.parse(JSON.stringify(uses[0].detail))).to.include({
          udid: 'iphone-tun',
          ports: '',
          proxy: true,
          platform: 'ios',
        });
      });

      it('ends the session, unquarantined, when the device cannot serve the tunnel', async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, ['*:*']);
        const res = await newSession(owner.key, {
          'xenon:networkTunnel': id,
          'appium:udid': 'pixel-old',
        });
        expect(res.status).to.equal(500);
        expect(res.body.value.message).to.match(/does not serve network tunnels/);
        expect(oldNode.commands.some((c) => c.command_type === 'automation.start')).to.equal(false);
        await until('device back', async () => {
          const d = await db.device.findFirst({ where: { udid: 'pixel-old' } });
          return d.lifecycleState === 'AVAILABLE' && d.grantFailures === 0;
        });
      });

      it("relays the phone's stream to the owner's client, and only to allowed hosts", async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, [`127.0.0.1:${targetPort}`]);
        const created = await newSession(owner.key, {
          'xenon:networkTunnel': id,
          'xenon:networkPorts': [3000],
          'appium:udid': 'pixel-tun',
        }).expect(200);
        const sessionId = created.body.value.sessionId;
        const params = node.netParams[node.netParams.length - 1];
        expect(params).to.include({ proxy: true });
        expect(params.ports).to.deep.equal([3000]);
        expect(params.hosts).to.deep.equal([`127.0.0.1:${targetPort}`, 'localhost:3000']);
        const channel = node.netChannels.get(params.channel_id)!;
        const frames = framesOf(channel);

        // A host outside the tunnel: the Hub refuses it without asking the client.
        channel.send(encodeFrame(FRAME_OPEN, 1, '10.0.0.1:22'));
        await until('refused', () => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 1));
        expect(frames.find((f) => f.stream === 1)!.payload.toString()).to.equal(
          'host not in this tunnel',
        );

        // An allowed host: the owner's client dials it and the bytes come back.
        channel.send(encodeFrame(FRAME_OPEN, 2, `127.0.0.1:${targetPort}`));
        await until('opened', () => frames.some((f) => f.type === FRAME_OPENED && f.stream === 2));
        channel.send(
          encodeFrame(FRAME_DATA, 2, `GET /hello HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`),
        );
        // The server answered and closed: the client sends its end (an empty DATA), and the
        // stream closes once the phone's side has ended too.
        await until('answered', () =>
          frames.some((f) => f.type === FRAME_DATA && f.stream === 2 && f.payload.length === 0),
        );
        channel.send(encodeFrame(FRAME_DATA, 2));
        await until('closed', () => frames.some((f) => f.type === FRAME_CLOSE && f.stream === 2));
        const body = Buffer.concat(
          frames.filter((f) => f.type === FRAME_DATA && f.stream === 2).map((f) => f.payload),
        ).toString();
        expect(body).to.match(/^HTTP\/1.1 200/);
        expect(body).to.contain('private /hello');

        // A host the tunnel allows but the client's own list does not: the client refuses it.
        channel.send(encodeFrame(FRAME_OPEN, 3, 'localhost:3000'));
        await until('client refused', () =>
          frames.some((f) => f.type === FRAME_CLOSE && f.stream === 3),
        );
        expect(frames.find((f) => f.stream === 3)!.payload.toString()).to.match(/not allowed/);

        await quit(owner.key, sessionId).expect(200);
        await until('channel closed', () => channel.readyState === WebSocket.CLOSED);
        const uses = await auditOf('network_tunnel.use', id);
        expect(uses).to.have.length(1);
        expect(JSON.parse(JSON.stringify(uses[0].detail))).to.include({
          udid: 'pixel-tun',
          ports: '3000',
          proxy: true,
          platform: 'android',
        });
        expect(await auditOf('network_tunnel.create', id)).to.have.length(1);
        expect(await auditOf('network_tunnel.connect', id)).to.have.length(1);
      });

      it('carries a mebibyte each way through the Hub within the stream windows', async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, [`127.0.0.1:${targetPort}`]);
        const created = await newSession(owner.key, {
          'xenon:networkTunnel': id,
          'appium:udid': 'pixel-tun',
        }).expect(200);
        const channel = node.netChannels.get(node.netParams[node.netParams.length - 1].channel_id)!;
        // The fake Node as a real one behaves: acknowledges what it takes, never overruns a window.
        let up = 0; // sent and not yet acknowledged
        let down = 0;
        let ended = false;
        let opened = false;
        const body: Buffer[] = [];
        let ackWaiter: (() => void) | null = null;
        channel.on('message', (data) => {
          const f = decodeFrame(data as Buffer);
          if (!f || f.stream !== 11) return;
          if (f.type === FRAME_OPENED) opened = true;
          if (f.type === FRAME_ACK) {
            up -= f.payload.readUInt32BE(0);
            ackWaiter?.();
          } else if (f.type === FRAME_DATA && f.payload.length === 0) {
            ended = true;
          } else if (f.type === FRAME_DATA) {
            down += f.payload.length;
            expect(down, 'the client overran the window').to.be.at.most(STREAM_WINDOW_BYTES);
            body.push(f.payload);
            const ack = Buffer.alloc(4);
            ack.writeUInt32BE(f.payload.length, 0);
            down -= f.payload.length;
            channel.send(encodeFrame(FRAME_ACK, 11, ack));
          }
        });
        channel.send(encodeFrame(FRAME_OPEN, 11, `127.0.0.1:${targetPort}`));
        await until('opened', () => opened);
        const head = Buffer.from(
          `POST /big HTTP/1.1\r\nHost: x\r\nContent-Length: ${MIB}\r\nConnection: close\r\n\r\n`,
        );
        const upload = Buffer.concat([head, Buffer.alloc(MIB, 'u')]);
        for (let at = 0; at < upload.length; ) {
          if (up + MAX_DATA_BYTES > STREAM_WINDOW_BYTES) {
            await new Promise<void>((resolve) => (ackWaiter = resolve));
            continue;
          }
          const part = upload.subarray(at, at + MAX_DATA_BYTES);
          channel.send(encodeFrame(FRAME_DATA, 11, part));
          up += part.length;
          at += part.length;
        }
        await until('the whole answer arrived', () => ended, 800);
        const answer = Buffer.concat(body);
        const split = answer.indexOf('\r\n\r\n');
        expect(answer.subarray(0, split).toString()).to.match(/X-Received: 1048576/i);
        expect(answer.length - split - 4).to.equal(MIB);
        await quit(owner.key, created.body.value.sessionId).expect(200);
      });

      it('refuses a network channel to any Node but the one it was issued to', async () => {
        const id = await tunnelOf(owner.headers);
        await attach(id, owner.key, ['*:*']);
        const created = await newSession(owner.key, {
          'xenon:networkTunnel': id,
          'appium:udid': 'pixel-tun',
        }).expect(200);
        const channelId = node.netParams[node.netParams.length - 1].channel_id;
        const status = await new Promise<string>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/nodes/net/${channelId}`, {
            headers: {
              'x-xenon-node-id': oldNode.nodeId!,
              'x-xenon-node-credential': oldNode.credential!,
            },
          });
          ws.on('unexpected-response', (_req, res) => resolve(String(res.statusCode)));
          ws.on('open', () => resolve('open'));
          ws.on('error', () => resolve('error'));
        });
        // 409 for the issued Node's second attempt; another Node never learns it exists.
        expect(status).to.equal('404');
        await quit(owner.key, created.body.value.sessionId).expect(200);
      });

      it("closes the phone's streams when the owner's client goes away, and the session runs on", async () => {
        const id = await tunnelOf(owner.headers);
        const client = await attach(id, owner.key, [`127.0.0.1:${targetPort}`]);
        const created = await newSession(owner.key, {
          'xenon:networkTunnel': id,
          'appium:udid': 'pixel-tun',
        }).expect(200);
        const channel = node.netChannels.get(node.netParams[node.netParams.length - 1].channel_id)!;
        const frames = framesOf(channel);
        channel.send(encodeFrame(FRAME_OPEN, 7, `127.0.0.1:${targetPort}`));
        await until('opened', () => frames.some((f) => f.type === FRAME_OPENED && f.stream === 7));
        client.close();
        await until('stream closed', () =>
          frames.some((f) => f.type === FRAME_CLOSE && f.stream === 7),
        );
        channel.send(encodeFrame(FRAME_OPEN, 8, `127.0.0.1:${targetPort}`));
        await until('new stream refused', () =>
          frames.some((f) => f.type === FRAME_CLOSE && f.stream === 8),
        );
        expect(frames.find((f) => f.stream === 8)!.payload.toString()).to.equal(
          'tunnel client not connected',
        );
        const source = await request(server)
          .get(`/wd/hub/session/${created.body.value.sessionId}/source`)
          .set('Authorization', basic(owner.key));
        expect(source.status).to.equal(200);
        await quit(owner.key, created.body.value.sessionId).expect(200);
        await until(
          'disconnect audited',
          async () => (await auditOf('network_tunnel.disconnect', id)).length === 1,
        );
      });
    });
  },
);
