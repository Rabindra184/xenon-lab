import { expect } from 'chai';
import { isReasonCode, showsReason } from '../../web/src/failureModel';

describe('The reason on the Why it failed card (failureModel.ts)', () => {
  const nothingElse = { knownCategory: false, failedTests: 0, failedCommand: false };

  it('tells the Hub’s own codes from a reason in words', () => {
    expect(isReasonCode('test_failed')).to.equal(true);
    expect(isReasonCode(' appium_session_failed ')).to.equal(true);
    expect(isReasonCode('Developer page row missing from General')).to.equal(false);
    expect(isReasonCode('lease expired')).to.equal(false);
    expect(isReasonCode('HTTP 500')).to.equal(false);
  });

  it('always shows a reason in words', () => {
    expect(
      showsReason('lease expired', { knownCategory: true, failedTests: 1, failedCommand: true }),
    ).to.equal(true);
  });

  it('leaves out a code when the category, a failed test or a failed command explains it', () => {
    expect(showsReason('test_failed', { ...nothingElse, knownCategory: true })).to.equal(false);
    expect(showsReason('test_failed', { ...nothingElse, failedTests: 1 })).to.equal(false);
    expect(showsReason('test_failed', { ...nothingElse, failedCommand: true })).to.equal(false);
  });

  it('shows a code when nothing else on the card explains the failure', () => {
    expect(showsReason('test_failed', nothingElse)).to.equal(true);
  });

  it('shows nothing for no reason', () => {
    expect(showsReason(null, nothingElse)).to.equal(false);
    expect(showsReason('  ', nothingElse)).to.equal(false);
  });
});
