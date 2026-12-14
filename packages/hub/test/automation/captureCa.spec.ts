import { expect } from 'chai';
import { captureCaOf } from '../../src/automation/captureCa';

describe('How a capture trusts its CA (captureCa.ts)', () => {
  it("keeps the Node's answer: installed, or why not", () => {
    expect(captureCaOf({ ca: 'installed' }, 'android')).to.equal('installed');
    for (const reason of [
      'real_device',
      'android_14_or_later',
      'no_root',
      'install_failed',
      'user_ca',
    ]) {
      expect(captureCaOf({ ca: 'not_installed', reason } as any, 'Android')).to.equal(reason);
    }
  });

  it("says an iPhone trusts it through its setup's profile, whatever the Node answered", () => {
    expect(captureCaOf(undefined, 'iOS')).to.equal('ios_profile');
    expect(captureCaOf({ ca: 'installed' }, 'ios')).to.equal('ios_profile');
  });

  it('never reads an older or malformed answer as installed, or a reason it does not know', () => {
    expect(captureCaOf(undefined, 'android')).to.equal('unknown');
    expect(captureCaOf({ ca: 'yes' } as any, 'android')).to.equal('unknown');
    expect(captureCaOf({ ca: 'not_installed' }, 'android')).to.equal('unknown');
    expect(captureCaOf({ ca: 'not_installed', reason: 'constructor' } as any, null)).to.equal(
      'unknown',
    );
  });
});
