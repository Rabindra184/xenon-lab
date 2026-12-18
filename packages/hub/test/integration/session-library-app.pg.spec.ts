/**
 * The library app a session request carries (`xenon:libraryApp`) and the devices it may run on,
 * against a real Postgres with a fake Node. Skipped unless XENON_TEST_DATABASE_URL is set.
 */
import { expect } from 'chai';
import { once } from 'events';
import http from 'http';
import type { AddressInfo } from 'net';
import { DEFAULT_ORG_ID } from '../../src/auth/principal';
import { DeviceCleanupService } from '../../src/device/DeviceCleanupService';
import { LeaseService } from '../../src/lease/LeaseService';
import { SdkLeaseError, SdkLeaseService } from '../../src/lease/SdkLeaseService';
import { NodeGateway } from '../../src/node-gateway/NodeGateway';
import { SelectorError } from '../../src/device/selection';
import { LeasedSessionService } from '../../src/session/LeasedSessionService';
import type { AllocatedSession } from '../../src/session/LeasedSessionService';
import { SessionQueue } from '../../src/session/SessionQueue';
import { LIBRARY_APP_CAPABILITY } from '../../src/session/sessionApp';
import { FakeNode } from '../support/FakeNode';
import { TEST_DATABASE_URL, createTestDb } from '../support/testDb';
import type { TestDb } from '../support/testDb';

const ORG = DEFAULT_ORG_ID;
const ME = { orgId: ORG, actor: { type: 'user' as const, id: 'tester' } };
const ANDROID = { platformName: 'Android' };

