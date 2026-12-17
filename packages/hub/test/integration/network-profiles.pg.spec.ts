/**
 * Network profiles on /wd/hub (docs/adr/0032): the plugin's capability and scripts, the Hub's
 * command delay, and `device.network` to a fake Node. Skipped unless XENON_TEST_DATABASE_URL is
 * set (see lease-service.pg.spec.ts).
 */
import { expect } from 'chai';
import { once } from 'events';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import request from 'supertest';
import { DeviceState } from '@xenon-device-management/core';
import { AutomationService } from '../../src/automation/AutomationService';
import { LeaseService } from '../../src/lease/LeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { makeWebDriverRouter } from '../../src/routers/webdriver.router';
import { PrincipalResolver } from '../../src/auth/PrincipalResolver';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import { SessionHistory } from '../../src/session/SessionHistory';
import { SessionQueue } from '../../src/session/SessionQueue';
import { CommandTimeline } from '../../src/automation/CommandTimeline';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import {
  NetworkControlError,
  NetworkControlService,
} from '../../src/session/NetworkControlService';
import type { Principal } from '../../src/auth/principal';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const API_KEY = 'net-key';
const BASIC = `Basic ${Buffer.from(`xenon:${API_KEY}`).toString('base64')}`;
const BASE = ['lease.grant', 'lease.end', 'automation.start', 'automation.stop'];
const WITH_NETWORK = [...BASE, 'device.network'];
const AT_START = [...WITH_NETWORK, 'automation.network_profile'];
const WITH_LOSS = [...AT_START, 'network.loss'];

