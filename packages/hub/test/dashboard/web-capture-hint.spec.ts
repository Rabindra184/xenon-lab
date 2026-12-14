import { expect } from 'chai';
import { captureHint } from '../../web/src/captureHint';

const text = (h: ReturnType<typeof captureHint>) => [h.lead, h.command, h.rest].join(' ');

describe('What to do about HTTPS a capture could not read (captureHint.ts)', () => {
  it('tells a phone that was never set up to run the setup command, with its serial', () => {
    const hint = captureHint('real_device', '381103b720057ece');
    expect(hint.command).to.equal('xenon-node android-capture-setup --serial 381103b720057ece');
    expect(text(hint)).to.contain('not set up');
  });

  it('tells a set-up phone that the app must trust user certificates', () => {
    const hint = captureHint('user_ca', '381103b720057ece');
    expect(hint.command).to.equal(undefined);
    expect(text(hint)).to.contain('debug-overrides');
    expect(text(hint)).to.contain('Chrome');
  });

  it('sends an iPhone to its certificate trust settings', () => {
    const hint = captureHint('ios_profile', '00008150-000E78612168C01C');
    expect(text(hint)).to.contain('Certificate Trust Settings');
    expect(text(hint)).to.not.contain('android');
  });

  it('says an app that refuses a certificate the emulator trusts pins its certificates', () => {
    expect(text(captureHint('installed', 'emulator-5554'))).to.contain('pins its certificates');
  });

  it('words each emulator the Node could not add the certificate to', () => {
    expect(text(captureHint('android_14_or_later', 'emulator-5554'))).to.contain('Android 14');
    expect(text(captureHint('no_root', 'emulator-5554'))).to.contain('root');
    expect(text(captureHint('install_failed', 'emulator-5554'))).to.contain('again');
  });

  it('falls back to the general advice for an older session or a reason it does not know', () => {
    const general = text(captureHint(null, 'x'));
    expect(general).to.contain('user certificates');
    expect(text(captureHint(undefined, 'x'))).to.equal(general);
    expect(text(captureHint('unknown', 'x'))).to.equal(general);
    expect(text(captureHint('constructor', 'x'))).to.equal(general);
  });

  it('never puts a serial it cannot pass safely into a command', () => {
    expect(captureHint('real_device', 'a b; rm -rf /').command).to.equal(
      'xenon-node android-capture-setup --serial <serial>',
    );
    expect(captureHint('real_device', '--help').command).to.equal(
      'xenon-node android-capture-setup --serial <serial>',
    );
    expect(captureHint('real_device', '192.168.1.5:5555').command).to.contain('192.168.1.5:5555');
  });
});
