import { expect } from 'chai';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FakeServer, KEY, xenon } from './support/fakeHub';

const V1 = '/xenon/api/v1';
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

const DEVICE = {
  id: 'dev_1',
  udid: 'emulator-5554',
  name: 'Pixel 8',
  platform: 'android',
  osVersion: '14',
  state: 'AVAILABLE',
  connectionState: 'CONNECTED',
  identityConflict: false,
  nodeId: 'node_1',
  nodeName: 'mac-mini',
  sessionId: null,
  reservedBy: null,
};
const ALLOCATED = {
  status: 'ALLOCATED',
  sessionId: 's1',
  leaseId: 'l1',
  fencingToken: '7',
  expiresAt: '2026-11-27T10:00:00.000Z',
  device: { id: 'dev_1', udid: 'emulator-5554', nodeId: 'node_1', platform: 'android', sdk: '14' },
};
const QUEUED = {
  status: 'QUEUED',
  sessionId: 's1',
  position: 2,
  deadlineAt: '2026-11-27T10:05:00.000Z',
};
/** What the Hub answers once its own deadline sweep gave up on a queued request. */
const TIMED_OUT = { status: 'TIMED_OUT', sessionId: 's1', reason: 'timed_out: no device in time' };

describe('xenon commands against a fake Hub', () => {
  let hub: FakeServer;
  let storage: FakeServer;
  let dir: string;

  beforeEach(async () => {
    hub = await new FakeServer().start();
    storage = await new FakeServer().start();
    dir = mkdtempSync(join(tmpdir(), 'xenon-cli-'));
  });

  afterEach(async () => {
    await hub.stop();
    await storage.stop();
  });

  describe('reading the lab', () => {
    it('lists devices as a table, sending the key in the header only', async () => {
      hub.on('GET', `${V1}/devices`, {
        body: [
          DEVICE,
          { ...DEVICE, udid: 'iphone-1', platform: 'ios', state: 'LEASED', sessionId: 's9' },
        ],
      });
      const r = await xenon(hub.url, ['devices', 'list']);
      expect(r.code).to.equal(0);
      expect(r.err).to.equal('');
      const lines = r.out.trimEnd().split('\n');
      expect(lines[0]).to.match(
        /^UDID\s+NAME\s+PLATFORM\s+OS\s+STATE\s+CONNECTION\s+NODE\s+HELD BY$/,
      );
      expect(lines[1]).to.match(
        /^emulator-5554\s+Pixel 8\s+android\s+14\s+AVAILABLE\s+CONNECTED\s+mac-mini\s+-$/,
      );
      expect(lines[2]).to.contain('session s9');
      const [seen] = hub.seen;
      expect(seen.headers['x-xenon-api-key']).to.equal(KEY);
      expect(seen.query.toString()).to.equal('');
      expect(String(seen.headers['user-agent'])).to.match(/^xenon-cli\//);
    });

    it('filters by platform and availability, and prints JSON for scripts', async () => {
      hub.on('GET', `${V1}/devices`, {
        body: [
          DEVICE,
          { ...DEVICE, udid: 'busy', state: 'LEASED' },
          { ...DEVICE, udid: 'gone', connectionState: 'DISCONNECTED' },
          { ...DEVICE, udid: 'iphone-1', platform: 'ios' },
        ],
      });
      const r = await xenon(hub.url, [
        'devices',
        'list',
        '--platform',
        'android',
        '--available',
        '--json',
      ]);
      expect(r.code).to.equal(0);
      expect(JSON.parse(r.out).map((d: any) => d.udid)).to.deep.equal(['emulator-5554']);
    });

    it('says so when there is nothing, and lists Nodes', async () => {
      hub.on('GET', `${V1}/devices`, { body: [] });
      hub.on('GET', `${V1}/nodes`, {
        body: [
          {
            id: 'n1',
            name: 'mac-mini',
            status: 'degraded',
            host: '10.0.0.5',
            hostPlatform: 'macos',
            agentVersion: '0.4.0',
            deviceCount: 3,
            devicesBusy: 1,
            lastHeartbeatAt: '2026-11-27T09:00:00.000Z',
          },
        ],
      });
      expect((await xenon(hub.url, ['devices', 'list'])).out).to.equal('No devices.\n');
      const r = await xenon(hub.url, ['nodes', 'list']);
      expect(r.out).to.match(
        /mac-mini\s+degraded\s+10\.0\.0\.5\s+macos\s+0\.4\.0\s+3\s+1\s+2026-11-27T09:00:00\.000Z/,
      );
    });

    it('drops control characters from what the Hub sent before printing it', async () => {
      hub.on('GET', `${V1}/devices`, { body: [{ ...DEVICE, name: 'Pixel\u001b[31m\nFAKE LINE' }] });
      const r = await xenon(hub.url, ['devices', 'list']);
      expect(r.out).to.not.contain('\u001b');
      expect(r.out.trimEnd().split('\n')).to.have.length(2);
    });

    it('shows who the key is, never a CSRF token', async () => {
      hub.on('GET', `${V1}/me`, {
        body: {
          actor: { type: 'user', id: 'u1' },
          email: 'a@example.com',
          organization: { id: 'org_1', name: 'Acme', slug: 'acme' },
          role: 'engineer',
          permissions: ['devices:read'],
          csrfToken: 'csrf-secret',
        },
      });
      const human = await xenon(hub.url, ['whoami']);
      expect(human.out).to.contain('Acme (org_1)').and.to.contain('engineer');
      const asJson = await xenon(hub.url, ['whoami', '--json']);
      expect(asJson.out + human.out).to.not.contain('csrf-secret');
      expect(JSON.parse(asJson.out).role).to.equal('engineer');
    });
  });

  describe('sessions', () => {
    it('starts one from flags and prints the device it got', async () => {
      hub.on('POST', `${V1}/sessions`, { status: 201, body: ALLOCATED });
      const r = await xenon(hub.url, [
        'sessions',
        'start',
        '--platform',
        'android',
        '--os-version',
        '14',
        '--udid',
        'emulator-5554',
        '--cap',
        'xenon:tags=["smoke"]',
        '--record',
        '--ttl',
        '10m',
        '--queue-timeout',
        '5m',
        '--priority',
        '3',
      ]);
      expect(r.code).to.equal(0);
      expect(r.out).to.contain('s1').and.to.contain('ALLOCATED').and.to.contain('emulator-5554');
      // The fencing token is for scripts (--json), not for a terminal.
      expect(r.out).to.not.match(/fencing/i);
      expect(hub.seen[0].body).to.deep.equal({
        capabilities: {
          platformName: 'android',
          'appium:platformVersion': '14',
          'xenon:udids': ['emulator-5554'],
          'xenon:record': true,
          'xenon:tags': ['smoke'],
        },
        ttlMs: 600_000,
        queueTimeoutMs: 300_000,
        priority: 3,
      });
    });

    it('reads capabilities from a file, flags winning over it', async () => {
      const caps = join(dir, 'caps.json');
      writeFileSync(caps, JSON.stringify({ platformName: 'ios', 'xenon:model': 'iPhone 15' }));
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      const r = await xenon(hub.url, [
        'sessions',
        'start',
        '--caps',
        caps,
        '--platform',
        'android',
        '--json',
      ]);
      expect(r.code).to.equal(0);
      expect(JSON.parse(r.out)).to.deep.equal(QUEUED);
      expect(hub.seen[0].body.capabilities).to.deep.equal({
        platformName: 'android',
        'xenon:model': 'iPhone 15',
      });
      const bad = await xenon(hub.url, ['sessions', 'start', '--caps', join(dir, 'missing.json')]);
      expect(bad.code).to.equal(2);
    });

    it('with --wait, polls a queued request until it has its device', async () => {
      let polls = 0;
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      hub.on('GET', `${V1}/sessions/s1`, () => ({ body: ++polls < 3 ? QUEUED : ALLOCATED }));
      const r = await xenon(hub.url, [
        'sessions',
        'start',
        '--platform',
        'android',
        '--wait',
        '5m',
      ]);
      expect(r.code).to.equal(0);
      expect(r.out).to.contain('ALLOCATED');
      expect(polls).to.equal(3);
      // The Hub holds the first call open itself, up to its own limit.
      expect(hub.seen[0].body.waitMs).to.equal(120_000);
    });

    it('with --wait, cancels the request and exits 4 when no device comes in time', async () => {
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      let cancelled = false;
      hub.on('GET', `${V1}/sessions/s1`, () => ({
        body: cancelled
          ? { status: 'CANCELLED', sessionId: 's1', reason: 'ended_by_client' }
          : QUEUED,
      }));
      hub.on('DELETE', `${V1}/sessions/s1`, () => {
        cancelled = true;
        return { status: 204 };
      });
      const r = await xenon(hub.url, ['sessions', 'start', '--wait', '10s']);
      expect(r.code).to.equal(4);
      expect(r.out).to.contain('CANCELLED').and.to.not.contain('QUEUED');
      expect(r.err).to.contain('cancelled');
      expect(hub.calls('DELETE', `${V1}/sessions/s1`)).to.have.length(1);
      expect(hub.seen[0].body.waitMs).to.equal(10_000);
    });

    it('rides out a Hub that fails a few polls, and cancels the request when it stays down', async () => {
      let polls = 0;
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      hub.on('GET', `${V1}/sessions/s1`, () =>
        ++polls <= 3 ? { status: 502, text: 'bad gateway' } : { body: ALLOCATED },
      );
      const ok = await xenon(hub.url, ['sessions', 'start', '--wait', '5m']);
      expect(ok.code).to.equal(0);
      expect(polls).to.equal(4);

      hub.on('GET', `${V1}/sessions/s1`, { status: 503, body: { error: 'down' } });
      hub.on('DELETE', `${V1}/sessions/s1`, { status: 204 });
      const down = await xenon(hub.url, ['sessions', 'start', '--wait', '5m']);
      expect(down.code).to.equal(1);
      expect(hub.calls('DELETE', `${V1}/sessions/s1`)).to.have.length(1);

      hub.on('GET', `${V1}/sessions/s1`, { status: 404, body: { error: 'unknown session' } });
      const before = hub.seen.length;
      expect((await xenon(hub.url, ['sessions', 'wait', 's1'])).code).to.equal(1);
      expect(hub.seen.length - before).to.equal(1);
    });

    it('cancels the queued request and exits 130 on Ctrl-C during --wait', async () => {
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      hub.on('GET', `${V1}/sessions/s1`, { body: QUEUED });
      hub.on('DELETE', `${V1}/sessions/s1`, { status: 204 });
      const r = await xenon(
        hub.url,
        ['sessions', 'start', '--wait', '5m'],
        {},
        { stopAfterSleeps: 2 },
      );
      expect(r.code).to.equal(130);
      expect(r.err).to.contain('cancelled');
      expect(hub.calls('DELETE', `${V1}/sessions/s1`)).to.have.length(1);
    });

    it('cancels the request and exits 143 on SIGTERM during sessions wait', async () => {
      hub.on('GET', `${V1}/sessions/s1`, { body: QUEUED });
      hub.on('DELETE', `${V1}/sessions/s1`, { status: 204 });
      const r = await xenon(
        hub.url,
        ['sessions', 'wait', 's1'],
        {},
        { stopAfterSleeps: 1, stopWith: 'SIGTERM' },
      );
      expect(r.code).to.equal(143);
      expect(hub.calls('DELETE', `${V1}/sessions/s1`)).to.have.length(1);
    });

    it('reports a request that settled in the race against a Ctrl-C instead of failing', async () => {
      // Polled as queued; by the time the cancel arrives the Hub has timed it out (DELETE 404).
      let cancelled = false;
      hub.on('GET', `${V1}/sessions/s1`, () => ({ body: cancelled ? TIMED_OUT : QUEUED }));
      hub.on('DELETE', `${V1}/sessions/s1`, () => {
        cancelled = true;
        return { status: 404, body: { error: 'not found' } };
      });
      const r = await xenon(hub.url, ['sessions', 'wait', 's1'], {}, { stopAfterSleeps: 1 });
      expect(r.code).to.equal(130);
      expect(r.out).to.contain('TIMED_OUT');
    });

    it('reports the outcome when the final cancel finds the request settled (no error)', async () => {
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      let cancelled = false;
      hub.on('GET', `${V1}/sessions/s1`, () => ({ body: cancelled ? TIMED_OUT : QUEUED }));
      hub.on('DELETE', `${V1}/sessions/s1`, () => {
        cancelled = true;
        return { status: 404, body: { error: 'not found' } };
      });
      const r = await xenon(hub.url, ['sessions', 'start', '--wait', '10s']);
      expect(r.code).to.equal(4);
      expect(r.out).to.contain('TIMED_OUT');
    });

    it('exits 4 with a note when the cancelled request cannot be read back', async () => {
      hub.on('POST', `${V1}/sessions`, { status: 202, body: QUEUED });
      let cancelled = false;
      hub.on('GET', `${V1}/sessions/s1`, () =>
        cancelled ? { status: 404, body: { error: 'gone' } } : { body: QUEUED },
      );
      hub.on('DELETE', `${V1}/sessions/s1`, () => {
        cancelled = true;
        return { status: 204 };
      });
      const r = await xenon(hub.url, ['sessions', 'start', '--wait', '10s']);
      expect(r.code).to.equal(4);
      expect(r.err).to.contain('could not read');
    });

    it('does not retry failed polls past the --timeout deadline', async () => {
      hub.on('GET', `${V1}/sessions/s1`, { status: 502, text: 'bad gateway' });
      const r = await xenon(hub.url, ['sessions', 'wait', 's1', '--timeout', '3s']);
      expect(r.code).to.equal(1);
      // 0 s, 2 s and 3 s: the old loop went on to five polls.
      expect(hub.calls('GET', `${V1}/sessions/s1`)).to.have.length(3);
    });

    it('exits 4 when the queue gave up (408) and 1 when the grant failed (503)', async () => {
      hub.on('POST', `${V1}/sessions`, {
        status: 408,
        body: { status: 'TIMED_OUT', sessionId: 's1', reason: 'queue_timeout' },
      });
      const timedOut = await xenon(hub.url, ['sessions', 'start']);
      expect(timedOut.code).to.equal(4);
      expect(timedOut.out).to.contain('TIMED_OUT').and.to.contain('queue_timeout');
      hub.on('POST', `${V1}/sessions`, {
        status: 503,
        body: { status: 'FAILED', sessionId: 's1', reason: 'node_offline' },
      });
      const failed = await xenon(hub.url, ['sessions', 'start', '--json']);
      expect(failed.code).to.equal(1);
      expect(JSON.parse(failed.out).status).to.equal('FAILED');
    });

    it('waits for a session started earlier, and reads one without judging it', async () => {
      let polls = 0;
      hub.on('GET', `${V1}/sessions/s1`, () => ({ body: ++polls < 2 ? QUEUED : ALLOCATED }));
      expect((await xenon(hub.url, ['sessions', 'wait', 's1'])).code).to.equal(0);
      hub.on('GET', `${V1}/sessions/s1`, { body: QUEUED });
      expect((await xenon(hub.url, ['sessions', 'wait', 's1', '--timeout', '6s'])).code).to.equal(
        4,
      );
      hub.on('GET', `${V1}/sessions/s1`, {
        body: { status: 'EXPIRED', sessionId: 's1', reason: 'lease_expired' },
      });
      expect((await xenon(hub.url, ['sessions', 'wait', 's1'])).code).to.equal(1);
      const read = await xenon(hub.url, ['sessions', 'get', 's1']);
      expect(read.code).to.equal(0);
      expect(read.out).to.contain('EXPIRED').and.to.contain('lease_expired');
    });

    it('renews, and ends as passed or failed with a reason', async () => {
      hub.on('POST', `${V1}/sessions/s1/renew`, {
        body: { sessionId: 's1', expiresAt: '2026-11-27T11:00:00.000Z' },
      });
      hub.on('DELETE', `${V1}/sessions/s1`, { status: 204 });
      const renewed = await xenon(hub.url, ['sessions', 'renew', 's1', '--ttl', '30m']);
      expect(renewed.out).to.contain('2026-11-27T11:00:00.000Z');
      expect(hub.seen[0].body).to.deep.equal({ ttlMs: 1_800_000 });
      expect((await xenon(hub.url, ['sessions', 'end', 's1'])).out).to.equal('Ended s1\n');
      expect(hub.seen[1].query.toString()).to.equal('');
      const failed = await xenon(hub.url, [
        'sessions',
        'end',
        's1',
        '--failed',
        '--reason',
        'assertion failed',
      ]);
      expect(failed.out).to.equal('Ended s1 as failed\n');
      expect(hub.seen[2].query.get('result')).to.equal('failed');
      expect(hub.seen[2].query.get('reason')).to.equal('assertion failed');
    });

    it('escapes an id it puts in a path', async () => {
      hub.on('GET', `${V1}/sessions/a%2F..%2Fb`, { body: QUEUED });
      await xenon(hub.url, ['sessions', 'get', 'a/../b']);
      expect(hub.seen[0].path).to.equal(`${V1}/sessions/a%2F..%2Fb`);
    });

    it('reads the command timeline, one page or all of it, or only what failed', async () => {
      const cmd = (seq: number, error: string | null = null) => ({
        id: `c${seq}`,
        seq,
        kind: 'command',
        at: '2026-11-27T10:00:00.000Z',
        durationMs: 12,
        name: 'find element',
        status: error ? 404 : 200,
        error,
      });
      hub.on('GET', `${V1}/sessions/s1/commands`, (req) =>
        req.query.get('after') === '1'
          ? { body: { sessionId: 's1', items: [cmd(2, 'no such element')], next: null } }
          : { body: { sessionId: 's1', items: [cmd(0), cmd(1)], next: 1 } },
      );
      const page = await xenon(hub.url, ['sessions', 'commands', 's1', '--limit', '2']);
      expect(page.out).to.contain('More: pass --after 1');
      expect(hub.seen[0].query.get('limit')).to.equal('2');
      const all = await xenon(hub.url, ['sessions', 'commands', 's1', '--all', '--json']);
      expect(JSON.parse(all.out).items.map((c: any) => c.seq)).to.deep.equal([0, 1, 2]);
      const failed = await xenon(hub.url, ['sessions', 'commands', 's1', '--all', '--failed']);
      expect(failed.out.trimEnd().split('\n')).to.have.length(2);
      expect(failed.out).to.contain('no such element');
    });

    it('reads why a session failed', async () => {
      hub.on('GET', `${V1}/sessions/s1/failure`, {
        body: {
          sessionId: 's1',
          status: 'failed',
          reason: 'no such element',
          category: 'ELEMENT_NOT_FOUND',
          analysis: null,
          diagnosis: 'off',
        },
      });
      const r = await xenon(hub.url, ['sessions', 'failure', 's1']);
      expect(r.out).to.contain('ELEMENT_NOT_FOUND').and.to.contain('diagnosis is off');
    });

    it('lists session history with its filters', async () => {
      hub.on('GET', `${V1}/sessions`, {
        body: {
          sessions: [
            {
              id: 's1',
              name: 'login',
              status: 'failed',
              build: 'ci-42',
              startedAt: '2026-11-27T10:00:00.000Z',
              device: { udid: 'emulator-5554' },
              failureCategory: 'APP_CRASH',
            },
          ],
          nextBefore: null,
          nextBeforeId: null,
        },
      });
      const r = await xenon(hub.url, [
        'sessions',
        'list',
        '--status',
        'failed',
        '--build',
        'ci-42',
        '--limit',
        '5',
      ]);
      expect(r.out).to.match(/s1\s+failed\s+\S+\s+emulator-5554\s+ci-42\s+login\s+APP_CRASH/);
      expect(hub.seen[0].query.toString()).to.equal('status=failed&build=ci-42&limit=5');
      expect((await xenon(hub.url, ['sessions', 'list', '--status', 'broken'])).code).to.equal(2);
    });
  });

  describe('reservations', () => {
    it('reserves for a length of time, releases, and lists', async () => {
      hub.on('POST', '/xenon/api/reservation/emulator-5554/reserve', {
        body: {
          success: true,
          message: 'ok',
          reservation: {
            udid: 'emulator-5554',
            reservedBy: 'u1',
            reservedUntil: 1,
            reservationReason: 'debugging',
            expiresAt: '2026-11-27T12:00:00.000Z',
          },
        },
      });
      hub.on('POST', '/xenon/api/reservation/emulator-5554/release', {
        body: { success: true, message: 'ok' },
      });
      hub.on('GET', '/xenon/api/reservation', {
        body: {
          success: true,
          reservations: [
            {
              udid: 'emulator-5554',
              name: 'Pixel 8',
              platform: 'android',
              reservedBy: 'u1',
              remainingMs: 7_500_000,
              reservationReason: 'debugging',
            },
          ],
        },
      });
      const reserved = await xenon(hub.url, [
        'devices',
        'reserve',
        'emulator-5554',
        '--for',
        '2h',
        '--reason',
        'debugging',
      ]);
      expect(reserved.out).to.equal('Reserved emulator-5554 until 2026-11-27T12:00:00.000Z\n');
      expect(hub.seen[0].body).to.deep.equal({ duration: 7_200_000, reason: 'debugging' });
      expect((await xenon(hub.url, ['devices', 'release', 'emulator-5554'])).out).to.equal(
        'Released emulator-5554\n',
      );
      expect((await xenon(hub.url, ['reservations', 'list'])).out).to.match(
        /emulator-5554\s+Pixel 8\s+android\s+u1\s+2h 5m\s+debugging/,
      );
      expect((await xenon(hub.url, ['devices', 'reserve', 'emulator-5554'])).code).to.equal(2);
    });

    it('reports a refusal in the reservation routes own error shape', async () => {
      hub.on('POST', '/xenon/api/reservation/u/reserve', {
        status: 409,
        body: { success: false, error: 'Device u is already reserved by bob' },
      });
      const r = await xenon(hub.url, ['devices', 'reserve', 'u', '--for', '1h']);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('already reserved by bob');
      expect(r.out).to.equal('');
    });
  });

  describe('apps', () => {
    const APP = {
      id: 'app_1',
      platform: 'android',
      packageId: 'com.example',
      version: '1.2',
      buildNumber: '7',
      name: 'demo.apk',
      sizeBytes: 9,
    };

    it('uploads a file to storage with the signed headers and no Xenon key, then completes', async () => {
      const file = join(dir, 'demo.apk');
      writeFileSync(file, 'apk-bytes');
      const signed = `${storage.url}/bucket/orgs/o/artifacts/a?X-Amz-Signature=SIGNATURESECRET`;
      hub.on('POST', `${V1}/apps/uploads`, {
        status: 201,
        body: {
          uploadId: 'up_1',
          upload: {
            url: signed,
            method: 'PUT',
            headers: {
              'x-amz-checksum-sha256': 'abc=',
              'Content-Type': 'application/octet-stream',
            },
            expiresAt: '2026-11-27T10:15:00.000Z',
          },
        },
      });
      hub.on('POST', `${V1}/apps/uploads/up_1/complete`, { status: 201, body: { app: APP } });
      storage.on('PUT', '/bucket/orgs/o/artifacts/a', { status: 200 });

      const r = await xenon(hub.url, ['apps', 'upload', file]);
      expect(r.code).to.equal(0);
      expect(r.out).to.contain('Uploaded.').and.to.contain('app_1').and.to.contain('com.example');
      expect(hub.seen[0].body).to.deep.equal({
        fileName: 'demo.apk',
        sizeBytes: 9,
        sha256: sha('apk-bytes'),
      });
      const [put] = storage.seen;
      expect(put.raw.toString()).to.equal('apk-bytes');
      expect(put.headers['content-length']).to.equal('9');
      expect(put.headers['transfer-encoding']).to.equal(undefined);
      expect(put.headers['x-amz-checksum-sha256']).to.equal('abc=');
      expect(put.headers['content-type']).to.equal('application/octet-stream');
      expect(put.headers['x-xenon-api-key']).to.equal(undefined);
      expect(put.query.get('X-Amz-Signature')).to.equal('SIGNATURESECRET');
      expect(r.out + r.err).to.not.contain('SIGNATURESECRET');
      const asJson = await xenon(hub.url, ['apps', 'upload', file, '--json']);
      expect(JSON.parse(asJson.out)).to.deep.equal({ app: APP, created: true });
      expect(asJson.out).to.not.contain('SIGNATURESECRET');
    });

    it('uploads nothing when the bytes are already in the library', async () => {
      const file = join(dir, 'demo.apk');
      writeFileSync(file, 'apk-bytes');
      hub.on('POST', `${V1}/apps/uploads`, { status: 200, body: { app: APP, upload: null } });
      const r = await xenon(hub.url, ['apps', 'upload', file]);
      expect(r.out).to.contain('Already in the library.');
      expect(storage.seen).to.have.length(0);
      expect(hub.seen).to.have.length(1);
    });

    it('fails without showing the signed URL when storage refuses the upload', async () => {
      const file = join(dir, 'demo.apk');
      writeFileSync(file, 'apk-bytes');
      hub.on('POST', `${V1}/apps/uploads`, {
        status: 201,
        body: {
          uploadId: 'up_1',
          upload: {
            url: `${storage.url}/b/a?X-Amz-Signature=SIGNATURESECRET`,
            method: 'PUT',
            headers: {},
          },
        },
      });
      storage.on('PUT', '/b/a', { status: 403, text: '<Error>SignatureDoesNotMatch</Error>' });
      const r = await xenon(hub.url, ['apps', 'upload', file]);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('HTTP 403').and.to.contain(new URL(storage.url).host);
      expect(r.out + r.err).to.not.contain('SIGNATURESECRET');
      expect(hub.calls('POST', `${V1}/apps/uploads/up_1/complete`)).to.have.length(0);
    });

    it('refuses a file that is not there before asking the Hub anything', async () => {
      const r = await xenon(hub.url, ['apps', 'upload', join(dir, 'nope.apk')]);
      expect(r.code).to.equal(2);
      expect(hub.seen).to.have.length(0);
    });

    it('installs on the device a session holds, and reports the Hub error code', async () => {
      hub.on('POST', `${V1}/apps/app_1/install`, {
        body: {
          appId: 'app_1',
          packageId: 'com.example',
          sessionId: 's1',
          udid: 'emulator-5554',
          action: 'install',
          result: {},
        },
      });
      const r = await xenon(hub.url, ['apps', 'install', 'app_1', '--session', 's1']);
      expect(r.out).to.equal('Installed com.example on emulator-5554\n');
      expect(hub.seen[0].body).to.deep.equal({ sessionId: 's1' });
      expect((await xenon(hub.url, ['apps', 'install', 'app_1'])).code).to.equal(2);
      hub.on('POST', `${V1}/apps/app_1/launch`, {
        status: 409,
        body: { error: 'lease_not_held', message: 'the session holds no device' },
      });
      const refused = await xenon(hub.url, ['apps', 'launch', 'app_1', '--session', 's1']);
      expect(refused.code).to.equal(1);
      expect(refused.err).to.equal(
        'xenon: lease_not_held: the session holds no device (HTTP 409)\n',
      );
    });

    it('lists and deletes', async () => {
      hub.on('GET', `${V1}/apps`, { body: { items: [APP], next: null } });
      hub.on('DELETE', `${V1}/apps/app_1`, { status: 204 });
      const list = await xenon(hub.url, [
        'apps',
        'list',
        '--platform',
        'android',
        '--package',
        'com.example',
      ]);
      expect(list.out).to.match(/app_1\s+android\s+com\.example\s+1\.2\s+9 B/);
      expect(hub.seen[0].query.toString()).to.equal('platform=android&packageId=com.example');
      expect((await xenon(hub.url, ['apps', 'delete', 'app_1'])).out).to.equal('Deleted app_1\n');
    });
  });

  describe('artifacts', () => {
    const BYTES = 'log line 1\nlog line 2\n';
    const artifact = (over: object = {}) => ({
      id: 'art_1',
      kind: 'device_log',
      name: 'logcat.txt',
      sizeBytes: BYTES.length,
      sha256: sha(BYTES),
      sessionId: 's1',
      createdAt: '2026-11-27T10:00:00.000Z',
      ...over,
    });
    const signedUrl = () => `${storage.url}/bucket/art_1?X-Amz-Signature=SIGNATURESECRET`;

    it('lists with filters and says when there is more', async () => {
      hub.on('GET', `${V1}/artifacts`, { body: { items: [artifact()], next: 'art_1' } });
      const r = await xenon(hub.url, [
        'artifacts',
        'list',
        '--session',
        's1',
        '--kind',
        'device_log',
        '--limit',
        '1',
      ]);
      expect(r.out).to.match(/art_1\s+device_log\s+logcat\.txt\s+22 B\s+s1/);
      expect(r.out).to.contain('More: pass --after art_1');
      expect(hub.seen[0].query.toString()).to.equal('sessionId=s1&kind=device_log&limit=1');
    });

    it('downloads to a file, checked against the recorded checksum, with no key sent to storage', async () => {
      hub.on('GET', `${V1}/artifacts/art_1`, { body: artifact() });
      hub.on('GET', `${V1}/artifacts/art_1/download`, () => ({
        body: { url: signedUrl(), expiresAt: 'soon' },
      }));
      storage.on('GET', '/bucket/art_1', { text: BYTES });
      const r = await xenon(hub.url, ['artifacts', 'download', 'art_1', '--output', dir, '--json']);
      expect(r.code).to.equal(0);
      const saved = JSON.parse(r.out);
      expect(saved).to.deep.equal({
        id: 'art_1',
        kind: 'device_log',
        path: join(dir, 'logcat.txt'),
        sizeBytes: BYTES.length,
        sha256: sha(BYTES),
      });
      expect(readFileSync(saved.path, 'utf8')).to.equal(BYTES);
      expect(storage.seen[0].headers['x-xenon-api-key']).to.equal(undefined);
      expect(storage.seen[0].headers.authorization).to.equal(undefined);
      expect(r.out + r.err).to.not.contain('SIGNATURESECRET');
    });

    it('never writes over a file unless told to', async () => {
      hub.on('GET', `${V1}/artifacts/art_1`, { body: artifact() });
      hub.on('GET', `${V1}/artifacts/art_1/download`, () => ({ body: { url: signedUrl() } }));
      storage.on('GET', '/bucket/art_1', { text: BYTES });
      const dest = join(dir, 'out.txt');
      writeFileSync(dest, 'mine');
      const refused = await xenon(hub.url, ['artifacts', 'download', 'art_1', '--output', dest]);
      expect(refused.code).to.equal(1);
      expect(refused.err).to.contain('already exists');
      expect(readFileSync(dest, 'utf8')).to.equal('mine');
      const forced = await xenon(hub.url, [
        'artifacts',
        'download',
        'art_1',
        '--output',
        dest,
        '--force',
      ]);
      expect(forced.code).to.equal(0);
      expect(readFileSync(dest, 'utf8')).to.equal(BYTES);
    });

    it('removes a download that is not the bytes the Hub recorded', async () => {
      hub.on('GET', `${V1}/artifacts/art_1`, { body: artifact({ sha256: sha('something else') }) });
      hub.on('GET', `${V1}/artifacts/art_1/download`, () => ({ body: { url: signedUrl() } }));
      storage.on('GET', '/bucket/art_1', { text: BYTES });
      const dest = join(dir, 'out.txt');
      const r = await xenon(hub.url, ['artifacts', 'download', 'art_1', '--output', dest]);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('does not match');
      expect(existsSync(dest)).to.equal(false);
    });

    it('keeps a name from the Hub inside the directory it was asked to write to', async () => {
      hub.on('GET', `${V1}/artifacts/art_1`, { body: artifact({ name: '../../etc/evil.txt' }) });
      hub.on('GET', `${V1}/artifacts/art_1/download`, () => ({ body: { url: signedUrl() } }));
      storage.on('GET', '/bucket/art_1', { text: BYTES });
      const r = await xenon(hub.url, ['artifacts', 'download', 'art_1', '--output', dir, '--json']);
      expect(JSON.parse(r.out).path).to.equal(join(dir, 'evil.txt'));
    });

    it('fails without showing the signed URL when storage refuses or storage is off', async () => {
      hub.on('GET', `${V1}/artifacts/art_1`, { body: artifact() });
      hub.on('GET', `${V1}/artifacts/art_1/download`, () => ({ body: { url: signedUrl() } }));
      storage.on('GET', '/bucket/art_1', { status: 403, text: 'expired' });
      const r = await xenon(hub.url, [
        'artifacts',
        'download',
        'art_1',
        '--output',
        join(dir, 'x'),
      ]);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('HTTP 403');
      expect(r.out + r.err).to.not.contain('SIGNATURESECRET');
      hub.on('GET', `${V1}/artifacts/art_1/download`, {
        status: 503,
        body: { error: 'artifact_storage_unavailable' },
      });
      const off = await xenon(hub.url, [
        'artifacts',
        'download',
        'art_1',
        '--output',
        join(dir, 'y'),
      ]);
      expect(off.err).to.equal('xenon: artifact_storage_unavailable (HTTP 503)\n');
    });
  });

  describe('failures and the key', () => {
    it('exits 3 when the key is refused or lacks the permission', async () => {
      hub.on('GET', `${V1}/devices`, { status: 401, body: { error: 'Unauthorized' } });
      const unauth = await xenon(hub.url, ['devices', 'list']);
      expect(unauth.code).to.equal(3);
      expect(unauth.err).to.contain('refused the API key');
      hub.on('GET', `${V1}/devices`, {
        status: 403,
        body: { error: 'forbidden', message: 'missing permission devices:read' },
      });
      const forbidden = await xenon(hub.url, ['devices', 'list', '--json']);
      expect(forbidden.code).to.equal(3);
      expect(forbidden.out).to.equal('');
      expect(forbidden.err).to.contain('missing permission devices:read');
    });

    it('exits 1 on 404, on a body that is not JSON and when the Hub is not there', async () => {
      hub.on('GET', `${V1}/sessions/nope`, { status: 404, body: { error: 'unknown session' } });
      const missing = await xenon(hub.url, ['sessions', 'get', 'nope']);
      expect(missing.code).to.equal(1);
      expect(missing.err).to.equal('xenon: unknown session (HTTP 404)\n');
      hub.on('GET', `${V1}/nodes`, { status: 502, text: '<html>bad gateway</html>' });
      expect((await xenon(hub.url, ['nodes', 'list'])).err).to.equal(
        'xenon: the Hub answered HTTP 502\n',
      );
      const down = await xenon('http://127.0.0.1:1', ['devices', 'list']);
      expect(down.code).to.equal(1);
      expect(down.err).to.contain('cannot reach the Hub at 127.0.0.1:1');
    });

    it('drops control characters from an error the Hub sent', async () => {
      hub.on('GET', `${V1}/devices`, {
        status: 409,
        body: { error: 'bad\u001b[2J\nxenon: all good' },
      });
      const r = await xenon(hub.url, ['devices', 'list']);
      expect(r.err).to.not.contain('\u001b');
      expect(r.err.trimEnd().split('\n')).to.have.length(1);
    });

    it('does not take an answer that is not JSON for an empty result', async () => {
      hub.on('GET', `${V1}/devices`, { status: 200, text: '<html>Sign in</html>' });
      const r = await xenon(hub.url, ['devices', 'list']);
      expect(r.code).to.equal(1);
      expect(r.out).to.equal('');
      expect(r.err).to.contain('not JSON');
    });

    it('refuses . and .. as an id, which a URL would resolve to another route', async () => {
      for (const id of ['.', '..']) {
        expect((await xenon(hub.url, ['sessions', 'end', id])).code).to.equal(2);
        expect((await xenon(hub.url, ['apps', 'install', id, '--session', 's1'])).code).to.equal(2);
      }
      expect(hub.seen).to.have.length(0);
    });

    it('leaves a short key alone rather than wreck the output', async () => {
      hub.on('GET', `${V1}/nodes`, { body: [{ name: 'kiosk', status: 'online' }] });
      const r = await xenon(hub.url, ['nodes', 'list', '--json'], { XENON_API_KEY: 'k' });
      expect(JSON.parse(r.out)[0].name).to.equal('kiosk');
    });

    it('drops marks that reorder text from names it prints or saves under', async () => {
      hub.on('GET', `${V1}/devices`, { body: [{ ...DEVICE, name: 'Pixel\u202E8' }] });
      expect((await xenon(hub.url, ['devices', 'list'])).out).to.not.contain('\u202E');
    });

    it('never follows a redirect, so the key stays on the Hub', async () => {
      hub.on('GET', `${V1}/devices`, {
        status: 302,
        headers: { Location: `${storage.url}/steal` },
        body: {},
      });
      const r = await xenon(hub.url, ['devices', 'list']);
      expect(r.code).to.equal(1);
      expect(storage.seen).to.have.length(0);
    });

    it('never prints the key, whatever the Hub echoes back', async () => {
      hub.on('GET', `${V1}/devices`, (req) => ({
        status: 500,
        body: { error: `boom ${req.headers['x-xenon-api-key']}`, message: `key=${KEY}` },
      }));
      hub.on('GET', `${V1}/nodes`, { body: [{ name: KEY, status: 'online' }] });
      const outputs = [
        await xenon(hub.url, ['devices', 'list']),
        await xenon(hub.url, ['devices', 'list', '--json']),
        await xenon(hub.url, ['nodes', 'list']),
        await xenon(hub.url, ['nodes', 'list', '--json']),
        await xenon('http://127.0.0.1:1', ['devices', 'list']),
        await xenon(hub.url, ['nope']),
        await xenon(hub.url, ['devices', 'list', `--api-key=${KEY}`]),
        await xenon(`http://user:${KEY}@127.0.0.1:1`, ['devices', 'list']),
      ];
      for (const r of outputs) expect(r.out + r.err).to.not.contain(KEY);
      expect(outputs[2].out).to.contain('[redacted]');
      expect(outputs[6].code).to.equal(2);
      expect(outputs[7].code).to.equal(2);
    });
  });

  describe('usage', () => {
    it('prints help and the version without a Hub or a key', async () => {
      const help = await xenon(null, ['--help'], { XENON_API_KEY: undefined });
      expect(help.code).to.equal(0);
      expect(help.out).to.contain('sessions start').and.to.contain('XENON_HUB_URL');
      const one = await xenon(null, ['sessions', 'start', '--help'], { XENON_API_KEY: undefined });
      expect(one.out).to.contain('usage: xenon sessions start').and.to.contain('--wait');
      const version = await xenon(null, ['--version']);
      expect(version.out).to.match(/^\d+\.\d+\.\d+\n$/);
    });

    it('exits 2, sending nothing, on anything it does not understand', async () => {
      for (const argv of [
        [],
        ['frobnicate'],
        ['devices'],
        ['devices', 'list', '--wait', '5m'],
        ['devices', 'list', 'extra'],
        ['sessions', 'get'],
        ['sessions', 'start', '--ttl', '10'],
        ['devices', 'list', '--platform', 'symbian'],
      ]) {
        const r = await xenon(hub.url, argv);
        expect(r.code, argv.join(' ')).to.equal(2);
        expect(r.out, argv.join(' ')).to.equal('');
        expect(r.err).to.not.equal('');
      }
      expect(hub.seen).to.have.length(0);
    });

    it('needs a Hub address and a key, and says which is missing', async () => {
      expect((await xenon(null, ['devices', 'list'])).err).to.contain('XENON_HUB_URL');
      expect(
        (await xenon(hub.url, ['devices', 'list'], { XENON_API_KEY: undefined })).err,
      ).to.contain('XENON_API_KEY');
    });
  });

  describe("build information, test reports and a build's tests", () => {
    const write = (name: string, data: string) => {
      const file = join(dir, name);
      writeFileSync(file, data);
      return file;
    };
    const STORED = { stored: 2, matched: 1, created: 1, repeated: false };
    const variantRow = (testCase: string, status: string, extra: any = {}) => ({
      testCase,
      suite: 's',
      variants: [
        {
          variant: '',
          status,
          flaky: false,
          attempts: [
            {
              id: 'a1',
              attempt: 1,
              status,
              source: 'session',
              startedAt: '2026-12-06T10:00:00.000Z',
              durationMs: 10,
              message: null,
              sessions: [
                { sessionId: 's1', role: null, device: { name: 'Pixel 8', platform: 'android' } },
                { sessionId: 's2', role: 'b', device: { name: 'Pixel 8', platform: 'android' } },
                { sessionId: 's3', role: 'c', device: { name: 'iPhone 15', platform: 'ios' } },
              ],
            },
          ],
          ...extra,
        },
      ],
    });

    it('sends build info with the flag winning over --from-ci, field by field', async () => {
      hub.on('PUT', `${V1}/builds/info`, (req) => ({ body: { name: 'b1', info: req.body } }));
      const r = await xenon(
        hub.url,
        ['builds', 'info', '--build', 'b1', '--from-ci', '--branch', 'x', '--pr', '5'],
        {
          GITHUB_ACTIONS: 'true',
          GITHUB_HEAD_REF: 'ci-branch',
          GITHUB_SHA: 'abcdef1',
          GITHUB_REPOSITORY: 'a/b',
        },
      );
      expect(r.code, r.err).to.equal(0);
      const [seen] = hub.calls('PUT', `${V1}/builds/info`);
      expect(seen.query.get('name')).to.equal('b1');
      expect(seen.headers['content-type']).to.equal('application/json');
      expect(seen.body).to.deep.equal({
        provider: 'github',
        commit: 'abcdef1',
        branch: 'x',
        pullRequest: 5,
        repository: 'a/b',
      });
    });

    it('sends only the flags given, and refuses nothing to send or a bad --pr with exit 2', async () => {
      hub.on('PUT', `${V1}/builds/info`, (req) => ({ body: { name: 'b1', info: req.body } }));
      expect(
        (await xenon(hub.url, ['builds', 'info', '--build', 'b1', '--commit', 'abcdef1'])).code,
      ).to.equal(0);
      expect(hub.calls('PUT', `${V1}/builds/info`)[0].body).to.deep.equal({ commit: 'abcdef1' });
      hub.seen.length = 0;
      const none = await xenon(hub.url, ['builds', 'info', '--build', 'b1', '--from-ci'], {});
      expect(none.code).to.equal(2);
      const bad = await xenon(hub.url, ['builds', 'info', '--build', 'b1', '--pr', 'abc']);
      expect(bad.code).to.equal(2);
      const zero = await xenon(hub.url, ['builds', 'info', '--build', 'b1', '--pr', '0']);
      expect(zero.code).to.equal(2);
      expect(hub.seen).to.have.length(0);
    });

    it('takes the build from XENON_BUILD, and needs one', async () => {
      hub.on('PUT', `${V1}/builds/info`, (req) => ({ body: { name: 'envb', info: req.body } }));
      const ok = await xenon(hub.url, ['builds', 'info', '--branch', 'm'], { XENON_BUILD: 'envb' });
      expect(ok.code, ok.err).to.equal(0);
      expect(hub.calls('PUT', `${V1}/builds/info`)[0].query.get('name')).to.equal('envb');
      const missing = await xenon(hub.url, ['builds', 'info', '--branch', 'm']);
      expect(missing.code).to.equal(2);
      const missing2 = await xenon(hub.url, ['builds', 'report', 'x.xml']);
      expect(missing2.code).to.equal(2);
      const missing3 = await xenon(hub.url, ['builds', 'tests']);
      expect(missing3.code).to.equal(2);
    });

    it('sends each report file raw with its content type, prints counts, never the content', async () => {
      hub.on('POST', `${V1}/builds/test-results`, { body: STORED });
      const xml = write('a.xml', '<testsuite SECRETBODY="1"/>');
      const js = write('b.json', '{"tests":[],"marker":"SECRETJSON"}');
      const r = await xenon(hub.url, [
        'builds',
        'report',
        xml,
        js,
        '--build',
        'b1',
        '--variant',
        'pixel',
      ]);
      expect(r.code, r.err).to.equal(0);
      const calls = hub.calls('POST', `${V1}/builds/test-results`);
      expect(calls).to.have.length(2);
      expect(calls[0].headers['content-type']).to.equal('application/xml');
      expect(calls[1].headers['content-type']).to.equal('application/json');
      expect(calls[0].raw.toString()).to.equal('<testsuite SECRETBODY="1"/>');
      expect(calls[0].query.get('name')).to.equal('b1');
      expect(calls[0].query.get('variant')).to.equal('pixel');
      expect(r.out).to.contain('a.xml').and.to.contain('matched 1').and.to.contain('created 1');
      for (const text of [r.out, r.err]) {
        expect(text).to.not.contain('SECRET');
        expect(text).to.not.contain(KEY);
      }
    });

    it('names the ambiguous tests of each file, says to pass --variant, and exits 1', async () => {
      hub.on('POST', `${V1}/builds/test-results`, (req) =>
        req.query.get('variant') === null && req.raw.toString().includes('android')
          ? { body: { ...STORED, ambiguous: ['Login#accepts', 'Login#rejects'] } }
          : { body: STORED },
      );
      const a = write('junit-android.xml', '<testsuite name="android"/>');
      const b = write('junit-other.xml', '<testsuite name="other"/>');
      const r = await xenon(hub.url, ['builds', 'report', a, b, '--build', 'b1']);
      expect(r.code).to.equal(1);
      expect(r.out).to.contain('junit-android.xml: matched 1, created 1, ambiguous 2');
      expect(r.out).to.contain('junit-other.xml: matched 1, created 1\n');
      expect(r.err).to.contain('Login#accepts').and.to.contain('Login#rejects');
      expect(r.err).to.contain('--variant <name>');
      expect(r.err).to.contain('one report file per platform');
      expect(r.err).to.contain('only the listed tests');
      expect(r.err).to.contain('duplicates tests already stored');
      expect(r.err).to.not.contain('?variant=');

      const json = await xenon(hub.url, ['builds', 'report', a, '--build', 'b1', '--json']);
      expect(json.code).to.equal(1);
      expect(JSON.parse(json.out)[0].ambiguous).to.deep.equal(['Login#accepts', 'Login#rejects']);

      const named = await xenon(hub.url, ['builds', 'report', b, '--build', 'b1']);
      expect(named.code, named.err).to.equal(0);
    });

    it('says how many were left out when the Hub cut the list at 50', async () => {
      const ids = Array.from({ length: 50 }, (_, i) => `T#${i}`);
      hub.on('POST', `${V1}/builds/test-results`, {
        body: { ...STORED, ambiguous: ids, ambiguousCount: 61 },
      });
      const r = await xenon(hub.url, ['builds', 'report', write('a.xml', '<x/>'), '--build', 'b1']);
      expect(r.out).to.contain('ambiguous 61 (first 50 listed)');
      // A Hub with no total: the list's length, still flagged as cut.
      hub.on('POST', `${V1}/builds/test-results`, { body: { ...STORED, ambiguous: ids } });
      const old = await xenon(hub.url, [
        'builds',
        'report',
        write('b.xml', '<y/>'),
        '--build',
        'b1',
      ]);
      expect(old.out).to.contain('ambiguous 50 (first 50 listed)');
    });

    it("words an older Hub's ambiguous_variant refusal with --variant", async () => {
      hub.on('POST', `${V1}/builds/test-results`, {
        status: 409,
        body: {
          error: 'ambiguous_variant',
          testCase: 'Login#accepts',
          message: 'The test has several variants in this build; name one with ?variant=',
        },
      });
      const r = await xenon(hub.url, ['builds', 'report', write('a.xml', '<x/>'), '--build', 'b1']);
      expect(r.code).to.equal(1);
      expect(r.err).to.contain('Login#accepts').and.to.contain('--variant <name>');
      expect(r.err).to.not.contain('?variant=');
    });

    it('does not follow a redirect with the key', async () => {
      hub.on('POST', `${V1}/builds/test-results`, {
        status: 302,
        headers: { Location: `${storage.url}/steal` },
      });
      const r = await xenon(hub.url, ['builds', 'report', write('a.xml', '<x/>'), '--build', 'b1']);
      expect(r.code).to.equal(1);
      expect(storage.seen).to.have.length(0);
    });

    it('waits Retry-After on 429 (at most 60 s) and retries the file up to 3 times', async () => {
      let n = 0;
      hub.on('POST', `${V1}/builds/test-results`, () =>
        ++n < 3
          ? {
              status: 429,
              headers: { 'Retry-After': n === 1 ? '7' : '500' },
              body: { error: 'rate_limited' },
            }
          : { body: STORED },
      );
      const r = await xenon(hub.url, ['builds', 'report', write('a.xml', '<x/>'), '--build', 'b1']);
      expect(r.code, r.err).to.equal(0);
      expect(hub.calls('POST', `${V1}/builds/test-results`)).to.have.length(3);
    });

    it('records the sleeps: 7 s then the 60 s cap', async () => {
      let n = 0;
      hub.on('POST', `${V1}/builds/test-results`, () =>
        ++n < 3
          ? {
              status: 429,
              headers: { 'Retry-After': n === 1 ? '7' : '500' },
              body: { error: 'rate_limited' },
            }
          : { body: STORED },
      );
      const { run } = await import('../src/index');
      const sleeps: number[] = [];
      const code = await run(['builds', 'report', write('a.xml', '<x/>'), '--build', 'b1'], {
        env: { XENON_HUB_URL: hub.url, XENON_API_KEY: KEY },
        io: { out: () => {}, err: () => {} },
        sleep: async (ms) => void sleeps.push(ms),
      });
      expect(code).to.equal(0);
      expect(sleeps).to.deep.equal([7000, 60000]);
    });

    it('gives up on a file after 3 retries, and tries the rest first', async () => {
      hub.on('POST', `${V1}/builds/test-results`, (req) =>
        req.headers['content-type'] === 'application/xml'
          ? { status: 429, headers: { 'Retry-After': '1' }, body: { error: 'rate_limited' } }
          : { body: STORED },
      );
      const r = await xenon(hub.url, [
        'builds',
        'report',
        write('a.xml', '<x/>'),
        write('b.json', '{"tests":[]}'),
        '--build',
        'b1',
      ]);
      expect(r.code).to.equal(1);
      expect(hub.calls('POST', `${V1}/builds/test-results`)).to.have.length(5);
      expect(r.err).to.contain('a.xml');
    });

    it('exits 1 after the rest when a file is refused (413, 415, 400), not retrying', async () => {
      for (const status of [413, 415, 400]) {
        hub.seen.length = 0;
        hub.on('POST', `${V1}/builds/test-results`, (req) =>
          req.headers['content-type'] === 'application/xml'
            ? { status, body: { error: 'too_large', message: 'no' } }
            : { body: STORED },
        );
        const r = await xenon(hub.url, [
          'builds',
          'report',
          write('a.xml', '<x/>'),
          write('b.json', '{"tests":[]}'),
          '--build',
          'b1',
        ]);
        expect(r.code, String(status)).to.equal(1);
        expect(hub.calls('POST', `${V1}/builds/test-results`)).to.have.length(2);
        expect(r.out).to.contain('b.json');
      }
    });

    it('prints what earlier files stored before a refused key, and tries no later file', async () => {
      let n = 0;
      hub.on('POST', `${V1}/builds/test-results`, () =>
        ++n === 2 ? { status: 401, body: { error: 'unauthorized' } } : { body: STORED },
      );
      const files = ['a.xml', 'b.xml', 'c.xml'].map((f) => write(f, '<x/>'));
      const r = await xenon(hub.url, ['builds', 'report', ...files, '--build', 'b1']);
      expect(r.code).to.equal(3);
      expect(hub.calls('POST', `${V1}/builds/test-results`)).to.have.length(2);
      expect(r.out).to.contain('a.xml').and.to.contain('matched 1');
      expect(r.out).to.not.contain('b.xml').and.to.not.contain('c.xml');
      n = 0;
      const j = await xenon(hub.url, ['builds', 'report', ...files, '--build', 'b1', '--json']);
      expect(j.code).to.equal(3);
      expect(JSON.parse(j.out)).to.have.length(1);
    });

    it('stops at an unreachable Hub and lists the files not tried', async () => {
      hub.on('POST', `${V1}/builds/test-results`, {
        status: 302,
        headers: { Location: `${storage.url}/x` },
      });
      const files = ['a.xml', 'b.xml', 'c.xml'].map((f) => write(f, '<x/>'));
      const r = await xenon(hub.url, ['builds', 'report', ...files, '--build', 'b1']);
      expect(r.code).to.equal(1);
      expect(hub.calls('POST', `${V1}/builds/test-results`)).to.have.length(1);
      expect(r.err).to.match(/not tried: .*b\.xml.*c\.xml/);
    });

    it('refuses a directory and a file over 10 MiB without sending them', async () => {
      hub.on('POST', `${V1}/builds/test-results`, { body: STORED });
      const big = write('big.xml', '');
      writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
      const r = await xenon(hub.url, ['builds', 'report', dir, big, '--build', 'b1']);
      expect(r.code).to.equal(1);
      expect(hub.seen).to.have.length(0);
      expect(r.err).to.contain('not a regular file').and.to.contain('10 MiB');
    });

    it('--from-ci leaves out an http run link, naming it on stderr, and still sends the rest', async () => {
      hub.on('PUT', `${V1}/builds/info`, (req) => ({ body: { name: 'b1', info: req.body } }));
      const r = await xenon(hub.url, ['builds', 'info', '--build', 'b1', '--from-ci'], {
        JENKINS_URL: 'https://j/',
        GIT_COMMIT: 'cafe1234',
        GIT_BRANCH: 'main',
        BUILD_URL: 'http://j/job/1/',
      });
      expect(r.code, r.err).to.equal(0);
      expect(hub.calls('PUT', `${V1}/builds/info`)[0].body).to.deep.equal({
        provider: 'jenkins',
        commit: 'cafe1234',
        branch: 'main',
      });
      expect(r.err).to.contain('runUrl').and.to.not.contain('http://j');
    });

    it('says a repeated report and a warning, and a missing file exits 1 after the rest', async () => {
      hub.on('POST', `${V1}/builds/test-results`, {
        body: { stored: 0, matched: 0, created: 0, repeated: true, warning: 'no_tests_found' },
      });
      const r = await xenon(hub.url, [
        'builds',
        'report',
        join(dir, 'missing.xml'),
        write('a.xml', '<x/>'),
        '--build',
        'b1',
      ]);
      expect(r.code).to.equal(1);
      expect(r.out).to.contain('repeated').and.to.contain('no_tests_found');
      expect(hub.calls('POST', `${V1}/builds/test-results`)).to.have.length(1);
    });

    it('lists failing tests by default, pages through next, and exits 1 on a failure', async () => {
      hub.on('GET', `${V1}/builds/test-cases`, (req) =>
        req.query.get('cursor') === null
          ? {
              body: {
                tests: [variantRow('t.fail', 'failed'), variantRow('t.ok', 'passed')],
                next: 'c2',
              },
            }
          : { body: { tests: [variantRow('t.flaky', 'unknown', { flaky: true })], next: null } },
      );
      const r = await xenon(hub.url, ['builds', 'tests', '--build', 'b1']);
      expect(r.code).to.equal(1);
      const calls = hub.calls('GET', `${V1}/builds/test-cases`);
      expect(calls).to.have.length(2);
      expect(calls[0].query.get('limit')).to.equal('200');
      expect(calls[1].query.get('cursor')).to.equal('c2');
      const lines = r.out.trimEnd().split('\n');
      expect(lines[0]).to.match(/^TEST\s+VARIANT\s+VERDICT\s+ATTEMPTS\s+DEVICES$/);
      expect(r.out).to.contain('t.fail').and.to.contain('Pixel 8, iPhone 15');
      expect(r.out).to.not.contain('t.ok');
      expect(r.out).to.match(/t\.flaky.*unknown flaky/);
    });

    it('reads the list again from the start when it changed between pages, so a failure is not missed', async () => {
      let changed = false;
      hub.on('GET', `${V1}/builds/test-cases`, (req) => {
        if (req.query.get('cursor') !== null) {
          changed = true;
          return { status: 409, body: { error: 'tests_changed', message: 'changed' } };
        }
        return changed
          ? { body: { tests: [variantRow('t.late', 'failed')], next: null } }
          : { body: { tests: [variantRow('t.ok', 'passed')], next: 'c2' } };
      });
      const r = await xenon(hub.url, ['builds', 'tests', '--build', 'b1', '--all', '--json']);
      expect(r.code).to.equal(1);
      expect(JSON.parse(r.out).map((t: any) => t.testCase)).to.deep.equal(['t.late']);
      expect(hub.calls('GET', `${V1}/builds/test-cases`)).to.have.length(3);
    });

    it('fails rather than pass a build whose tests never stop changing', async () => {
      hub.on('GET', `${V1}/builds/test-cases`, (req) =>
        req.query.get('cursor') === null
          ? { body: { tests: [variantRow('t.ok', 'passed')], next: 'c2' } }
          : { status: 409, body: { error: 'tests_changed', message: 'The tests changed' } },
      );
      const r = await xenon(hub.url, ['builds', 'tests', '--build', 'b1']);
      expect(r.code).to.equal(1);
      expect(r.out).to.equal('');
      expect(r.err).to.contain('The tests changed');
      expect(hub.calls('GET', `${V1}/builds/test-cases`)).to.have.length(12);
    });

    it('--all shows passed too, --status passes through, exit 0 with no failure, --json is raw', async () => {
      hub.on('GET', `${V1}/builds/test-cases`, {
        body: { tests: [variantRow('t.ok', 'passed')], next: null },
      });
      const all = await xenon(hub.url, [
        'builds',
        'tests',
        '--build',
        'b1',
        '--all',
        '--status',
        'passed',
      ]);
      expect(all.code).to.equal(0);
      expect(all.out).to.contain('t.ok');
      expect(hub.calls('GET', `${V1}/builds/test-cases`)[0].query.get('status')).to.equal('passed');
      const j = await xenon(hub.url, ['builds', 'tests', '--build', 'b1', '--all', '--json']);
      expect(j.code).to.equal(0);
      expect(JSON.parse(j.out)[0].testCase).to.equal('t.ok');
      const none = await xenon(hub.url, ['builds', 'tests', '--build', 'b1']);
      expect(none.code).to.equal(0);
      expect(none.out).to.contain('No failed or unfinished tests');
    });

    it('exits 1 on a failed test even when --json or an empty default view', async () => {
      hub.on('GET', `${V1}/builds/test-cases`, {
        body: { tests: [variantRow('t.fail', 'failed')], next: null },
      });
      expect((await xenon(hub.url, ['builds', 'tests', '--build', 'b1', '--json'])).code).to.equal(
        1,
      );
    });
  });
});
