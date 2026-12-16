/**
 * A private-network tunnel on an iPhone (ADR-0025): refused before any lease unless an iPhone of
 * the organisation is set up for it, matched only to an iPhone listing `network.tunnel`, and
 * ended at once when the granted iPhone does not list it after all.
 */
import { expect } from 'chai';
import { AutomationService } from '../../src/automation/AutomationService';
import type { Principal } from '../../src/auth/principal';

const ME = {
  orgId: 'org_a',
  actor: { type: 'user', id: 'u1' },
  role: 'engineer',
  platformAdmin: false,
  scopes: 'all',
  via: 'key',
} as unknown as Principal;

const TUNNEL = {
  id: 'tun_1',
  orgId: 'org_a',
  hosts: ['staging.corp:443'],
};

function harness(opts: {
  iphones: string[][];
  grantedCapabilities: string[];
  /** Refuse the create once it is asked: for what the request asked of its device. */
  refuseCreate?: boolean;
}) {
  const creates: Record<string, unknown>[] = [];
  const ended: [string, string][] = [];
  const refusedAfter: string[] = [];
  const findMany = async () =>
    opts.iphones.map((caps) => ({ reportedCapabilities: JSON.stringify(caps) }));
  const findUnique = async () => ({
    deviceType: 'real',
    reportedCapabilities: JSON.stringify(opts.grantedCapabilities),
  });
  // Anything else the create path asks of the database answers nothing.
  const db: any = new Proxy(
    {},
    {
      get: (_t, table) =>
        new Proxy(
          {},
          {
            get: (_u, method) =>
              table === 'device' && method === 'findMany'
                ? findMany
                : table === 'device' && method === 'findUnique'
                  ? findUnique
                  : async () => null,
          },
        ),
    },
  );
  const automation = new AutomationService({
    db,
    gateway: {
      isConnected: () => true,
      supports: () => true,
      sendCommand: async () => ({}),
    } as any,
    networkTunnels: {
      authorizeUse: async () => ({ ok: true, tunnel: TUNNEL }),
      openChannel: () => ({ channelId: 'ch', hosts: TUNNEL.hosts, connected: Promise.resolve() }),
      closeChannel: () => undefined,
      recordUse: async () => undefined,
      refuseAfterAllocation: async (_p: Principal, _id: string, why: string) => {
        refusedAfter.push(why);
      },
    } as any,
    sessions: {
      create: async (_p: Principal, requested: Record<string, unknown>) => {
        creates.push({ ...requested });
        if (opts.refuseCreate) throw new Error('refused by the test');
        return {
          status: 'ALLOCATED',
          sessionId: 'ses_1',
          leaseId: 'lease_1',
          fencingToken: 1n,
          expiresAt: new Date(Date.now() + 60_000),
          device: { id: 'd1', udid: 'iphone-1', nodeId: 'n1', platform: 'ios', host: 'h' },
        };
      },
      end: async (id: string, _org: string, reason: string) => {
        ended.push([id, reason]);
        return true;
      },
    } as any,
    startTimeoutMs: 5_000,
  });
  const ios = (caps: Record<string, unknown> = {}) =>
    automation.newSession(ME, {
      capabilities: {
        alwaysMatch: {
          platformName: 'iOS',
          'appium:automationName': 'XCUITest',
          'xenon:networkTunnel': TUNNEL.id,
          ...caps,
        },
      },
    });
  return { ios, creates, ended, refusedAfter };
}

const SET_UP = ['network.capture', 'network.tunnel'];

describe('AutomationService: a private-network tunnel on an iPhone', () => {
  it('refuses ports, networkProxy false, a simulator and an organisation with no iPhone set up, before any lease', async () => {
    const h = harness({ iphones: [SET_UP], grantedCapabilities: SET_UP });
    const ports = await h.ios({ 'xenon:networkPorts': [3000] });
    expect([ports.status, JSON.parse(ports.body).value.message]).to.deep.equal([
      400,
      'xenon:networkPorts is not available on iOS: the phone sends localhost directly, see docs/adr/0025',
    ]);
    const noProxy = await h.ios({ 'xenon:networkProxy': false });
    expect(noProxy.status).to.equal(400);
    expect(JSON.parse(noProxy.body).value.message).to.match(/xenon:networkProxy .*iOS/);
    const simulator = await h.ios({ 'xenon:deviceType': 'simulator' });
    expect(simulator.status).to.equal(400);
    expect(JSON.parse(simulator.body).value.message).to.match(/simulators/);

    const none = harness({ iphones: [['network.capture'], []], grantedCapabilities: [] });
    const unset = await none.ios();
    expect([unset.status, JSON.parse(unset.body).value.message]).to.deep.equal([
      400,
      'No iPhone here is set up for network tunnels: run xenon-node ios-capture-setup --udid <udid> on its Node (with XENON_IOS_CAPTURE_PRIVATE on) and follow the steps it prints (docs/adr/0025)',
    ]);
    expect(h.creates).to.have.length(0);
    expect(none.creates).to.have.length(0);
  });

  it('asks for an iPhone listing network.tunnel', async () => {
    const h = harness({ iphones: [SET_UP], grantedCapabilities: SET_UP, refuseCreate: true });
    await h.ios({ 'xenon:capabilities': ['network.capture'] }).catch(() => undefined);
    expect(h.creates).to.have.length(1);
    expect(h.creates[0]['xenon:capabilities']).to.deep.equal(['network.capture', 'network.tunnel']);
  });

  it('ends an iOS session whose iPhone does not list network.tunnel', async () => {
    // A set-up iPhone lets the request through; the one granted lost its setup meanwhile.
    const h = harness({ iphones: [SET_UP], grantedCapabilities: ['network.capture'] });
    const reply = await h.ios();
    expect(reply.status).to.equal(500);
    expect(JSON.parse(reply.body).value.message).to.equal(
      'Xenon could not route the tunnel: the iPhone does not serve network tunnels',
    );
    expect(h.refusedAfter).to.deep.equal(['the iPhone does not serve network tunnels']);
    expect(h.ended).to.deep.equal([['ses_1', 'network_tunnel_unsupported']]);
  });
});
