import { expect } from 'chai';
import { visionCommandOf } from '../../src/automation/AutomationService';
import {
  asksAppInstall,
  debugLevel,
  emulatorOnlyScript,
  installsApp,
  pluginText,
  pluginVerdict,
  translatePluginCapabilities,
  xenonScript,
  xenonScriptKind,
} from '../../src/automation/pluginCompat';
import {
  airplaneArgument,
  airplaneRefusal,
  requestedAirplane,
} from '../../src/automation/networkProfiles';
import { captureRefusal } from '../../src/automation/networkCapture';

const translate = (caps: Record<string, unknown>) => translatePluginCapabilities(caps);

describe('Capabilities written for the Xenon plugin', () => {
  it('removes every credential from xe:options and its xenon:options alias, keeping the rest', () => {
    const { capabilities } = translate({
      'xe:options': { accessKey: 'ak', token: 'tk', sessionToken: 'st', build: 'nightly' },
      'xenon:options': { leaseToken: 'lt', name: 'Checkout' },
    });
    expect(capabilities['xe:options']).to.deep.equal({ build: 'nightly' });
    expect(capabilities['xenon:options']).to.deep.equal({ name: 'Checkout' });
    expect(JSON.stringify(capabilities)).to.not.match(/"(ak|tk|st|lt)"/);
  });

  it('reads the build and the name in every spelling the plugin accepts', () => {
    for (const caps of [
      { 'xe:build': 'b', 'xe:name': 'n' },
      { 'xe:buildName': 'b', 'xe:sessionName': 'n' },
      { 'appium:build': 'b', 'appium:session_name': 'n' },
      { 'xe:options': { build: 'b', sessionName: 'n' } },
      { 'xenon:options': { buildName: 'b', name: 'n' } },
    ]) {
      expect(translate(caps).capabilities).to.include({ 'xenon:build': 'b', 'xenon:name': 'n' });
    }
  });

  it("prefers the xe: spelling over xe:options, and the Hub's own name over both", () => {
    expect(
      translate({ 'xe:build': 'flat', 'xe:options': { build: 'nested' } }).capabilities[
        'xenon:build'
      ],
    ).to.equal('flat');
    expect(
      translate({ 'xenon:build': 'own', 'xe:build': 'flat' }).capabilities['xenon:build'],
    ).to.equal('own');
    expect(
      translate({ 'xe:options': { build: 'xe' }, 'xenon:options': { build: 'alias' } })
        .capabilities['xenon:build'],
    ).to.equal('xe');
  });

  it('turns the plugin\'s switches into the Hub\'s, on only for true or "true"', () => {
    const { capabilities } = translate({
      'xe:recordVideo': 'true',
      'xe:screenshot_on_failure': 'yes',
      'xe:options': { saveDeviceLogs: false },
    });
    expect(capabilities).to.include({
      'xenon:record': true,
      'xenon:failureScreenshots': false,
      'xenon:deviceLogs': false,
    });
  });

  it("leaves the Hub's defaults alone when a switch is not sent", () => {
    const { capabilities } = translate({ platformName: 'Android' });
    expect(capabilities).to.deep.equal({ platformName: 'Android' });
  });

  it("reads the plugin's interceptor in both its forms as network capture (docs/adr/0034)", () => {
    const capture = (caps: Record<string, unknown>) =>
      translate(caps).capabilities['xenon:networkCapture'];
    expect(
      capture({ 'xe:interceptor': { captureBodies: 'false', bufferSize: 50, mocks: [{ m: 1 }] } }),
    ).to.deep.equal({ captureBodies: false, bufferSize: 50, mocks: [{ m: 1 }] });
    expect(capture({ 'xe:interceptor': true })).to.deep.equal({});
    expect(capture({ 'xe:interceptor': { enabled: false } })).to.equal(undefined);
    expect(
      capture({
        'xe:interceptor_enabled': 'true',
        'xe:interceptor_buffer_size': '20',
        'xe:interceptorIncludeHosts': 'a.com, *.b.com',
      }),
    ).to.deep.equal({ bufferSize: 20, includeHosts: ['a.com', '*.b.com'] });
    expect(translate({ 'xe:interceptor': {} }).refusals).to.deep.equal([]);
  });

  it("reads the plugin's network profile in every spelling it reads (docs/adr/0032)", () => {
    for (const caps of [
      { 'xe:networkProfile': '3G' },
      { 'xe:network_profile': '3G' },
      { 'appium:networkProfile': '3G' },
      { networkProfile: '3G' },
      { 'xe:options': { network_profile: '3G' } },
      { 'xenon:options': { networkProfile: '3G' } },
    ]) {
      const { capabilities, refusals } = translate(caps);
      expect(refusals).to.deep.equal([]);
      expect(capabilities['xenon:networkProfile'], JSON.stringify(caps)).to.equal('3G');
    }
  });

  it('refuses what the Hub cannot do rather than run the test without it', () => {
    expect(translate({ 'xe:options': { leaseId: '' } }).refusals[0]).to.contain('leaseId');
  });

  it("names the SDK lease a session runs on, and drops the lease's token", () => {
    const { capabilities, refusals } = translate({
      'xe:options': { leaseId: 'l1', leaseToken: 'secret-token', leaseMember: 1 },
    });
    expect(refusals).to.deep.equal([]);
    expect(capabilities['xenon:lease']).to.equal('l1');
    expect(capabilities['xenon:leaseMember']).to.equal(1);
    expect(JSON.stringify(capabilities)).to.not.contain('secret-token');
    expect(translate({ 'xe:options': { leaseId: 42 } }).refusals[0]).to.contain('leaseId');
  });

  it("translates the plugin's device choice into the Hub's selectors", () => {
    const { capabilities, refusals } = translate({
      'appium:tags': 'lab-row-3, smoke',
      'appium:udids': 'pixel-1',
      'appium:deviceAvailabilityTimeout': '90000',
    });
    expect(refusals).to.deep.equal([]);
    expect(capabilities['xenon:tags']).to.deep.equal(['lab-row-3', 'smoke']);
    expect(capabilities['xenon:udids']).to.deep.equal(['pixel-1']);
    expect(capabilities['xenon:queueTimeoutMs']).to.equal(90000);
  });

  it('translates OS bounds, a host filter and iPhone or iPad into selectors', () => {
    const { capabilities, refusals } = translate({
      'appium:udids': 'a, b',
      'appium:minSDK': 14,
      'appium:maxSDK': '17.4',
      'appium:filterByHost': '10.0.0.5',
      'appium:iPhoneOnly': true,
    });
    expect(refusals).to.deep.equal([]);
    expect(capabilities).to.deep.include({
      'xenon:udids': ['a', 'b'],
      'xenon:minVersion': '14',
      'xenon:maxVersion': '17.4',
      'xenon:nodeHost': '10.0.0.5',
      'xenon:deviceClass': 'phone',
    });
    // As in the plugin: the iPad wins when both are set, and "false" sets neither.
    expect(
      translate({ 'appium:iPhoneOnly': true, 'appium:iPadOnly': 'true' }).capabilities[
        'xenon:deviceClass'
      ],
    ).to.equal('tablet');
    expect(translate({ 'appium:iPhoneOnly': false }).capabilities).to.not.have.property(
      'xenon:deviceClass',
    );
  });

  it('asks for a simulator for a simulator build and a real iPhone for an IPA, as the plugin does', () => {
    const type = (caps: Record<string, unknown>) =>
      translate(caps).capabilities['xenon:deviceType'];
    expect(type({ platformName: 'iOS', 'appium:app': '/builds/App.app' })).to.equal('simulator');
    expect(type({ platformName: 'iOS', 'appium:app': 'https://x/App.zip?sig=1' })).to.equal(
      'simulator',
    );
    expect(type({ platformName: 'iOS', 'appium:app': '/builds/App.ipa' })).to.equal('real');
    // An APK runs on emulators and phones alike; a bundle id names no build.
    expect(type({ platformName: 'Android', 'appium:app': '/builds/app.apk' })).to.equal(undefined);
    expect(type({ platformName: 'iOS', 'appium:bundleId': 'com.example' })).to.equal(undefined);
    // An explicit choice wins.
    expect(
      type({ platformName: 'iOS', 'appium:app': 'App.app', 'xenon:deviceType': 'real' }),
    ).to.equal('real');
  });

  it('lets a null field of xe:options leave the xenon:options value standing', () => {
    const caps = translate({
      'xe:options': { healingTiers: null, build: undefined },
      'xenon:options': { healingTiers: [1, 2], build: 'b7' },
    }).capabilities;
    expect(caps['xenon:healingTiers']).to.deep.equal([1, 2]);
    expect(caps['xenon:build']).to.equal('b7');
  });

  it('names what it read and ignored', () => {
    const { ignored, refusals } = translate({
      'xe:options': { maskInput: true, healingTiers: [1, 2, 4] },
    });
    expect(refusals).to.deep.equal([]);
    // Every healing tier is built now (ADR-0047): only maskInput is ignored.
    expect(ignored).to.have.length(1);
    expect(ignored.join()).to.contain('maskInput');
    expect(ignored.join()).to.not.contain('healingTiers');
  });

  it("translates the plugin's debug log switch, and leaves it out when unsaid", () => {
    expect(translate({ 'xe:debugLog': true }).capabilities['xenon:debugLog']).to.equal(true);
    expect(
      translate({ 'xe:options': { save_debug_logs: 'false' } }).capabilities['xenon:debugLog'],
    ).to.equal(false);
    expect(translate({}).capabilities).to.not.have.property('xenon:debugLog');
  });

  it("translates the plugin's screenshot on every command, and leaves it out when unsaid", () => {
    expect(
      translate({ 'xe:screenshotOnEveryCommand': true }).capabilities[
        'xenon:screenshotOnEveryCommand'
      ],
    ).to.equal(true);
    expect(
      translate({ 'xe:options': { screenshotOnEveryCommand: false } }).capabilities[
        'xenon:screenshotOnEveryCommand'
      ],
    ).to.equal(false);
    expect(translate({}).capabilities).to.not.have.property('xenon:screenshotOnEveryCommand');
  });

  it("reads the plugin's team as xenon:team, an options field first (ADR-0038)", () => {
    expect(translate({ 'xe:teamId': 't1' }).capabilities['xenon:team']).to.equal('t1');
    expect(translate({ team_id: 't2' }).capabilities['xenon:team']).to.equal('t2');
    expect(
      translate({ 'xe:team': 'flat', 'xe:options': { teamId: 'from-options' } }).capabilities[
        'xenon:team'
      ],
    ).to.equal('from-options');
    // The Hub's own name, when sent, is left as it is.
    expect(
      translate({ 'xenon:team': 'own', 'xe:options': { team: 'other' } }).capabilities[
        'xenon:team'
      ],
    ).to.equal('own');
    expect(translate({ 'xe:team': '' }).capabilities).to.not.have.property('xenon:team');
  });

  it('does not change the capabilities it was given', () => {
    const sent = { 'xe:options': { token: 'tk', build: 'b' } };
    translate(sent);
    expect(sent).to.deep.equal({ 'xe:options': { token: 'tk', build: 'b' } });
  });
});

