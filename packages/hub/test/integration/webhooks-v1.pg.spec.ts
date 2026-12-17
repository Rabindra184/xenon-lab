/**
 * v1 webhooks against a real Postgres (ADR-0028): events queued by the changes they report, a
 * worker that sends them to a local receiver, and the endpoint service. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { createHmac } from 'crypto';
import http from 'http';
import type { AddressInfo } from 'net';
import { DeviceState } from '@xenon-device-management/core';
import { LeaseService } from '../../src/lease/LeaseService';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { WebhookEndpointService, WebhookError } from '../../src/webhooks/v1/WebhookEndpointService';
import { WebhookWorker } from '../../src/webhooks/v1/WebhookWorker';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const OTHER = 'org_other_webhooks';
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const ADMIN = { type: 'user', id: 'admin' };

interface Received {
  headers: http.IncomingHttpHeaders;
  body: string;
  json: any;
}

(TEST_DATABASE_URL ? describe : describe.skip)('v1 webhooks (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  let service: WebhookEndpointService;
  let audited: any[];
  let receiver: http.Server;
  let received: Received[];
  let answer: (r: Received) => number;
  let url: string;
  const workers: WebhookWorker[] = [];

  const worker = (options: Partial<ConstructorParameters<typeof WebhookWorker>[0]> = {}) => {
    const w = new WebhookWorker({
      db,
      allowPrivate: true,
      audit: { record: async (e: any) => void audited.push(e) },
      random: () => 0.5,
      ...options,
    });
    workers.push(w);
    return w;
  };

  const deliveries = (where: Record<string, unknown> = {}) =>
    db.webhookEndpointDelivery.findMany({ where, orderBy: { createdAt: 'asc' } });
  /**
   * Runs `fn` with the Hub's wall clock `ms` ahead of the database's, as a Docker VM's clock
   * that lags its host leaves it. The worker goes by Postgres's clock, so must its peers.
   */
  const withHubClockAhead = async <T>(ms: number, fn: () => Promise<T>): Promise<T> => {
    const Real = Date;
    class Ahead extends Real {
      constructor(...args: any[]) {
        if (args.length === 0) super(Real.now() + ms);
        else super(...(args as [any]));
      }
      static now() {
        return Real.now() + ms;
      }
    }
    globalThis.Date = Ahead as DateConstructor;
    try {
      return await fn();
    } finally {
      globalThis.Date = Real;
    }
  };
  /** Every waiting delivery due now, as if its retry time had come. */
  const makeDue = () =>
    db.$executeRawUnsafe(
      `UPDATE webhook_deliveries SET next_attempt_at = now() AT TIME ZONE 'utc' - interval '1 s'
        WHERE status = 'pending'`,
    );

  async function device(udid: string, connectionState = 'CONNECTED', orgId = ORG) {
    return db.device.create({
      data: {
        udid,
        host: 'mac-1',
        nodeId: 'node-1',
        name: `Phone ${udid}`,
        platform: 'android',
        sdk: '15',
        model: 'Pixel 9',
        organizationId: orgId,
        lifecycleState: DeviceState.AVAILABLE,
        connectionState,
      },
    });
  }

  async function endpoint(events: string[], extra: Record<string, unknown> = {}, orgId = ORG) {
    return service.create(orgId, ADMIN, { url, events, ...extra });
  }

  before(async () => {
    testDb = createTestDb('webhooks_v1_test');
    db = testDb.db;
    await db.organization.upsert({
      where: { id: OTHER },
      create: { id: OTHER, name: 'Other', slug: 'other-webhooks' },
      update: {},
    });
    receiver = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const r = { headers: req.headers, body, json: JSON.parse(body || 'null') };
        received.push(r);
        res.statusCode = answer(r);
        res.end();
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook/secret-path`;
  });

  after(async () => {
    receiver?.closeAllConnections?.();
    await new Promise((resolve) => receiver?.close(resolve));
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    audited = [];
    received = [];
    answer = () => 200;
    await db.webhookEndpoint.deleteMany();
    await db.session.deleteMany();
    await db.sessionRequest.deleteMany();
    await db.deviceLease.deleteMany();
    await db.device.deleteMany();
    service = new WebhookEndpointService(db, {
      allowPrivate: true,
      audit: { record: async (e: any) => void audited.push(e) },
    });
  });

  afterEach(async () => {
    for (const w of workers.splice(0)) await w.stop();
  });

  describe('endpoints', () => {
    it('shows the signing secret once and the URL only as its scheme and host', async () => {
      const created = await endpoint(['session_failed'], { name: 'ci' });
      expect(created.secret).to.match(/^whsec_/);
      expect(created.webhook.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/…$/);
      const listed = await service.list(ORG);
      expect(JSON.stringify(listed)).to.not.contain('secret-path');
      expect(JSON.stringify(listed)).to.not.contain(created.secret);
      expect(listed[0]).to.include({ name: 'ci', format: 'json', active: true });
      // What is audited names the webhook, never its URL or secret.
      expect(audited.map((a) => a.action)).to.deep.equal(['webhook.create']);
      expect(JSON.stringify(audited)).to.not.contain('secret-path');
    });

    it('refuses events it cannot send, a private URL unless allowed, and unknown formats', async () => {
      const refused = async (p: Promise<unknown>) => {
        try {
          await p;
        } catch (err) {
          if (err instanceof WebhookError) return err.code;
          throw err;
        }
        throw new Error('expected a refusal');
      };
      expect(await refused(endpoint(['session_exploded']))).to.equal('unknown_event');
      expect(await refused(endpoint([]))).to.equal('invalid_events');
      expect(await refused(endpoint(['session_failed'], { format: 'teams' }))).to.equal(
        'invalid_format',
      );
      const strict = new WebhookEndpointService(db, { allowPrivate: false });
      expect(await refused(strict.create(ORG, ADMIN, { url, events: ['device_new'] }))).to.equal(
        'invalid_url',
      );
      expect(
        await refused(
          service.create(ORG, ADMIN, { url: 'http://169.254.169.254/x', events: ['device_new'] }),
        ),
      ).to.equal('invalid_url');
    });

    it("answers another organisation's webhook as unknown", async () => {
      const { webhook } = await endpoint(['device_new']);
      expect(await service.get(OTHER, webhook.id)).to.equal(null);
      expect(await service.update(OTHER, webhook.id, { name: 'x' })).to.equal(null);
      expect(await service.delete(OTHER, webhook.id)).to.equal(false);
      expect(await service.rotateSecret(OTHER, webhook.id)).to.equal(null);
      expect(await service.test(OTHER, webhook.id, {})).to.equal(null);
      expect(await service.deliveries(OTHER, webhook.id, {})).to.equal(null);
      expect(await service.list(OTHER)).to.deep.equal([]);
      expect((await service.get(ORG, webhook.id))!.name).to.equal(webhook.name);
    });

    it('sends a signed sample on test and says only what came back', async () => {
      const { webhook, secret } = await endpoint(['session_failed', 'device_new']);
      const result = await service.test(ORG, webhook.id, { event: 'device_new' });
      expect(result).to.include({ delivered: true, event: 'device_new', status: 200, error: null });
      expect(received).to.have.length(1);
      const [r] = received;
      expect(r.headers['x-xenon-test']).to.equal('true');
      expect(r.json.event).to.equal('device_new');
      const [t, v1] = String(r.headers['x-xenon-signature'])
        .split(',')
        .map((p) => p.split('=')[1]);
      expect(v1).to.equal(createHmac('sha256', secret).update(`${t}.${r.body}`).digest('hex'));
      expect(audited.map((a) => a.action)).to.include('webhook.test');
    });
  });

  describe('events', () => {
    it('queues device events from the state history, once per change, only for subscribers', async () => {
      await endpoint(['device_new', 'device_offline', 'device_quarantined']);
      await endpoint(['device_new'], {}, OTHER);
      const phone = await device('pixel');
      const update = (data: Record<string, unknown>) =>
        db.device.update({ where: { id: phone.id }, data });
      // A locked phone flaps between NOT_READY and CONNECTED: neither is news.
      await update({ connectionState: 'NOT_READY' });
      await update({ connectionState: 'CONNECTED' });
      await update({ connectionState: 'DISCONNECTED' });
      await update({ connectionState: 'NOT_READY' });
      await update({ lifecycleState: DeviceState.QUARANTINED, stateReason: 'cleanup failed' });
      const rows = await deliveries();
      expect(rows.map((d: any) => d.event)).to.deep.equal([
        'device_new',
        'device_offline',
        'device_new',
        'device_quarantined',
      ]);
      expect(rows.every((d: any) => d.organizationId === ORG)).to.equal(true);
      expect(rows[1].payload).to.include({
        udid: 'pixel',
        name: 'Phone pixel',
        host: 'mac-1',
        platform: 'android',
        osVersion: '15',
        model: 'Pixel 9',
        deviceId: phone.id,
      });
    });

    it('says why a device was quarantined, on the real path', async () => {
      await endpoint(['device_quarantined']);
      const phone = await device('flaky');
      const { DeviceAdminService } = await import('../../src/device/DeviceAdminService');
      const admin = new DeviceAdminService(db);
      for (let i = 0; i < 3; i++) await admin.recordGrantFailure(phone.id, 'adb refused');
      const [row] = await deliveries({ event: 'device_quarantined' });
      expect(row.payload.reason).to.match(/^quarantined after 3 failed grants: adb refused/);
    });

    it('queues nothing, and costs nothing, when no webhook subscribes', async () => {
      await endpoint(['session_failed']);
      await device('pixel');
      expect(await deliveries()).to.deep.equal([]);
    });

    it('never fails the change it reports when queueing fails', async () => {
      await endpoint(['device_offline']);
      const phone = await device('pixel');
      await db.$executeRawUnsafe(
        `ALTER TABLE webhook_deliveries ADD CONSTRAINT refuse_all CHECK (false) NOT VALID`,
      );
      try {
        await db.device.update({
          where: { id: phone.id },
          data: { connectionState: 'DISCONNECTED' },
        });
        expect((await db.device.findUnique({ where: { id: phone.id } })).connectionState).to.equal(
          'DISCONNECTED',
        );
        // A lease, whose transaction writes device history, still goes through.
        await db.device.update({ where: { id: phone.id }, data: { connectionState: 'CONNECTED' } });
        const leased = await new LeaseService(db).acquire({
          owner: { type: 'session', id: 's1' },
          organizationId: ORG,
          ttlMs: 60_000,
        });
        expect(leased?.device.udid).to.equal('pixel');
      } finally {
        await db.$executeRawUnsafe(`ALTER TABLE webhook_deliveries DROP CONSTRAINT refuse_all`);
      }
      expect(await deliveries()).to.deep.equal([]);
    });

    it('stops queueing for a webhook whose backlog is full', async () => {
      const { webhook } = await endpoint(['device_offline']);
      await db.$executeRawUnsafe(
        `INSERT INTO webhook_deliveries (id, organization_id, endpoint_id, event_id, event, payload)
         SELECT gen_random_uuid()::text, $1, $2, gen_random_uuid()::text, 'device_offline', '{}'
           FROM generate_series(1, 1000)`,
        ORG,
        webhook.id,
      );
      const phone = await device('pixel');
      await db.device.update({
        where: { id: phone.id },
        data: { connectionState: 'DISCONNECTED' },
      });
      expect(await db.webhookEndpointDelivery.count()).to.equal(1000);
      expect((await service.get(ORG, webhook.id))!.backlog).to.deep.equal({
        waiting: 1000,
        full: true,
      });
    });

    it("announces a session once when it starts and once when it ends, with the plugin's fields", async () => {
      await endpoint(['session_started', 'session_stopped', 'session_failed']);
      await device('pixel');
      const sessions = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        history: new SessionHistory(db),
        maxGrantAttempts: 1,
        gateway: { sendCommand: async () => ({}) },
      });
      const created = await sessions.create(ME, {
        platformName: 'Android',
        'xenon:name': 'Checkout',
        'xenon:build': 'nightly-7',
      });
      await sessions.end(created.sessionId, ORG, 'payment declined', 'failed');
      await sessions.end(created.sessionId, ORG, 'late duplicate', 'success');
      const rows = await deliveries();
      expect(rows.map((d: any) => d.event)).to.deep.equal([
        'session_started',
        'session_failed',
        'session_stopped',
      ]);
      expect(rows[0].payload).to.include({
        sessionId: created.sessionId,
        sessionName: 'Checkout',
        udid: 'pixel',
        deviceName: 'Phone pixel',
        platform: 'android',
        osVersion: '15',
        buildName: 'nightly-7',
      });
      expect(rows[1].payload).to.include({ status: 'failed', failureReason: 'payment declined' });
      expect(rows[1].payload.durationMs).to.be.a('number');
      expect(rows[1].payload.endTime).to.match(/Z$/);
      // One event for every endpoint carries one id; two events never share one.
      expect(new Set(rows.map((d: any) => d.eventId)).size).to.equal(3);
    });
  });

  describe('worker', () => {
    /** A phone goes offline: one event for each webhook that listens. */
    async function offline() {
      const phone = await device(`p-${Math.random().toString(36).slice(2, 8)}`);
      await db.device.update({
        where: { id: phone.id },
        data: { connectionState: 'DISCONNECTED' },
      });
    }
    async function queued(events = ['device_offline'], extra: Record<string, unknown> = {}) {
      const created = await endpoint(events, extra);
      await offline();
      return created;
    }

    it('delivers a signed event and records it', async () => {
      const { webhook, secret } = await queued();
      expect(await worker().tick()).to.equal(1);
      expect(received).to.have.length(1);
      const [r] = received;
      const [row] = await deliveries();
      expect(r.json).to.include({ event: 'device_offline', id: row.eventId });
      expect(r.json.payload.udid).to.match(/^p-/);
      expect(r.headers).to.include({
        'x-xenon-event': 'device_offline',
        'x-xenon-event-id': row.eventId,
        'x-xenon-delivery-id': row.id,
      });
      const [t, v1] = String(r.headers['x-xenon-signature'])
        .split(',')
        .map((p) => p.split('=')[1]);
      expect(v1).to.equal(createHmac('sha256', secret).update(`${t}.${r.body}`).digest('hex'));
      expect(row).to.include({
        status: 'delivered',
        attempts: 1,
        responseStatus: 200,
        error: null,
      });
      expect((await service.get(ORG, webhook.id))!.health.lastSuccessAt).to.be.a('string');
    });

    it('formats for Slack, and a template wins over the format', async () => {
      await queued(['device_offline'], { format: 'slack' });
      await worker().tick();
      expect(received[0].json.text).to.match(/^Device offline: Phone p-/);
      await db.webhookEndpoint.deleteMany();
      received = [];
      await queued(['device_offline'], {
        format: 'slack',
        template: '{"msg": "{{udid}} is gone"}',
      });
      await worker().tick();
      expect(received[0].json.msg).to.match(/^p-.* is gone$/);
    });

    it('retries a server error with the same event id, and gives up a client error at once', async () => {
      answer = () => 503;
      await queued();
      const w = worker();
      await w.tick();
      let [row] = await deliveries();
      expect(row).to.include({
        status: 'pending',
        attempts: 1,
        responseStatus: 503,
        error: 'http_503',
      });
      expect(row.nextAttemptAt.getTime()).to.be.greaterThan(Date.now() + 20_000);
      // Not yet due: nothing is sent.
      expect(await w.tick()).to.equal(0);
      answer = () => 200;
      await makeDue();
      await w.tick();
      [row] = await deliveries();
      expect(row).to.include({ status: 'delivered', attempts: 2 });
      expect(received.map((r) => r.headers['x-xenon-event-id'])).to.deep.equal([
        row.eventId,
        row.eventId,
      ]);

      await db.webhookEndpoint.deleteMany();
      answer = () => 404;
      await queued();
      await w.tick();
      [row] = await deliveries();
      expect(row).to.include({ status: 'failed', attempts: 1, error: 'http_404' });
    });

    it('gives up after its last attempt', async () => {
      answer = () => 500;
      await queued();
      const w = worker({ maxAttempts: 2 });
      await w.tick();
      // Rest the endpoint no longer than the test: only the delivery's own retries count here.
      await makeDue();
      await w.tick();
      const [row] = await deliveries();
      expect(row).to.include({ status: 'failed', attempts: 2 });
    });

    it('never sends one delivery twice from two workers, and takes over a claim that ran out', async () => {
      await queued();
      await offline();
      await offline();
      const a = worker();
      const b = worker();
      const sent = (await Promise.all([a.tick(), b.tick(), a.tick(), b.tick()])).reduce(
        (x, y) => x + y,
      );
      expect(sent).to.equal(3);
      expect(received).to.have.length(3);
      expect(new Set(received.map((r) => r.headers['x-xenon-delivery-id'])).size).to.equal(3);

      // A Hub that died mid-send leaves its claim; once it runs out, another worker sends it.
      received = [];
      await db.webhookEndpoint.deleteMany();
      await queued();
      await db.$executeRawUnsafe(
        `UPDATE webhook_deliveries SET status = 'sending', claim_token = 'dead', attempts = 1,
                claimed_until = now() AT TIME ZONE 'utc' + interval '1 minute'`,
      );
      expect(await a.tick()).to.equal(0);
      await db.$executeRawUnsafe(
        `UPDATE webhook_deliveries SET claimed_until = now() AT TIME ZONE 'utc' - interval '1 s'`,
      );
      expect(await a.tick()).to.equal(1);
      const [row] = await deliveries();
      expect(row).to.include({ status: 'delivered', attempts: 2 });
    });

    it('rests a failing endpoint after three failures in a row, and turns it off after days', async () => {
      answer = () => 500;
      const { webhook } = await queued();
      const w = worker();
      for (let i = 0; i < 3; i++) {
        await makeDue();
        await w.tick();
      }
      let view = (await service.get(ORG, webhook.id))!;
      expect(view.health.consecutiveFailures).to.equal(3);
      expect(view.health.pausedUntil).to.be.a('string');
      // Resting: even a due delivery waits.
      await makeDue();
      expect(await w.tick()).to.equal(0);

      await db.$executeRawUnsafe(
        `UPDATE webhook_endpoints SET paused_until = NULL,
                failing_since = now() AT TIME ZONE 'utc' - interval '4 days'`,
      );
      await w.tick();
      view = (await service.get(ORG, webhook.id))!;
      expect(view).to.include({ active: false, disabledReason: 'failing' });
      expect(audited.map((a) => a.action)).to.include('webhook.disable');
      // Turned on again, it starts clean.
      view = (await service.update(ORG, webhook.id, { active: true }))!;
      expect(view).to.include({ active: true, disabledReason: null });
      expect(view.health.consecutiveFailures).to.equal(0);
    });

    it('gives up what a webhook turned off had queued, and never sends it late', async () => {
      const { webhook } = await queued();
      await service.update(ORG, webhook.id, { active: false });
      const [row] = await deliveries();
      expect(row).to.include({ status: 'failed', error: 'endpoint_disabled' });
      try {
        await service.redeliver(ORG, webhook.id, row.id);
        expect.fail('a turned-off webhook cannot send again');
      } catch (err) {
        expect((err as WebhookError).code).to.equal('webhook_off');
      }
      // A claim a dead Hub left while the webhook was off is given up by the sweep.
      await db.$executeRawUnsafe(
        `UPDATE webhook_deliveries SET status = 'sending', claim_token = 'dead',
                claimed_until = now() AT TIME ZONE 'utc' - interval '1 s'`,
      );
      await worker().sweep();
      expect((await deliveries())[0]).to.include({ status: 'failed', error: 'endpoint_disabled' });
      await service.update(ORG, webhook.id, { active: true });
      expect(await worker().tick()).to.equal(0);
      expect(received).to.deep.equal([]);
    });

    it('fails a send in flight when its webhook is turned off meanwhile', async () => {
      answer = () => 503;
      const { webhook } = await queued();
      const w = worker({
        send: async (req, options) => {
          await service.update(ORG, webhook.id, { active: false });
          const { postOnce } = await import('../../src/webhooks/v1/outbound');
          return postOnce(req, options);
        },
      });
      await w.tick();
      expect((await deliveries())[0]).to.include({ status: 'failed', error: 'endpoint_disabled' });
    });

    it('queues a finished delivery again on request, and lists deliveries newest first', async () => {
      answer = () => 404;
      const { webhook } = await queued();
      const w = worker();
      await w.tick();
      const page = (await service.deliveries(ORG, webhook.id, { status: 'failed' }))!;
      expect(page.deliveries).to.have.length(1);
      expect(page.deliveries[0]).to.include({ status: 'failed', error: 'http_404' });
      answer = () => 200;
      const again = (await service.redeliver(ORG, webhook.id, page.deliveries[0].id))!;
      expect(again).to.include({ status: 'pending', attempts: 0 });
      await w.tick();
      expect((await deliveries())[0]).to.include({ status: 'delivered' });
      try {
        await service.redeliver(ORG, webhook.id, page.deliveries[0].id);
        await makeDue();
        await service.redeliver(ORG, webhook.id, page.deliveries[0].id);
        expect.fail('a queued delivery cannot be queued again');
      } catch (err) {
        expect((err as WebhookError).code).to.equal('already_queued');
      }
    });

    it("queues a delivery again due by the database's clock, whatever the Hub's says", async () => {
      answer = () => 404;
      const { webhook } = await queued();
      const w = worker();
      await w.tick();
      const [row] = await deliveries();
      answer = () => 200;
      await withHubClockAhead(60_000, () => service.redeliver(ORG, webhook.id, row.id));
      expect(await w.tick()).to.equal(1);
      expect((await deliveries())[0]).to.include({ status: 'delivered' });
    });

    it("leaves a claim in flight alone when turned off, by the database's clock", async () => {
      answer = () => 200;
      const { webhook } = await queued();
      await db.$executeRawUnsafe(
        `UPDATE webhook_deliveries SET status = 'sending', claim_token = 'live',
                claimed_until = now() AT TIME ZONE 'utc' + interval '30 s'`,
      );
      await withHubClockAhead(60_000, () => service.update(ORG, webhook.id, { active: false }));
      expect((await deliveries())[0]).to.include({ status: 'sending', claimToken: 'live' });
    });

    it('deletes finished deliveries past their retention, and keeps the rest', async () => {
      await queued();
      await worker().tick();
      await offline();
      await db.$executeRawUnsafe(
        `UPDATE webhook_deliveries SET created_at = created_at - interval '8 days'`,
      );
      expect(await worker({ retentionDays: 7 }).sweep()).to.equal(1);
      expect((await deliveries()).map((d: any) => d.status)).to.deep.equal(['pending']);
    });

    it('stops without counting a dropped request against the endpoint', async () => {
      answer = () => 200;
      const slow = http.createServer(() => undefined);
      await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
      try {
        const { webhook } = await service.create(ORG, ADMIN, {
          url: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`,
          events: ['device_offline'],
        });
        const phone = await device('slow');
        await db.device.update({
          where: { id: phone.id },
          data: { connectionState: 'DISCONNECTED' },
        });
        const w = worker();
        const pending = w.tick();
        await new Promise((resolve) => setTimeout(resolve, 100));
        await w.stop();
        await pending;
        const [row] = await deliveries();
        expect(row.status).to.equal('sending');
        expect((await service.get(ORG, webhook.id))!.health.consecutiveFailures).to.equal(0);
      } finally {
        slow.closeAllConnections?.();
        await new Promise((resolve) => slow.close(resolve));
      }
    });
  });
});
