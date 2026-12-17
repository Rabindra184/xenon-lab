/**
 * Asking for a session to be recorded (ADR-0018), against a real Postgres. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { DeviceState } from '@xenon-device-management/core';
import { LeaseService } from '../../src/lease/LeaseService';
import {
  LeasedSessionService,
  RECORDING_CAPABILITY,
  type AllocatedSession,
  type RecordingLimits,
} from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { capabilitiesReader } from '../../src/device/capabilities';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import { cleanDevices } from '../support/cleanDevices';
import type { TestDb } from '../support/testDb';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const LIMITS: RecordingLimits = {
  maxSize: 1280,
  maxBytes: 64 * 1024 * 1024,
  maxSeconds: 900,
  bitRate: 3_000_000,
};

(TEST_DATABASE_URL ? describe : describe.skip)('Session recording (real Postgres)', function () {
  this.timeout(120_000);

  let testDb: TestDb;
  let db: any;
  /** The params of every lease.grant sent to the Node. */
  let grants: Record<string, any>[];

  before(() => {
    testDb = createTestDb('recording_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    await db.session.deleteMany();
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
    grants = [];
  });

  function service(options: { storage: boolean; nodeRecords: boolean }): LeasedSessionService {
    return new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      history: new SessionHistory(db),
      maxGrantAttempts: 1,
      recording: () => (options.storage ? LIMITS : null),
      capabilitiesOf: capabilitiesReader(db),
      gateway: {
        sendCommand: async (_nodeId, request) => {
          grants.push(request.params as Record<string, any>);
          return {};
        },
        supports: (_nodeId, name) => options.nodeRecords && name === RECORDING_CAPABILITY,
      },
    });
  }

  const historyRow = (id: string) => db.session.findUnique({ where: { id } });

  it('does not record a session that did not ask', async () => {
    const sessions = service({ storage: true, nodeRecords: true });
    const created = (await sessions.create(ME, { platformName: 'Android' })) as AllocatedSession;
    expect(created.status).to.equal('ALLOCATED');
    expect(created).to.not.have.property('recording');
    expect(grants[0]).to.not.have.property('recording');
    expect((await historyRow(created.sessionId)).videoRecordingEnabled).to.equal(false);
  });

  it('asks the Node to record, with the limits, when the session sends xenon:record', async () => {
    const sessions = service({ storage: true, nodeRecords: true });
    const created = (await sessions.create(ME, {
      platformName: 'Android',
      'xenon:record': true,
    })) as AllocatedSession;
    expect(created.recording).to.deep.equal({ state: 'on' });
    expect(grants[0].recording).to.deep.equal({
      max_size: 1280,
      max_bytes: 64 * 1024 * 1024,
      max_seconds: 900,
      bit_rate: 3_000_000,
    });
    expect(grants[0].owner_id).to.equal(created.sessionId);
    expect((await historyRow(created.sessionId)).videoRecordingEnabled).to.equal(true);
    // The answer is stored, not remembered: a later read says the same.
    const read = (await sessions.get(created.sessionId, ORG)) as AllocatedSession;
    expect(read.recording).to.deep.equal({ state: 'on' });
  });

  it('starts the session unrecorded when artifact storage is not configured', async () => {
    const sessions = service({ storage: false, nodeRecords: true });
    const created = (await sessions.create(ME, {
      platformName: 'Android',
      'xenon:record': true,
    })) as AllocatedSession;
    expect(created.status).to.equal('ALLOCATED');
    expect(created.recording).to.deep.equal({
      state: 'unavailable',
      reason: 'storage_not_configured',
    });
    expect(grants[0]).to.not.have.property('recording');
    expect((await historyRow(created.sessionId)).videoRecordingEnabled).to.equal(false);
  });

  it('starts the session unrecorded on a Node that cannot record', async () => {
    const sessions = service({ storage: true, nodeRecords: false });
    const created = (await sessions.create(ME, {
      platformName: 'Android',
      'xenon:record': true,
    })) as AllocatedSession;
    expect(created.status).to.equal('ALLOCATED');
    expect(created.recording).to.deep.equal({ state: 'unavailable', reason: 'node_unsupported' });
    expect(grants[0]).to.not.have.property('recording');
  });

  it('starts the session unrecorded on a device its Node says it cannot record', async () => {
    // An iPhone on a Node without the capture helper (ADR-0019).
    await db.device.updateMany({
      where: { udid: 'pixel-9' },
      data: { reportedCapabilities: JSON.stringify(['app.install', 'device.cleanup']) },
    });
    const sessions = service({ storage: true, nodeRecords: true });
    const created = (await sessions.create(ME, {
      platformName: 'Android',
      'xenon:record': true,
    })) as AllocatedSession;
    expect(created.status).to.equal('ALLOCATED');
    expect(created.recording).to.deep.equal({
      state: 'unavailable',
      reason: 'device_unsupported',
    });
    expect(grants[0]).to.not.have.property('recording');
  });

  it('takes only a boolean true as a request to record', async () => {
    const sessions = service({ storage: true, nodeRecords: true });
    const created = (await sessions.create(ME, {
      platformName: 'Android',
      'xenon:record': 'true',
    })) as AllocatedSession;
    expect(created).to.not.have.property('recording');
    expect(grants[0]).to.not.have.property('recording');
  });
  it("lists an organisation's sessions newest first, a page at a time, saying which were recorded", async () => {
    const sessions = service({ storage: true, nodeRecords: true });
    const first = await sessions.create(ME, { platformName: 'Android', 'xenon:name': 'first' });
    await sessions.end(first.sessionId, ORG);
    // The one device is wiped before the next session gets it (ADR-0013).
    await cleanDevices(db);
    const second = await sessions.create(ME, {
      platformName: 'Android',
      'xenon:name': 'second',
      'xenon:record': true,
    });

    const all = await sessions.list(ORG);
    expect(all.sessions.map((s) => [s.name, s.status, s.recording])).to.deep.equal([
      ['second', 'running', true],
      ['first', 'success', false],
    ]);
    expect(all.sessions[0].device).to.deep.equal({
      udid: 'pixel-9',
      name: 'Pixel 9 Pro XL',
      platform: 'android',
      version: '17',
    });
    expect(all.nextBefore).to.equal(null);

    const page = await sessions.list(ORG, { limit: 1 });
    expect(page.sessions.map((s) => s.id)).to.deep.equal([second.sessionId]);
    const rest = await sessions.list(ORG, { limit: 1, before: new Date(page.nextBefore!) });
    expect(rest.sessions.map((s) => s.id)).to.deep.equal([first.sessionId]);
    expect(rest.nextBefore).to.equal(null);

    expect((await sessions.list('org_other')).sessions).to.deep.equal([]);
  });
});