(TEST_DATABASE_URL ? describe : describe.skip)('Network profiles (real Postgres)', function () {
  this.timeout(60_000);

  let testDb: TestDb;
  let db: any;
  let server: http.Server;
  let gateway: NodeGateway;
  let automation: AutomationService;
  let sessions: LeasedSessionService;
  let cleanup: DeviceCleanupService | undefined;
  let node: FakeNode;

  const wd = () => request(server);
  const networkCommands = () => node.commands.filter((c) => c.command_type === 'device.network');
  const stateOf = async (udid: string) =>
    (await db.device.findFirst({ where: { udid } })).lifecycleState;

  async function start(
    devices: { udid: string; platform?: string; capabilities?: string[] }[],
    supportedCommands: string[] | undefined = WITH_NETWORK,
  ) {
    const app = express();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 500 });
    gateway.attach(server);
    // Every ended lease is cleaned before the device is free again (ADR-0013), as in the Hub.
    cleanup = new DeviceCleanupService({ db, gateway });
    sessions = new LeasedSessionService({
      leases: new LeaseService(db),
      queue: new SessionQueue(db),
      gateway,
      history: new SessionHistory(db),
      cleanup,
    });
    const served = sessions;
    cleanup.on('cleaned', () => void served.dispatch().catch(() => undefined));
    cleanup.start(100);
    automation = new AutomationService({
      db,
      gateway,
      sessions,
      timeline: new CommandTimeline(db),
      history: new SessionHistory(db),
      startTimeoutMs: 3_000,
    });
    automation.attach(server);
    app.use(
      '/wd/hub',
      makeWebDriverRouter(
        automation,
        new PrincipalResolver({ bootstrapKey: API_KEY, devMode: false }),
      ),
    );
    node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
    await node.connect({ name: 'mac-1', enrollmentToken: 'enroll', supportedCommands });
    const stored = once(gateway, 'inventory');
    node.inventory(devices as any);
    await stored;
  }

  const open = (caps: Record<string, unknown>) =>
    wd()
      .post('/wd/hub/session')
      .set('Authorization', BASIC)
      .send({
        capabilities: {
          alwaysMatch: { platformName: 'Android', 'xenon:queueTimeoutMs': 1_500, ...caps },
          firstMatch: [{}],
        },
      });
  const script = (id: string, name: string, args: unknown[] = []) =>
    wd()
      .post(`/wd/hub/session/${id}/execute/sync`)
      .set('Authorization', BASIC)
      .send({ script: `xenon: ${name}`, args });
  const quit = (id: string) => wd().delete(`/wd/hub/session/${id}`).set('Authorization', BASIC);

  before(() => {
    testDb = createTestDb('network_profiles_test');
    db = testDb.db;
  });

  after(async () => {
    if (testDb) await testDb.drop();
  });

  beforeEach(async () => {
    for (const table of [
      'sessionCommand',
      'session',
      'sessionRequest',
      'deviceLease',
      'device',
      'node',
    ]) {
      await db[table].deleteMany();
    }
  });

  afterEach(async () => {
    cleanup?.stop();
    await cleanup?.idle();
    cleanup = undefined;
    await node?.crash();
    await automation?.close();
    await gateway?.close();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('takes a session offline on a device that can be, under its lease, and says so', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }]);
    const created = await open({ 'xe:networkProfile': 'Offline' }).expect(200);
    const id = created.body.value.sessionId;
    const [applied] = networkCommands();
    expect(applied.params).to.deep.equal({ profile: 'Offline' });
    const [grant] = node.commands.filter((c) => c.command_type === 'lease.grant');
    expect(applied.fencing_token).to.equal(grant.fencing_token);
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.deep.equal({ profile: 'Offline', appTraffic: 'radios', commandDelayMs: 0 });

    // Mid-session, back online, in either of the plugin's argument shapes.
    const back = (await script(id, 'setNetworkProfile', [{ profile: 'Normal' }]).expect(200)).body;
    expect(back.value).to.include({ profile: 'Normal', appTraffic: 'none' });
    await script(id, 'setNetworkProfile', ['Offline']).expect(200);
    expect(networkCommands().map((c) => c.params.profile)).to.deep.equal([
      'Offline',
      'Normal',
      'Offline',
    ]);
    await script(id, 'setNetworkProfile', [{ profile: '3g' }]).expect(400);
    await quit(id).expect(200);
    const refusals = await db.sessionCommand.findMany({
      where: { name: 'network profile refused' },
    });
    expect(refusals.map((n: any) => [n.kind, n.status, n.error])).to.deep.equal([
      ['note', 400, 'invalid argument'],
    ]);
    expect(refusals[0].message).to.contain('needs { profile }');
    const notes = await db.sessionCommand.findMany({ where: { name: 'network profile' } });
    expect(notes.map((n: any) => n.detail.split(':')[0])).to.deep.equal([
      'Offline',
      'Normal',
      'Offline',
    ]);
  });

  it('only picks a device that can be taken offline, and refuses what cannot be had', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start'] }]);
    const none = await open({ 'xe:networkProfile': 'Offline' }).expect(500);
    expect(none.body.value.message).to.contain('could not allocate a device');
    expect(networkCommands()).to.have.length(0);

    const unknown = await open({ 'xe:network_profile': '3g' }).expect(400);
    expect(unknown.body.value.message).to.contain('Normal, 4G, 3G, Edge, Offline');
    const ios = await open({ platformName: 'iOS', 'xe:networkProfile': 'Offline' }).expect(400);
    expect(ios.body.value.message).to.contain('iPhone');
    const tunnel = await open({
      'xe:networkProfile': 'Offline',
      'xenon:networkTunnel': 't1',
    }).expect(400);
    expect(tunnel.body.value.message).to.contain('xenon:networkTunnel');
    expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
  });

  it('delays every forwarded command by the profile, and says a real phone is not throttled', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }]);
    const id = (await open({ 'xe:options': { networkProfile: 'Edge' } }).expect(200)).body.value
      .sessionId;
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.deep.include({ profile: 'Edge', appTraffic: 'none', commandDelayMs: 400 });
    expect(now.notApplied.reason).to.equal('real-device');
    const t = Date.now();
    await wd().get(`/wd/hub/session/${id}/source`).set('Authorization', BASIC).expect(200);
    expect(Date.now() - t).to.be.at.least(390);
    await quit(id);
  });

  it('throttles an emulator', async () => {
    await start([
      {
        udid: 'emulator-5554',
        capabilities: ['automation.start', 'network.offline', 'network.shaping'],
      },
    ]);
    const id = (await open({ 'xe:networkProfile': '3G' }).expect(200)).body.value.sessionId;
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.deep.equal({
      profile: '3G',
      appTraffic: 'shaped',
      via: 'console',
      commandDelayMs: 100,
    });
    await quit(id);
  });

  // docs/adr/0049: a real phone's app traffic, shaped by the agent's VPN through its Node.
  const phone = {
    udid: 'galaxy',
    capabilities: ['automation.start', 'network.offline', 'network.shaping'],
  };
  const vpn = (profile: string) =>
    profile === 'Normal'
      ? { profile, app_traffic: 'none' }
      : { profile, app_traffic: 'shaped', via: 'vpn' };

  it("shapes a real phone's app through its Node, and says so on the timeline", async () => {
    await start([phone]);
    node.networkAnswer = vpn;
    const id = (
      await open({ 'xe:networkProfile': '3G', 'appium:appPackage': 'com.example.app' }).expect(200)
    ).body.value.sessionId;
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.deep.equal({
      profile: '3G',
      appTraffic: 'shaped',
      via: 'vpn',
      commandDelayMs: 100,
    });
    const [started] = node.commands.filter((c) => c.command_type === 'automation.start');
    expect(started.params.app_package).to.equal('com.example.app');
    await quit(id).expect(200);
    const [note] = await db.sessionCommand.findMany({ where: { name: 'network profile' } });
    expect(note.detail).to.equal('3G: app traffic shaped (on-phone VPN), commands delayed 100 ms');
  });

  it('delays commands only when the phone refuses its VPN, and says why', async () => {
    await start([phone]);
    node.networkAnswer = (profile) => ({
      profile,
      app_traffic: 'none',
      // A Node never says how for traffic it did not shape; the Hub would not believe it.
      via: 'vpn',
      not_applied: { reason: 'vpn_present', message: 'another VPN is up on the phone' },
    });
    const id = (await open({ 'xe:networkProfile': 'Edge' }).expect(200)).body.value.sessionId;
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.deep.equal({
      profile: 'Edge',
      appTraffic: 'none',
      commandDelayMs: 400,
      notApplied: { reason: 'vpn_present', message: 'another VPN is up on the phone' },
    });
    const t = Date.now();
    await wd().get(`/wd/hub/session/${id}/source`).set('Authorization', BASIC).expect(200);
    expect(Date.now() - t).to.be.at.least(390);
    await quit(id);
  });

  it("changes a real phone's profile mid-session: 3G, Edge, Normal, Offline, 3G", async () => {
    await start([phone]);
    node.networkAnswer = (profile) =>
      profile === 'Offline' ? { profile, app_traffic: 'radios' } : vpn(profile);
    const id = (await open({ 'xe:networkProfile': '3G' }).expect(200)).body.value.sessionId;
    const set = async (profile: string) =>
      (await script(id, 'setNetworkProfile', [{ profile }]).expect(200)).body.value;
    expect(await set('Edge')).to.include({ profile: 'Edge', appTraffic: 'shaped', via: 'vpn' });
    const normal = await set('Normal');
    expect(normal).to.include({ profile: 'Normal', appTraffic: 'none' });
    expect(normal).to.not.have.property('via');
    expect(await set('Offline')).to.include({ profile: 'Offline', appTraffic: 'radios' });
    expect(await set('3G')).to.include({ profile: '3G', appTraffic: 'shaped', via: 'vpn' });
    expect(networkCommands().map((c) => c.params.profile)).to.deep.equal([
      '3G',
      'Edge',
      'Normal',
      'Offline',
      '3G',
    ]);
    await quit(id);
  });

  it('says app traffic is no longer shaped once airplane mode took the VPN, and shapes it again after', async () => {
    await start([{ ...phone, capabilities: [...phone.capabilities, 'network.airplane'] }]);
    node.networkAnswer = vpn;
    node.airplaneAnswer = (airplane) =>
      airplane ? { airplane, shaping_stopped: true } : { airplane };
    const id = (await open({ 'xe:networkProfile': '3G' }).expect(200)).body.value.sessionId;
    const profile = async () => (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(await profile()).to.include({ appTraffic: 'shaped', via: 'vpn' });

    await script(id, 'setAirplaneMode', [true]).expect(200);
    const under = await profile();
    expect(under).to.include({ profile: '3G', appTraffic: 'none', commandDelayMs: 100 });
    expect(under).to.not.have.property('via');
    expect(under.notApplied.reason).to.equal('airplane_on');

    await script(id, 'setAirplaneMode', [false]).expect(200);
    expect(await profile()).to.deep.equal({
      profile: '3G',
      appTraffic: 'shaped',
      via: 'vpn',
      commandDelayMs: 100,
    });
    expect(
      networkCommands().map((c) => c.params.profile ?? `airplane ${c.params.airplane}`),
    ).to.deep.equal(['3G', 'airplane true', 'airplane false', '3G']);

    // The profile asked again and refused: not applied, and the session goes on.
    await script(id, 'setAirplaneMode', [true]).expect(200);
    node.networkAnswer = () => 'device_error';
    await script(id, 'setAirplaneMode', [false]).expect(200);
    const refused = await profile();
    expect(refused).to.include({ profile: '3G', appTraffic: 'none', commandDelayMs: 100 });
    expect(refused.notApplied.reason).to.equal('not_reapplied');
    await wd().get(`/wd/hub/session/${id}/source`).set('Authorization', BASIC).expect(200);
    await quit(id).expect(200);
    const notes = await db.sessionCommand.findMany({
      where: { name: 'network profile' },
      orderBy: { seq: 'asc' },
    });
    expect(notes.map((n: any) => n.detail)).to.deep.equal([
      '3G: app traffic shaped (on-phone VPN), commands delayed 100 ms',
      '3G: app traffic none, commands delayed 100 ms',
      '3G: app traffic shaped (on-phone VPN), commands delayed 100 ms',
      '3G: app traffic none, commands delayed 100 ms',
      '3G: app traffic none, commands delayed 100 ms',
    ]);
  });

  it('asks for the profile again when airplane mode would not go on', async () => {
    await start([{ ...phone, capabilities: [...phone.capabilities, 'network.airplane'] }]);
    node.networkAnswer = vpn;
    // The Node switched it back, perhaps after its VPN went.
    node.airplaneAnswer = () => 'airplane_not_changed';
    const id = (await open({ 'xe:networkProfile': '3G' }).expect(200)).body.value.sessionId;
    await script(id, 'setAirplaneMode', [true]).expect(500);
    expect(
      networkCommands().map((c) => c.params.profile ?? `airplane ${c.params.airplane}`),
    ).to.deep.equal(['3G', 'airplane true', '3G']);
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.include({ appTraffic: 'shaped', via: 'vpn' });
    await quit(id);
    const failedNote = await db.sessionCommand.findFirst({
      where: { name: 'airplane mode refused' },
    });
    expect(failedNote).to.include({ kind: 'note', status: 500, error: 'unknown error' });
    expect(failedNote.message).to.contain('was not applied');
  });

  it('a session that starts in airplane mode over a shaped profile does not claim shaping', async () => {
    await start([{ ...phone, capabilities: [...phone.capabilities, 'network.airplane'] }]);
    node.networkAnswer = vpn;
    node.airplaneAnswer = (airplane) => ({ airplane, shaping_stopped: true });
    const id = (await open({ 'xe:networkProfile': 'Edge', 'xenon:airplaneMode': true }).expect(200))
      .body.value.sessionId;
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.include({ profile: 'Edge', appTraffic: 'none' });
    expect(now.notApplied.reason).to.equal('airplane_on');
    await quit(id);
  });

  it('starts no session on a network the device refused, and frees the device', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }]);
    node.networkAnswer = () => 'no_record';
    const refused = await open({ 'xe:networkProfile': 'Offline' }).expect(500);
    expect(refused.body.value.error).to.equal('session not created');
    expect(refused.body.value.message).to.contain('no_record');
    expect(node.commands.filter((c) => c.command_type === 'automation.stop')).to.have.length(1);
    const session = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
    expect(session.status).to.equal('failed');
  });

  it('turns airplane mode on at the start and switches it mid-session, under the lease', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.airplane'] }]);
    const id = (await open({ 'xenon:airplaneMode': true }).expect(200)).body.value.sessionId;
    const [applied] = networkCommands();
    expect(applied.params).to.deep.equal({ airplane: true });
    const [grant] = node.commands.filter((c) => c.command_type === 'lease.grant');
    expect(applied.fencing_token).to.equal(grant.fencing_token);

    const off = await script(id, 'setAirplaneMode', [{ enabled: false }]).expect(200);
    expect(off.body.value).to.deep.equal({ enabled: false });
    const on = await script(id, 'setAirplaneMode', [true]).expect(200);
    expect(on.body.value).to.deep.equal({ enabled: true });
    await script(id, 'setAirplaneMode', [{ enabled: 'yes' }]).expect(400);
    // The capability's string spellings are taken here too.
    expect((await script(id, 'setAirplaneMode', ['false']).expect(200)).body.value).to.deep.equal({
      enabled: false,
    });
    await script(id, 'setAirplaneMode', [{ enabled: 'true' }]).expect(200);
    await script(id, 'setAirplaneMode').expect(400);
    expect(networkCommands().map((c) => c.params.airplane)).to.deep.equal([
      true,
      false,
      true,
      false,
      true,
    ]);
    // Profiles are their own command, never mixed with airplane mode; under airplane mode the
    // session turned on, Offline is refused (the Node refuses it too).
    const offline = await script(id, 'setNetworkProfile', ['Offline']).expect(400);
    expect(offline.body.value.message).to.contain('cannot enter Offline in airplane mode');
    await script(id, 'setNetworkProfile', ['Normal']).expect(200);
    expect(networkCommands()[5].params).to.deep.equal({ profile: 'Normal' });
    await quit(id).expect(200);
    const notes = await db.sessionCommand.findMany({
      where: { name: 'airplane mode' },
      orderBy: { seq: 'asc' },
    });
    expect(notes.map((n: any) => n.detail)).to.deep.equal(['on', 'off', 'on', 'off', 'on']);
  });

  it('does not leave Offline under airplane mode, where the radios would stay off', async () => {
    await start([
      {
        udid: 'pixel',
        capabilities: ['automation.start', 'network.offline', 'network.airplane'],
      },
    ]);
    const id = (await open({ 'xe:networkProfile': 'Offline' }).expect(200)).body.value.sessionId;
    await script(id, 'setAirplaneMode', [true]).expect(200);
    const refused = await script(id, 'setNetworkProfile', ['Normal']).expect(400);
    expect(refused.body.value.message).to.contain('turn airplane mode off first');
    const still = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(still.profile).to.equal('Offline');
    await script(id, 'setAirplaneMode', [false]).expect(200);
    await script(id, 'setNetworkProfile', ['Normal']).expect(200);
    expect(
      networkCommands().map((c) => c.params.profile ?? `airplane ${c.params.airplane}`),
    ).to.deep.equal(['Offline', 'airplane true', 'airplane false', 'Normal']);
    await quit(id);
  });

  it('only picks a device whose airplane mode can be switched, and refuses what cannot be had', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }]);
    const none = await open({ 'xenon:airplaneMode': true }).expect(500);
    expect(none.body.value.message).to.contain('could not allocate a device');
    expect(networkCommands()).to.have.length(0);

    const bad = await open({ 'xenon:airplaneMode': 'on' }).expect(400);
    expect(bad.body.value.message).to.contain('true or false');
    const ios = await open({ platformName: 'iOS', 'xenon:airplaneMode': true }).expect(400);
    expect(ios.body.value.message).to.contain('iPhone');
    const tunnel = await open({
      'xenon:airplaneMode': true,
      'xenon:networkTunnel': 't1',
    }).expect(400);
    expect(tunnel.body.value.message).to.contain('xenon:networkTunnel');
    expect(await stateOf('pixel')).to.equal(DeviceState.AVAILABLE);
    // false asks for nothing.
    const id = (await open({ 'xenon:airplaneMode': false }).expect(200)).body.value.sessionId;
    expect(networkCommands()).to.have.length(0);
    await quit(id);
  });

  it('starts no session when the Node refuses airplane mode or does not report it', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.airplane'] }]);
    const available = async () => {
      for (let i = 0; i < 50 && (await stateOf('pixel')) !== DeviceState.AVAILABLE; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    node.airplaneAnswer = () => 'no_record';
    const refused = await open({ 'xenon:airplaneMode': true }).expect(500);
    expect(refused.body.value.error).to.equal('session not created');
    expect(refused.body.value.message).to.contain('no_record');
    await available();
    // A Node that knows profiles only answers ok without a read-back: never taken as done.
    node.airplaneAnswer = () => ({ profile: 'Normal', app_traffic: 'none' });
    const silent = await open({ 'xenon:airplaneMode': true }).expect(500);
    expect(silent.body.value.message).to.contain('did not report airplane mode on');
    await available();
    const sessions = await db.session.findMany({ where: { deviceUdid: 'pixel' } });
    expect(sessions.map((s: any) => s.status)).to.deep.equal(['failed', 'failed']);
  });

  it('on a Node without device.network: Offline is refused, 4G only delays', async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }], BASE);
    const refused = await open({ 'xe:networkProfile': 'Offline' }).expect(500);
    expect(refused.body.value.message).to.contain('cannot take a device offline');
    // The refused session's device comes back through cleanup first.
    for (let i = 0; i < 50 && (await stateOf('pixel')) !== DeviceState.AVAILABLE; i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const id = (await open({ 'xe:networkProfile': '4G' }).expect(200)).body.value.sessionId;
    const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
    expect(now).to.deep.include({ profile: '4G', appTraffic: 'none', commandDelayMs: 20 });
    expect(now.notApplied.reason).to.equal('node');
    expect(networkCommands()).to.have.length(0);
    await quit(id);
  });

  describe('on a Node that applies the profile before Appium (docs/adr/0049)', () => {
    const starts = () => node.commands.filter((c) => c.command_type === 'automation.start');

    it('shapes the app from its first connection: the profile goes with the start', async () => {
      await start([phone], AT_START);
      node.networkAnswer = vpn;
      const id = (
        await open({ 'xe:networkProfile': '3G', 'appium:appPackage': 'com.example.app' }).expect(
          200,
        )
      ).body.value.sessionId;
      expect(starts()[0].params).to.include({
        network_profile: '3G',
        app_package: 'com.example.app',
      });
      expect(networkCommands()).to.have.length(0);
      const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
      expect(now).to.deep.equal({
        profile: '3G',
        appTraffic: 'shaped',
        via: 'vpn',
        commandDelayMs: 100,
      });
      // Mid-session changes still go through device.network.
      await script(id, 'setNetworkProfile', [{ profile: 'Edge' }]).expect(200);
      expect(networkCommands().map((c) => c.params.profile)).to.deep.equal(['Edge']);
      await quit(id).expect(200);
      const notes = await db.sessionCommand.findMany({
        where: { name: 'network profile' },
        orderBy: { seq: 'asc' },
      });
      expect(notes[0].detail).to.equal(
        '3G: app traffic shaped (on-phone VPN), commands delayed 100 ms',
      );
    });

    it('starts no session when the Node refuses the profile before Appium', async () => {
      await start(
        [{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }],
        AT_START,
      );
      node.networkAnswer = () => 'no_record';
      const refused = await open({ 'xe:networkProfile': 'Offline' }).expect(500);
      expect(refused.body.value.error).to.equal('session not created');
      expect(refused.body.value.message).to.contain('could not apply the network profile Offline');
      expect(refused.body.value.message).to.contain('no_record');
      expect(networkCommands()).to.have.length(0);
      const session = await db.session.findFirst({ where: { deviceUdid: 'pixel' } });
      expect(session.status).to.equal('failed');
      expect(session.failureReason).to.equal('network profile not applied');
    });

    it('applies it after Appium when Appium installs the app, or the app was not there yet', async () => {
      await start([phone], AT_START);
      node.networkAnswer = vpn;
      // appium:app: a fresh install may get another uid than the VPN was built for.
      let id = (
        await open({ 'xe:networkProfile': 'Edge', 'appium:app': '/tmp/app.apk' }).expect(200)
      ).body.value.sessionId;
      expect(starts()[0].params).to.not.have.property('network_profile');
      expect(networkCommands().map((c) => c.params.profile)).to.deep.equal(['Edge']);
      await quit(id).expect(200);
      for (let i = 0; i < 50 && (await stateOf('galaxy')) !== DeviceState.AVAILABLE; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }

      // Not installed when the start shaped: asked again once Appium is up.
      let first = true;
      node.networkAnswer = (profile) => {
        if (!first) return vpn(profile);
        first = false;
        return {
          profile,
          app_traffic: 'none',
          not_applied: { reason: 'app_not_installed', message: 'not installed' },
        };
      };
      id = (
        await open({ 'xe:networkProfile': '3G', 'appium:appPackage': 'com.example.app' }).expect(
          200,
        )
      ).body.value.sessionId;
      expect(starts()[1].params.network_profile).to.equal('3G');
      expect(networkCommands().map((c) => c.params.profile)).to.deep.equal(['Edge', '3G']);
      const now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
      expect(now).to.include({ appTraffic: 'shaped', via: 'vpn' });
      await quit(id).expect(200);
    });

    it('never sends it for an iPhone or a Normal session', async () => {
      await start(
        [
          { udid: 'iphone', platform: 'ios', capabilities: ['automation.start'] },
          { udid: 'pixel', capabilities: ['automation.start', 'network.offline'] },
        ],
        AT_START,
      );
      let id = (
        await open({
          platformName: 'iOS',
          'xenon:udids': ['iphone'],
          'xe:networkProfile': '3G',
        }).expect(200)
      ).body.value.sessionId;
      await quit(id).expect(200);
      id = (await open({ 'xenon:udids': ['pixel'], 'xe:networkProfile': 'Normal' }).expect(200))
        .body.value.sessionId;
      await quit(id).expect(200);
      expect(starts().map((c) => c.params.network_profile)).to.deep.equal([undefined, undefined]);
    });
  });
  describe("packet loss (docs/adr/0049): UDP loss on the agent's VPN", () => {
    const starts = () => node.commands.filter((c) => c.command_type === 'automation.start');
    // The agent runs what it is sent; a real Node reads it back from the agent's status row.
    const lossy = (profile: string, _udid: string, lossPpm: number) => ({
      ...vpn(profile),
      ...(profile !== 'Normal' && lossPpm > 0 ? { loss_ppm: lossPpm } : {}),
    });

    it('goes with the start, is reported from the answer, and follows the profile', async () => {
      await start([phone], WITH_LOSS);
      node.networkAnswer = lossy;
      const id = (
        await open({
          'xe:networkProfile': '3G',
          'xenon:packetLoss': 2,
          'appium:appPackage': 'com.example.app',
        }).expect(200)
      ).body.value.sessionId;
      expect(starts()[0].params).to.include({ network_profile: '3G', network_loss_ppm: 20_000 });
      const get = async () => (await script(id, 'getNetworkProfile').expect(200)).body.value;
      expect(await get()).to.deep.equal({
        profile: '3G',
        appTraffic: 'shaped',
        via: 'vpn',
        commandDelayMs: 100,
        packetLoss: { percent: 2, protocol: 'udp' },
      });
      const set = async (args: Record<string, unknown>) =>
        (await script(id, 'setNetworkProfile', [args]).expect(200)).body.value;
      // Another shaping profile keeps the loss; a new figure replaces it; 0 clears it.
      expect((await set({ profile: 'Edge' })).packetLoss).to.deep.equal({
        percent: 2,
        protocol: 'udp',
      });
      expect((await set({ profile: 'Edge', packetLoss: '0.5' })).packetLoss.percent).to.equal(0.5);
      expect(await set({ profile: '4G', packetLoss: 0 })).to.not.have.property('packetLoss');
      expect((await set({ profile: '3G', packetLoss: 5 })).packetLoss.percent).to.equal(5);
      // Normal shapes nothing, so it ends the loss too: a later 3G has none.
      expect(await set({ profile: 'Normal' })).to.not.have.property('packetLoss');
      expect(await set({ profile: '3G' })).to.not.have.property('packetLoss');
      expect(networkCommands().map((c) => [c.params.profile, c.params.loss_ppm])).to.deep.equal([
        ['Edge', 20_000],
        ['Edge', 5_000],
        ['4G', undefined],
        ['3G', 50_000],
        ['Normal', undefined],
        ['3G', undefined],
      ]);
      await quit(id).expect(200);
      const [note] = await db.sessionCommand.findMany({
        where: { name: 'network profile' },
        orderBy: { startedAt: 'asc' },
      });
      expect(note.detail).to.equal(
        '3G: app traffic shaped (on-phone VPN), UDP loss 2%, commands delayed 100 ms',
      );
    });

    it('says it stopped under airplane mode, and runs again after', async () => {
      await start(
        [{ ...phone, capabilities: [...phone.capabilities, 'network.airplane'] }],
        WITH_LOSS,
      );
      node.networkAnswer = lossy;
      node.airplaneAnswer = (airplane) =>
        airplane ? { airplane, shaping_stopped: true } : { airplane };
      const id = (await open({ 'xe:networkProfile': '3G', 'xenon:packetLoss': 2 }).expect(200)).body
        .value.sessionId;
      const get = async () => (await script(id, 'getNetworkProfile').expect(200)).body.value;
      await script(id, 'setAirplaneMode', [true]).expect(200);
      const under = await get();
      expect(under).to.not.have.property('packetLoss');
      expect(under.packetLossNotApplied.reason).to.equal('airplane_on');
      await script(id, 'setAirplaneMode', [false]).expect(200);
      expect((await get()).packetLoss).to.deep.equal({ percent: 2, protocol: 'udp' });
      expect(networkCommands().at(-1)!.params).to.include({ profile: '3G', loss_ppm: 20_000 });
      await quit(id).expect(200);
    });

    it('is refused before any device is leased when it means nothing', async () => {
      await start([phone], WITH_LOSS);
      for (const caps of [
        { 'xenon:packetLoss': 2 },
        { 'xe:networkProfile': 'Normal', 'xenon:packetLoss': 2 },
        { 'xe:networkProfile': 'Offline', 'xenon:packetLoss': 2 },
        { 'xe:networkProfile': '3G', 'xenon:packetLoss': 51 },
        { 'xe:networkProfile': '3G', 'xenon:packetLoss': -1 },
        { 'xe:networkProfile': '3G', 'xenon:packetLoss': 'lots' },
      ]) {
        const refused = await open(caps).expect(400);
        expect(refused.body.value.error, JSON.stringify(caps)).to.equal('invalid argument');
        expect(refused.body.value.message).to.contain('acketLoss');
      }
      expect(starts()).to.have.length(0);
      // In the script: loss on a profile that shapes nothing, or out of range, changes nothing.
      node.networkAnswer = lossy;
      const id = (await open({ 'xe:networkProfile': '3G' }).expect(200)).body.value.sessionId;
      await script(id, 'setNetworkProfile', [{ profile: 'Offline', packetLoss: 1 }]).expect(400);
      await script(id, 'setNetworkProfile', [{ profile: '3G', packetLoss: 50.5 }]).expect(400);
      expect(networkCommands()).to.have.length(0);
      await quit(id).expect(200);
    });

    it('says why when it cannot run: an older Node, or an emulator console', async () => {
      await start(
        [phone, { udid: 'emulator-5554', capabilities: ['automation.start', 'network.shaping'] }],
        AT_START,
      );
      const byDefault = node.networkAnswer;
      node.networkAnswer = lossy;
      let id = (
        await open({
          'xenon:udids': ['galaxy'],
          'xe:networkProfile': '3G',
          'xenon:packetLoss': 2,
        }).expect(200)
      ).body.value.sessionId;
      // Never sent to a Node that does not list network.loss: it would apply the profile alone.
      expect(starts()[0].params).to.not.have.property('network_loss_ppm');
      expect(networkCommands()).to.have.length(0);
      let now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
      expect(now).to.include({ appTraffic: 'shaped' });
      expect(now).to.not.have.property('packetLoss');
      expect(now.packetLossNotApplied.reason).to.equal('node');
      await script(id, 'setNetworkProfile', [{ profile: 'Edge' }]).expect(200);
      expect(networkCommands()[0].params).to.not.have.property('loss_ppm');
      await quit(id).expect(200);

      await node.reconnect('mac-1', WITH_LOSS);
      node.networkAnswer = byDefault;
      for (let i = 0; i < 50 && (await stateOf('emulator-5554')) !== DeviceState.AVAILABLE; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      id = (
        await open({
          'xenon:udids': ['emulator-5554'],
          'xe:networkProfile': 'Edge',
          'xenon:packetLoss': 3,
        }).expect(200)
      ).body.value.sessionId;
      now = (await script(id, 'getNetworkProfile').expect(200)).body.value;
      expect(now).to.include({ appTraffic: 'shaped', via: 'console' });
      expect(now.packetLossNotApplied.reason).to.equal('console');
      await quit(id).expect(200);
    });
  });

  it("refuses take control's network route for an Appium session from Postgres, as after a restart", async () => {
    await start([{ udid: 'pixel', capabilities: ['automation.start', 'network.offline'] }]);
    const id = (await open({}).expect(200)).body.value.sessionId;
    const [appium] = await db.sessionRequest.findMany();
    expect(appium.webdriver).to.equal(true);
    const admin = {
      orgId: appium.organizationId,
      actor: { type: appium.createdByType, id: appium.createdById },
      role: 'org_admin',
      platformAdmin: true,
      scopes: 'all',
      via: 'key',
    } as unknown as Principal;
    // A Hub that holds no Appium session in memory: this one after a restart, the lease and the
    // device's Node still in place.
    const control = () =>
      new NetworkControlService({
        sessions: new LeasedSessionService({
          leases: new LeaseService(db),
          queue: new SessionQueue(db),
          gateway,
          history: new SessionHistory(db),
        }),
        leases: new LeaseService(db),
        gateway,
      });
    const refusal = await control()
      .change(admin, appium.id, { profile: 'Offline' })
      .then(
        () => null,
        (err) => err,
      );
    expect(refusal).to.be.instanceOf(NetworkControlError);
    expect([refusal.status, refusal.code]).to.deep.equal([409, 'appium_session']);
    expect(networkCommands()).to.deep.equal([]);
    await quit(id).expect(200);

    // A lease-only session of the same device is stored without it and gets past the check.
    const lease = await sessions.create(admin, { platformName: 'Android' }, { waitMs: 3_000 });
    expect(lease.status).to.equal('ALLOCATED');
    const stored = await db.sessionRequest.findUnique({ where: { id: lease.sessionId } });
    expect(stored.webdriver).to.equal(false);
    const passed = await control()
      .change(admin, lease.sessionId, { profile: 'Offline' })
      .then(
        (answer) => answer,
        (err) => err,
      );
    expect(passed).to.not.be.instanceOf(Error);
    expect(networkCommands().map((c) => c.params)).to.deep.equal([{ profile: 'Offline' }]);
  });
});