describe('Execute commands written for the Xenon plugin', () => {
  it("answers a test's own start and end itself, under xenon: and xe:", () => {
    expect(xenonScriptKind('xenon: startTest')).to.equal('startTest');
    expect(xenonScriptKind('xe:endTest')).to.equal('endTest');
    expect(
      xenonScript(JSON.stringify({ script: 'xenon: startTest', args: [{ testCase: 'A#b' }] })),
    ).to.deep.equal({ kind: 'startTest', args: [{ testCase: 'A#b' }] });
    // Only the name alone after its prefix.
    expect(xenonScriptKind('xenon: startTests')).to.equal(null);
  });

  it("answers the plugin's vision scripts itself, under xe: and xenon: (ADR-0041)", () => {
    const script = (s: string) => JSON.stringify({ script: s, args: [{ text: 'OK' }] });
    expect(xenonScript(script('xe:smartTap'))).to.deep.equal({
      kind: 'smartTap',
      args: [{ text: 'OK' }],
    });
    expect(xenonScript(script('xenon: uiInventory'))?.kind).to.equal('uiInventory');
    expect(xenonScript(script('xe:assertVisualState'))?.kind).to.equal('assertVisualState');
    // Appium's own scripts still go to Appium.
    expect(xenonScript(script('mobile: scroll'))).to.equal(null);
  });

  it("takes the plugin's vision routes, AI finds and virtual elements from Appium", () => {
    expect(visionCommandOf('POST', '/xenon/smart-tap', '{"text":"OK"}')).to.deep.equal({
      kind: 'route',
      route: 'smartTap',
      payload: { text: 'OK' },
    });
    expect(visionCommandOf('GET', '/xenon/omni-scan', undefined)).to.deep.include({
      route: 'omniScan',
    });
    expect(visionCommandOf('POST', '/xenon/verify-locator', '{}')).to.deep.include({
      route: 'verifyLocator',
    });
    // A route under the wrong method is not the plugin's.
    expect(visionCommandOf('GET', '/xenon/smart-tap', undefined)).to.equal(null);
    expect(
      visionCommandOf(
        'POST',
        '/elements',
        JSON.stringify({ using: '-custom:ai-text', value: 'Sign in' }),
      ),
    ).to.deep.equal({ kind: 'find', strategy: '-custom:ai-text', selector: 'Sign in', many: true });
    expect(
      visionCommandOf('POST', '/element', JSON.stringify({ using: 'id', value: 'x' })),
    ).to.equal(null);
    expect(visionCommandOf('GET', '/element/omni_ocr_1_abc/text', undefined)).to.deep.include({
      kind: 'element',
      id: 'omni_ocr_1_abc',
      command: '/text',
    });
    expect(visionCommandOf('GET', '/element/0042/text', undefined)).to.equal(null);
  });

  it('recognises the session-detail commands under xenon: and xe:', () => {
    for (const kind of [
      'setSessionStatus',
      'setSessionName',
      'addTag',
      'debug',
      'captureEvidence',
    ]) {
      expect(xenonScript(JSON.stringify({ script: `xenon: ${kind}`, args: ['x'] }))).to.deep.equal({
        kind,
        args: ['x'],
      });
      expect(xenonScript(JSON.stringify({ script: `xe:${kind}` }))).to.deep.equal({
        kind,
        args: [],
      });
    }
    expect(xenonScript('{"script":"xenon: flyAway"}')).to.equal(null);
    expect(xenonScript('{"script":"xenon: debug; evil()"}')).to.equal(null);
  });

  it("reads a debug line's level, naming none as null and refusing an unknown word", () => {
    expect(debugLevel(['Reached the payment screen'])).to.equal(null);
    expect(debugLevel([{ message: 'x' }])).to.equal(null);
    expect(debugLevel([{ message: 'x', level: '' }])).to.equal(null);
    expect(debugLevel([{ message: 'x', level: 'debug' }])).to.equal('debug');
    expect(debugLevel([{ message: 'x', level: ' INFO ' }])).to.equal('info');
    expect(debugLevel([{ message: 'x', level: 'Warning' }])).to.equal('warn');
    expect(debugLevel([{ message: 'x', level: 'error' }])).to.equal('error');
    expect(debugLevel([{ message: 'x', level: 'fatal' }])).to.equal(undefined);
    expect(debugLevel([{ message: 'x', level: 3 }])).to.equal(undefined);
    // The level is a field of the one object, never a second argument.
    expect(debugLevel(['x', 'error'])).to.equal(null);
  });

  it("answers the autowait commands itself, and the appium-wait-plugin's two names for them", () => {
    const script = (s: string) => JSON.stringify({ script: s, args: [{ enabled: true }] });
    expect(xenonScript(script('xe:setAutowaitProperties'))).to.deep.equal({
      kind: 'setAutowaitProperties',
      args: [{ enabled: true }],
    });
    expect(xenonScript(script('xenon: getAutowaitProperties'))?.kind).to.equal(
      'getAutowaitProperties',
    );
    // Marked as the wait plugin's: its set turns autowait on, as loading that plugin did.
    expect(xenonScript(script('plugin: setWaitPluginProperties'))).to.deep.equal({
      kind: 'setAutowaitProperties',
      args: [{ enabled: true }],
      waitPlugin: true,
    });
    expect(xenonScript(script('xe:setAutowaitProperties'))).to.not.have.property('waitPlugin');
    expect(xenonScript(script('plugin:getWaitPluginProperties'))?.kind).to.equal(
      'getAutowaitProperties',
    );
    // Only those two: any other plugin: script is not the Hub's and goes on to Appium.
    for (const other of [
      'plugin: somethingElse',
      'plugin: setSessionName',
      'plugin: setAutowaitProperties',
      'plugin: setWaitPluginProperties; evil()',
      'xe: setWaitPluginProperties',
    ]) {
      expect(xenonScript(script(other)), other).to.equal(null);
    }
  });

  it("answers Xenon's own setAirplaneMode itself, with { enabled } or a bare boolean", () => {
    expect(
      xenonScript(JSON.stringify({ script: 'xenon: setAirplaneMode', args: [{ enabled: true }] })),
    ).to.deep.equal({ kind: 'setAirplaneMode', args: [{ enabled: true }] });
    expect(xenonScript(JSON.stringify({ script: 'xe:setAirplaneMode' }))?.kind).to.equal(
      'setAirplaneMode',
    );
    expect(airplaneArgument([{ enabled: false }])).to.equal(false);
    expect(airplaneArgument([true])).to.equal(true);
    expect(airplaneArgument([{ enabled: 'true' }])).to.equal(true);
    expect(airplaneArgument(['false'])).to.equal(false);
    expect(airplaneArgument([{ enabled: 'yes' }])).to.equal(null);
    expect(airplaneArgument([1])).to.equal(null);
    expect(airplaneArgument([])).to.equal(null);
    expect(requestedAirplane({ 'xenon:airplaneMode': 'true' })).to.equal(true);
    expect(requestedAirplane({})).to.equal(false);
    expect(requestedAirplane({ 'xenon:airplaneMode': 1 })).to.have.property('refusal');
    expect(airplaneRefusal('iOS', undefined)).to.contain('iPhone');
    expect(airplaneRefusal('Android', 't1')).to.contain('xenon:networkTunnel');
    expect(airplaneRefusal('Android', undefined)).to.equal(null);
    expect(captureRefusal({ platformName: 'Android', 'xenon:airplaneMode': true })).to.contain(
      'xenon:airplaneMode',
    );
    expect(captureRefusal({ platformName: 'Android', 'xenon:airplaneMode': false })).to.equal(null);
    // An iPhone is no longer refused for being one; the capability decides which device is matched.
    expect(captureRefusal({ platformName: 'iOS' })).to.equal(null);
    expect(captureRefusal({ 'appium:platformName': 'iOS' })).to.equal(null);
    expect(captureRefusal({ platformName: 'iOS', 'xenon:deviceType': 'simulator' })).to.contain(
      'simulators',
    );
    expect(captureRefusal({ platformName: 'iOS', 'xenon:deviceType': 'real' })).to.equal(null);
    expect(captureRefusal({ platformName: 'iOS', 'xenon:networkProfile': 'Offline' })).to.contain(
      'Offline',
    );
    expect(captureRefusal({ platformName: 'iOS', 'xenon:airplaneMode': true })).to.contain(
      'xenon:airplaneMode',
    );
  });

  it('reads a verdict as an object or as two arguments, in any case', () => {
    expect(pluginVerdict([{ status: 'FAILED', reason: ' declined ' }])).to.deep.equal({
      result: 'failed',
      reason: 'declined',
    });
    expect(pluginVerdict(['Success'])).to.deep.equal({ result: 'success', reason: null });
    expect(pluginVerdict(['passed', 'ok'])).to.deep.equal({ result: 'success', reason: 'ok' });
    expect(pluginVerdict(['maybe'])).to.equal(null);
    expect(pluginVerdict([])).to.equal(null);
  });

  it("reads a command's text bare or in its field", () => {
    expect(pluginText(['smoke'], 'tag')).to.equal('smoke');
    expect(pluginText([{ tag: ' smoke ' }], 'tag')).to.equal('smoke');
    expect(pluginText([{ name: 'x' }], 'tag')).to.equal(null);
    expect(pluginText([''], 'tag')).to.equal(null);
  });
});