(TEST_DATABASE_URL ? describe : describe.skip)(
  'A session request with a library app (real Postgres)',
  function () {
    this.timeout(120_000);

    let testDb: TestDb;
    let db: any;
    let server: http.Server;
    let gateway: NodeGateway;
    let node: FakeNode;
    let sdk: SdkLeaseService;
    let sessions: LeasedSessionService;
    const services: LeasedSessionService[] = [];
    /** `Device.id`s. Unrestricted, `a` is the one granted first. */
    let idOfA: string;
    let idOfB: string;

    /** A separate service instance on the same database, as a second Hub process would be. */
    function newService(): LeasedSessionService {
      const service = new LeasedSessionService({
        leases: new LeaseService(db),
        queue: new SessionQueue(db),
        gateway,
        sdkLeases: sdk,
        commandTimeoutMs: 1_000,
      });
      services.push(service);
      return service;
    }

    const binding = (devices?: string[]) => ({
      id: 'app-1',
      packageId: 'com.acme.shop',
      ...(devices && { devices }),
    });
    const forged = () => ({ ...ANDROID, [LIBRARY_APP_CAPABILITY]: binding([idOfB]) });
    const stored = async (id: string): Promise<Record<string, unknown>> =>
      (await db.sessionRequest.findUnique({ where: { id } })).capabilities;
    const leasesOn = (deviceId: string) => db.deviceLease.count({ where: { deviceId } });
    /** Finish the cleanup rounds ended sessions opened, through the Node (ADR-0013). */
    async function clean(): Promise<void> {
      const cleanup = new DeviceCleanupService({ db, gateway });
      await cleanup.sweep();
      await cleanup.idle();
    }

    before(() => {
      testDb = createTestDb('session_library_app_test');
      db = testDb.db;
    });

    after(async () => {
      if (testDb) await testDb.drop();
    });

    beforeEach(async () => {
      await db.sdkLease.deleteMany();
      await db.sessionRequest.deleteMany();
      await db.deviceLease.deleteMany();
      await db.device.deleteMany();
      await db.node.deleteMany();
      server = http.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as AddressInfo).port;
      gateway = new NodeGateway({ db, enrollmentToken: 'enroll', ackTimeoutMs: 300 });
      gateway.attach(server);
      node = new FakeNode(`ws://127.0.0.1:${port}/ws/nodes`);
      await node.connect({ name: 'mac-1', enrollmentToken: 'enroll' });
      const queue = new SessionQueue(db);
      sdk = new SdkLeaseService({ db, leases: new LeaseService(db), queue });
      sessions = newService();
      sdk.setDispatch(() => sessions.dispatch());
      const inventory = once(gateway, 'inventory');
      node.inventory(['a', 'b'].map((udid) => ({ udid, platform: 'android' as const })));
      await inventory;
      idOfA = (await db.device.findFirst({ where: { udid: 'a' } })).id;
      idOfB = (await db.device.findFirst({ where: { udid: 'b' } })).id;
    });

    afterEach(async () => {
      for (const service of services.splice(0)) service.stop();
      sdk.stop();
      await node.crash();
      await gateway.close();
      await new Promise((resolve) => server.close(resolve));
    });

    it("drops a client's own xenon:libraryApp: not stored, and it restricts nothing", async () => {
      const outcome = (await sessions.create(ME, forged())) as AllocatedSession;
      expect(outcome.status).to.equal('ALLOCATED');
      expect(await stored(outcome.sessionId)).to.deep.equal(ANDROID);
      expect(outcome.device.id).to.equal(idOfA);
    });

    it('drops it from every member of a group', async () => {
      const group = await sessions.createGroup(ME, [
        { role: 'one', capabilities: forged() },
        { role: 'two', capabilities: forged() },
      ]);
      expect(group.status).to.equal('ALLOCATED');
      for (const member of group.members) {
        expect(await stored(member.sessionId)).to.deep.equal(ANDROID);
      }
    });

    it('stores the binding given as an option in place of the client one', async () => {
      const libraryApp = binding([idOfB]);
      const outcome = (await sessions.create(
        ME,
        { ...ANDROID, [LIBRARY_APP_CAPABILITY]: { id: 'x', packageId: 'p', devices: [idOfA] } },
        { libraryApp },
      )) as AllocatedSession;
      expect(outcome.status).to.equal('ALLOCATED');
      expect(outcome.device.id).to.equal(idOfB);
      expect(await stored(outcome.sessionId)).to.deep.equal({
        ...ANDROID,
        [LIBRARY_APP_CAPABILITY]: libraryApp,
      });
    });

    it('allows any device for a binding that lists none', async () => {
      const outcome = (await sessions.create(ME, ANDROID, {
        libraryApp: binding(),
      })) as AllocatedSession;
      expect(outcome.status).to.equal('ALLOCATED');
      expect(await stored(outcome.sessionId)).to.deep.equal({
        ...ANDROID,
        [LIBRARY_APP_CAPABILITY]: binding(),
      });
    });

    it('gives each member of a group request the binding and its devices', async () => {
      const group = await sessions.createGroup(ME, [{ role: 'one', capabilities: ANDROID }], {
        libraryApp: binding([idOfB]),
      });
      expect(group.status).to.equal('ALLOCATED');
      expect((group.members[0] as AllocatedSession).device.id).to.equal(idOfB);
      expect(await stored(group.members[0].sessionId)).to.deep.equal({
        ...ANDROID,
        [LIBRARY_APP_CAPABILITY]: binding([idOfB]),
      });
    });

    it('waits for a listed device, even on another Hub, and never takes another', async () => {
      const holder = (await sessions.create(ME, {
        ...ANDROID,
        'xenon:udids': ['b'],
      })) as AllocatedSession;
      expect(holder.device.id).to.equal(idOfB);

      const waiting = await sessions.create(ME, ANDROID, { libraryApp: binding([idOfB]) });
      expect(waiting.status).to.equal('QUEUED');
      expect(await leasesOn(idOfA)).to.equal(0);

      // A restarted Hub knows the restriction from the stored request alone.
      const afterRestart = newService();
      await afterRestart.end(holder.sessionId, ORG);
      await clean();
      await afterRestart.dispatch();
      const served = (await afterRestart.get(waiting.sessionId, ORG)) as AllocatedSession;
      expect(served.status).to.equal('ALLOCATED');
      expect(served.device.id).to.equal(idOfB);
      expect(await leasesOn(idOfA)).to.equal(0);
    });

    it('refuses an empty device list: it is never "any device"', async () => {
      const refused = await sessions
        .create(ME, ANDROID, { libraryApp: { ...binding(), devices: [] } })
        .then(
          () => null,
          (err) => err,
        );
      expect(refused).to.be.instanceOf(SelectorError);
      expect(await db.sessionRequest.count()).to.equal(0);
      expect(await db.deviceLease.count()).to.equal(0);
    });

    it('refuses a binding that would not read back, rather than lose its restriction', async () => {
      const refused = await sessions
        .create(ME, ANDROID, { libraryApp: { ...binding(), devices: null as any } })
        .then(
          () => null,
          (err) => err,
        );
      expect(refused).to.be.instanceOf(Error);
      expect(await db.sessionRequest.count()).to.equal(0);
    });

    /** Queue a request for `b` while `b` is busy, then rewrite its stored binding and serve it. */
    async function serveStored(value: unknown) {
      await sessions.create(ME, { ...ANDROID, 'xenon:udids': ['b'] });
      const waiting = await sessions.create(ME, ANDROID, { libraryApp: binding([idOfB]) });
      expect(waiting.status).to.equal('QUEUED');
      await db.sessionRequest.update({
        where: { id: waiting.sessionId },
        data: { capabilities: { ...ANDROID, [LIBRARY_APP_CAPABILITY]: value } },
      });
      await sessions.dispatch();
      expect(await leasesOn(idOfA)).to.equal(0);
      return (await sessions.get(waiting.sessionId, ORG))!;
    }

    it('serves no device to a stored request that lists none', async () => {
      const outcome = await serveStored({ ...binding(), devices: [] });
      expect(outcome.status).to.equal('QUEUED');
    });

    it('fails a stored request whose binding cannot be read', async () => {
      const outcome = await serveStored({ ...binding(), devices: 'b' });
      expect(outcome.status).to.equal('FAILED');
    });

    describe('on an SDK lease', () => {
      /** A lease on device `a`. */
      async function leaseOnA(): Promise<string> {
        const answer = (await sdk.create(ME, {
          filters: { platform: 'android', udid: 'a' },
        })) as any;
        expect(answer.status).to.equal('granted');
        return answer.body.leaseId;
      }

      it('refuses before queueing a member device the app cannot run on', async () => {
        const lease = await leaseOnA();
        const refused = await sessions
          .create(ME, { ...ANDROID, 'xenon:lease': lease }, { libraryApp: binding([idOfB]) })
          .then(
            () => null,
            (err) => err,
          );
        expect(refused).to.be.instanceOf(SdkLeaseError);
        expect(refused).to.include({ status: 409, code: 'device_not_provisioned' });
        expect(await db.sessionRequest.count({ where: { kind: 'session' } })).to.equal(0);
      });

      it("takes the member's device alone when the app lists it among others", async () => {
        const lease = await leaseOnA();
        const outcome = (await sessions.create(
          ME,
          { ...ANDROID, 'xenon:lease': lease },
          { libraryApp: binding([idOfB, idOfA]) },
        )) as AllocatedSession;
        expect(outcome.status).to.equal('ALLOCATED');
        expect(outcome.device.id).to.equal(idOfA);
        expect(await leasesOn(idOfB)).to.equal(0);
      });
    });
  },
);
