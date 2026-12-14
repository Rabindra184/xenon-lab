import { expect } from 'chai';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
  ProtocolError,
  parseAutomationStartResult,
  parseHubMessage,
  parseNodeMessage,
  parseProtocolMessage,
} from '../../src/protocol';

// mocha runs from packages/core; the shared fixtures live at the repo root for the Rust Node too.
const fixtures = path.resolve(process.cwd(), '../../proto/node-v1/fixtures');
const valid = JSON.parse(fs.readFileSync(path.join(fixtures, 'valid.json'), 'utf8')) as any[];
const invalid = JSON.parse(fs.readFileSync(path.join(fixtures, 'invalid.json'), 'utf8')) as {
  why: string;
  message: unknown;
}[];

describe('Node protocol v1', () => {
  valid.forEach((message, index) => {
    it(`accepts valid fixture ${index} (${message.type})`, () => {
      expect(parseProtocolMessage(JSON.stringify(message))).to.deep.equal(message);
    });
  });

  for (const { why, message } of invalid) {
    it(`rejects: ${why}`, () => {
      expect(() => parseProtocolMessage(message)).to.throw(ProtocolError);
    });
  }

  it('reports an unsupported version distinctly from a malformed message', () => {
    const wrongVersion = { protocol_version: 2, seq: 0, type: 'node.heartbeat', payload: {} };
    let error: ProtocolError | undefined;
    try {
      parseProtocolMessage(wrongVersion);
    } catch (e) {
      error = e as ProtocolError;
    }
    expect(error?.code).to.equal('unsupported_version');
    expect(() => parseProtocolMessage('{not json')).to.throw(ProtocolError, /not valid JSON/);
  });

  it('keeps a 64-bit fencing token exact', () => {
    const command = valid.find((m) => m.type === 'command');
    const parsed = parseHubMessage(JSON.stringify(command));
    if (parsed.type !== 'command') throw new Error('expected a command');
    expect(BigInt(parsed.payload.fencing_token)).to.equal(9007199254740993n);
  });

  it('enforces direction', () => {
    const heartbeat = valid.find((m) => m.type === 'node.heartbeat');
    const command = valid.find((m) => m.type === 'command');
    expect(parseNodeMessage(heartbeat).type).to.equal('node.heartbeat');
    expect(() => parseNodeMessage(command)).to.throw(ProtocolError, /cannot be sent by a Node/);
    expect(() => parseHubMessage(heartbeat)).to.throw(ProtocolError, /cannot be sent by the Hub/);
  });

  it("reads automation.start's network answer, applied before Appium (docs/adr/0049)", () => {
    const fixture = valid.find((m) => m.payload?.command_id === 'cmd-automation-network');
    expect(parseAutomationStartResult(fixture.payload.result)?.network).to.deep.equal({
      profile: '3G',
      app_traffic: 'shaped',
      via: 'vpn',
    });
    // UDP loss the agent runs, or why the loss asked for is not running.
    const lossy = valid.find((m) => m.payload?.command_id === 'cmd-automation-network-loss');
    expect(parseAutomationStartResult(lossy.payload.result)?.network?.loss_ppm).to.equal(20_000);
    const console = valid.find(
      (m) => m.payload?.command_id === 'cmd-automation-network-console-loss',
    );
    expect(
      parseAutomationStartResult(console.payload.result)?.network?.loss_not_applied?.reason,
    ).to.equal('console');
    expect(
      parseAutomationStartResult({
        tunnel_id: 't',
        appium_port: 4799,
        network: { profile: '3G', app_traffic: 'shaped', loss_ppm: -1 },
      }),
    ).to.equal(null);
    // An older Node answers without it; an answer that is not device.network's is refused.
    expect(parseAutomationStartResult({ tunnel_id: 't', appium_port: 4799 })?.network).to.equal(
      undefined,
    );
    expect(
      parseAutomationStartResult({
        tunnel_id: 't',
        appium_port: 4799,
        network: { profile: '3G', app_traffic: 'fast' },
      }),
    ).to.equal(null);
  });

  it("reads automation.start's capture CA answer strictly", () => {
    const fixture = valid.find((m) => m.payload?.command_id === 'cmd-automation-capture');
    expect(parseAutomationStartResult(fixture.payload.result)?.capture).to.deep.equal({
      ca: 'not_installed',
      reason: 'no_root',
    });
    const userCa = valid.find((m) => m.payload?.command_id === 'cmd-automation-capture-user-ca');
    expect(parseAutomationStartResult(userCa.payload.result)?.capture).to.deep.equal({
      ca: 'not_installed',
      reason: 'user_ca',
    });
    // An older Node answers without capture.
    expect(parseAutomationStartResult({ tunnel_id: 't', appium_port: 4799 })?.capture).to.equal(
      undefined,
    );
    expect(
      parseAutomationStartResult({ tunnel_id: 't', appium_port: 4799, capture: { ca: 'yes' } }),
    ).to.equal(null);
    // Only the known reasons.
    expect(
      parseAutomationStartResult({
        tunnel_id: 't',
        appium_port: 4799,
        capture: { ca: 'not_installed', reason: 'because' },
      }),
    ).to.equal(null);
    expect(parseAutomationStartResult({ appium_port: 4799 })).to.equal(null);
    expect(parseAutomationStartResult(undefined)).to.equal(null);
  });

  it('generated types are in sync with the schema', () => {
    execFileSync('node', ['scripts/generate-protocol.js', '--check'], { stdio: 'pipe' });
  });
});