describe('App installs Appium would make (ADR-0039)', () => {
  it('sees appium:app and appium:otherApps, set to anything', () => {
    expect(asksAppInstall({ 'appium:app': '/b/Shop.app' })).to.equal(true);
    expect(asksAppInstall({ 'appium:otherApps': ['/b/A.app'] })).to.equal(true);
    expect(asksAppInstall({ 'appium:bundleId': 'com.example.Shop' })).to.equal(false);
    expect(asksAppInstall({ 'appium:app': '' })).to.equal(false);
    // Every spelling Appium reads: bare names it prefixes, and `appium:options` it lifts.
    expect(asksAppInstall({ app: '/b/Shop.app' })).to.equal(true);
    expect(asksAppInstall({ otherApps: ['/b/A.app'] })).to.equal(true);
    expect(asksAppInstall({ 'appium:options': { app: 'https://x/Evil.app.zip' } })).to.equal(true);
    expect(asksAppInstall({ 'appium:options': { 'appium:otherApps': ['/b/A.app'] } })).to.equal(
      true,
    );
    expect(asksAppInstall({ options: { app: '/b/Shop.app' } })).to.equal(true);
    expect(asksAppInstall({ 'appium:options': { bundleId: 'com.example.Shop' } })).to.equal(false);
    expect(asksAppInstall({ 'appium:options': 'app' })).to.equal(false);
  });

  it('sees mobile: installApp, sync or async, in any spacing, and the install route', () => {
    const run = (script: string) => JSON.stringify({ script, args: [] });
    expect(installsApp('POST', '/execute/sync', run('mobile: installApp'))).to.equal(true);
    expect(installsApp('POST', '/execute/async', run('mobile:installapp'))).to.equal(true);
    expect(installsApp('POST', '/execute/sync', run(' mobile :  installApp '))).to.equal(true);
    expect(installsApp('POST', '/appium/device/install_app', '{}')).to.equal(true);
    expect(installsApp('POST', '/execute/sync', run('mobile: launchApp'))).to.equal(false);
    expect(installsApp('POST', '/execute/sync', 'not json')).to.equal(false);
    expect(installsApp('GET', '/execute/sync', run('mobile: installApp'))).to.equal(false);
  });

  it('names an emulator-only mobile: script on a real Android phone, and nothing else (ADR-0055)', () => {
    const run = (script: string) => JSON.stringify({ script, args: [{ fingerprintId: 1 }] });
    const phone = { platform: 'Android', deviceType: 'real' };
    expect(emulatorOnlyScript(phone, 'POST', '/execute/sync', run('mobile: fingerprint'))).to.equal(
      'mobile: fingerprint',
    );
    expect(
      emulatorOnlyScript(
        phone,
        'POST',
        '/execute/async',
        run(' mobile:injectemulatorcameraimage '),
      ),
    ).to.equal('mobile: injectemulatorcameraimage');
    expect(emulatorOnlyScript(phone, 'POST', '/execute/sync', run('mobile: sendSms'))).to.not.equal(
      null,
    );
    // What a phone can do, the same script on an emulator, and iOS (XCUITest says it itself).
    expect(emulatorOnlyScript(phone, 'POST', '/execute/sync', run('mobile: changePermissions'))).to
      .be.null;
    expect(
      emulatorOnlyScript(
        { platform: 'android', deviceType: 'emulator' },
        'POST',
        '/execute/sync',
        run('mobile: fingerprint'),
      ),
    ).to.be.null;
    expect(
      emulatorOnlyScript(
        { platform: 'iOS', deviceType: 'real' },
        'POST',
        '/execute/sync',
        run('mobile: enrollBiometric'),
      ),
    ).to.be.null;
    expect(emulatorOnlyScript(phone, 'POST', '/execute/sync', 'not json')).to.be.null;
    expect(emulatorOnlyScript(phone, 'POST', '/element', run('mobile: fingerprint'))).to.be.null;
  });
});
