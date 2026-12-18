/**
 * Device configuration of a session's device (CFG-001–003, CFG-017–019; ADR-0024), against a
 * real Postgres. The Node is a stub that records what it is sent. Skipped unless
 * XENON_TEST_DATABASE_URL is set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { randomUUID } from 'crypto';
import { DeviceState } from '@xenon-device-management/core';
import { capabilitiesReader } from '../../src/device/capabilities';
import type { Principal } from '../../src/auth/principal';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { LeaseService } from '../../src/lease/LeaseService';
import { CommandError } from '../../src/node-gateway/NodeGateway';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import {
  CONFIGURE_COMMAND,
  DeviceConfigError,
  DeviceConfigService,
} from '../../src/session/DeviceConfigService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;

function principal(id: string, role: Principal['role'] = 'engineer', orgId = ORG): Principal {
  return {
    orgId,
    actor: { type: 'user', id },
    role,
    platformAdmin: false,
    scopes: 'all',
    via: 'key',
  };
}
const ME = principal('tester');

(TEST_DATABASE_URL ? describe : describe.skip)(
  'Session device configuration (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let sessions: LeasedSessionService;
    let config: DeviceConfigService;
    let sent: { commandType: string; fencingToken: bigint; params: Record<string, any> }[];
    let supports: boolean;
    let onConfigure: (params: Record<string, any>) => Promise<Record<string, unknown>>;
    let audited: any[];
    let appium: boolean;

    before(async () => {
      testDb = createTestDb('device_config_test');
      db = testDb.db;
      await db.organization.upsert({
        where: { id: 'org_other' },
        create: { id: 'org_other', name: 'Other', slug: 'other' },
        update: {},
      });
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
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
      sent = [];
      audited = [];
      appium = false;
      supports = true;
      onConfigure = async () => ({ applied: [] });
      const gateway = {
        sendCommand: async (_nodeId: string, request: any) => {
          sent.push(request);
          return request.commandType === CONFIGURE_COMMAND ? onConfigure(request.params) : {};
        },
        supports: (_nodeId: string, name: string) => name !== CONFIGURE_COMMAND || supports,
        isConnected: () => true,
      };
      sessions = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        maxGrantAttempts: 1,
        gateway,
      });
      config = new DeviceConfigService({
        sessions,
        leases: new LeaseService(db),
        gateway,
        capabilitiesOf: capabilitiesReader(db),
        automation: { isAppiumSession: () => appium },
        audit: { record: async (event: any) => void audited.push(event) } as any,
      });
    });

    async function failure(p: Promise<unknown>): Promise<DeviceConfigError> {
      try {
        await p;
      } catch (err) {
        if (err instanceof DeviceConfigError) return err;
        throw err;
      }
      throw new Error('expected a refusal');
    }

    async function session(): Promise<{ sessionId: string; fencingToken: string }> {
      const created: any = await sessions.create(ME, { platformName: 'Android' });
      expect(created.status).to.equal('ALLOCATED');
      return created;
    }

    const configured = () => sent.filter((c) => c.commandType === CONFIGURE_COMMAND);

    it("sends the settings under the session's lease, in the Node's names", async () => {
      const { sessionId, fencingToken } = await session();
      const answer = await config.configure(ME, sessionId, {
        locale: 'de-DE',
        timeZone: 'Europe/Berlin',
        appearance: 'dark',
        fontScale: 1.3,
        displayDensity: 480,
        time: '2030-01-01T01:00:00+01:00',
        location: { latitude: 52.5163, longitude: 13.3777 },
      });
      expect(answer.applied).to.have.length(7);
      const [command] = configured();
      expect(command.fencingToken.toString()).to.equal(fencingToken);
      expect(command.params).to.deep.equal({
        locale: 'de-DE',
        time_zone: 'Europe/Berlin',
        appearance: 'dark',
        font_scale: 1.3,
        display_density: 480,
        time: '2030-01-01T00:00:00.000Z',
        location: { latitude: 52.5163, longitude: 13.3777 },
      });
      // The audit names the settings, never their values.
      const event = audited.find((e) => e.action === 'session.configure_device');
      expect(event.outcome).to.equal('success');
      expect(event.detail.settings).to.equal(
        'locale,timeZone,appearance,fontScale,displayDensity,time,location',
      );
      expect(JSON.stringify(event)).to.not.include('52.5163');
    });

    it('sends a screen-lock PIN only to a device that can take one, and never audits it', async () => {
      // Longer than any run of digits in a UUID (12): the audit holds random ids, and a short PIN
      // turned up in one by chance.
      const pin = '8642097531864209';
      const { sessionId } = await session();
      await db.device.updateMany({
        where: { udid: 'pixel-9' },
        data: { reportedCapabilities: JSON.stringify(['device.locale']) },
      });
      const error = await failure(config.configure(ME, sessionId, { screenLock: { pin } }));
      expect([error.status, error.code]).to.deep.equal([501, 'unsupported']);
      expect(configured()).to.have.length(0);
      await db.device.updateMany({
        where: { udid: 'pixel-9' },
        data: { reportedCapabilities: JSON.stringify(['device.screen_lock']) },
      });
      await config.configure(ME, sessionId, { screenLock: { pin } });
      await config.configure(ME, sessionId, { screenLock: null });
      expect(configured().map((c) => c.params)).to.deep.equal([
        { screen_lock: { pin } },
        { screen_lock: null },
      ]);
      expect(JSON.stringify(audited)).to.not.include(pin);
    });

    it("answers 404 for an unknown or another organisation's session, 403 for someone else's", async () => {
      const { sessionId } = await session();
      const unknown = await failure(config.configure(ME, randomUUID(), { fontScale: 1 }));
      expect(unknown.status).to.equal(404);
      const other = principal('tester', 'org_admin', 'org_other');
      expect((await failure(config.configure(other, sessionId, { fontScale: 1 }))).status).to.equal(
        404,
      );
      const error = await failure(
        config.configure(principal('someone-else'), sessionId, { fontScale: 1 }),
      );
      expect(error.status).to.equal(403);
      expect(configured()).to.have.length(0);
    });

    it('refuses a bad request before anything is sent', async () => {
      const { sessionId } = await session();
      for (const body of [
        {},
        { wifi: false },
        { timeZone: 'Europe/Berlin; reboot' },
        { locale: 'deutsch' },
        { fontScale: 9 },
        { displayDensity: 420.5 },
        { time: 'tomorrow' },
        { location: { latitude: 91, longitude: 0 } },
      ]) {
        const error = await failure(config.configure(ME, sessionId, body));
        expect([error.status, error.code], JSON.stringify(body)).to.deep.equal([
          400,
          'invalid_request',
        ]);
      }
      expect(configured()).to.have.length(0);
    });

    it('answers 409 once the session no longer holds its device', async () => {
      const { sessionId } = await session();
      await sessions.end(sessionId, ORG);
      const error = await failure(config.configure(ME, sessionId, { fontScale: 1 }));
      expect(error.code).to.equal('lease_not_held');
    });

    it('refuses the whole request when the device lacks one setting, without asking the Node', async () => {
      const { sessionId } = await session();
      supports = false;
      const old = await failure(config.configure(ME, sessionId, { fontScale: 1.2 }));
      expect([old.status, old.code]).to.deep.equal([501, 'not_supported_by_node']);
      supports = true;
      await db.device.updateMany({
        where: { udid: 'pixel-9' },
        data: { reportedCapabilities: JSON.stringify(['device.locale', 'device.location']) },
      });
      const error = await failure(
        config.configure(ME, sessionId, { locale: 'de-DE', timeZone: 'UTC', fontScale: 1.2 }),
      );
      expect([error.status, error.code]).to.deep.equal([501, 'unsupported']);
      expect(error.extra.unsupported).to.deep.equal(['timeZone', 'fontScale']);
      expect(configured()).to.have.length(0);
      // Stopping a simulated location needs the capability too, and is sent as null.
      await config.configure(ME, sessionId, { location: null });
      expect(configured()[0].params).to.deep.equal({ location: null });
    });

    it("passes on the Node's refusals with their status", async () => {
      const { sessionId } = await session();
      for (const [nodeCode, status] of [
        ['unsupported', 501],
        ['device_busy', 409],
        ['invalid_params', 400],
        ['configure_failed', 502],
      ] as const) {
        onConfigure = async () => {
          throw new CommandError('failed', `${nodeCode}: the Node said no`, nodeCode);
        };
        const error = await failure(config.configure(ME, sessionId, { appearance: 'dark' }));
        expect([error.status, error.code, error.message]).to.deep.equal([
          status,
          nodeCode,
          'the Node said no',
        ]);
      }
      const failures = audited.filter((e) => e.outcome === 'failure');
      expect(failures.map((e) => e.reason)).to.deep.equal([
        'unsupported',
        'device_busy',
        'invalid_params',
        'configure_failed',
      ]);
    });

    it('passes on what the device shows after a rotation', async () => {
      const { sessionId } = await session();
      onConfigure = async () => ({
        applied: ['orientation'],
        orientation: { requested: 'landscape', current: 'portrait' },
      });
      const answer = await config.configure(ME, sessionId, { orientation: 'landscape' });
      expect(answer).to.deep.equal({
        applied: ['orientation'],
        orientation: { requested: 'landscape', current: 'portrait' },
      });
      expect(configured()[0].params).to.deep.equal({ orientation: 'landscape' });
      // What was asked is reported, whatever the Node echoes as requested.
      onConfigure = async () => ({
        applied: ['orientation'],
        orientation: { requested: 'portrait', current: 'landscape' },
      });
      const echoed = await config.configure(ME, sessionId, { orientation: 'landscape' });
      expect(echoed.orientation).to.deep.equal({ requested: 'landscape', current: 'landscape' });
      // Anything else the Node says is not passed on.
      onConfigure = async () => ({
        applied: ['orientation'],
        orientation: { requested: 'landscape', current: 'upside down' },
      });
      const odd = await config.configure(ME, sessionId, { orientation: 'landscape' });
      expect(odd).to.deep.equal({ applied: ['orientation'] });
    });

    it('refuses orientation for an Appium session, and still sends its other settings', async () => {
      const { sessionId } = await session();
      await db.sessionRequest.updateMany({ where: { id: sessionId }, data: { webdriver: true } });
      const error = await failure(config.configure(ME, sessionId, { orientation: 'landscape' }));
      expect([error.status, error.code]).to.deep.equal([409, 'appium_session']);
      expect(error.message).to.equal('an Appium session rotates with its own orientation command');
      expect(configured()).to.have.length(0);
      const answer = await config.configure(ME, sessionId, { fontScale: 1.2 });
      expect(answer.applied).to.deep.equal(['fontScale']);
      // A session only this Hub's memory knows as Appium is refused too.
      await db.sessionRequest.updateMany({ where: { id: sessionId }, data: { webdriver: false } });
      appium = true;
      expect(
        (await failure(config.configure(ME, sessionId, { orientation: 'portrait' }))).code,
      ).to.equal('appium_session');
    });

    it("answers 409 no_runner when the iPhone's input runner is not up", async () => {
      const { sessionId } = await session();
      onConfigure = async () => {
        throw new CommandError('failed', 'no_runner: the input runner is not running', 'no_runner');
      };
      const error = await failure(config.configure(ME, sessionId, { orientation: 'landscape' }));
      expect([error.status, error.code]).to.deep.equal([409, 'no_runner']);
    });

    it('refuses orientation on a device without the capability, without asking the Node', async () => {
      const { sessionId } = await session();
      await db.device.updateMany({
        where: { udid: 'pixel-9' },
        data: { reportedCapabilities: JSON.stringify(['device.locale']) },
      });
      const error = await failure(config.configure(ME, sessionId, { orientation: 'landscape' }));
      expect([error.status, error.code]).to.deep.equal([501, 'unsupported']);
      expect(error.extra.unsupported).to.deep.equal(['orientation']);
      expect(configured()).to.have.length(0);
    });
  },
);
