import { expect } from 'chai';
import { STATUS_BUCKETS } from '../../src/session/RunHistory';
import {
  buildKey,
  buildOfRun,
  padDays,
  runSessionOf,
  sessionOfRun,
  type RawRunSession,
} from '../../web/src/runModel';
import { formatDur } from '../../web/src/format';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');

const raw = (over: Partial<RawRunSession> = {}): RawRunSession => ({
  id: 'ses_1',
  name: 'checkout works',
  status: 'success',
  build: 'nightly-42',
  startedAt: '2026-11-29T11:00:00.000Z',
  endedAt: '2026-11-29T11:02:30.000Z',
  failureReason: null,
  failureCategory: null,
  device: { udid: 'R58M', name: 'Galaxy S21', platform: 'ANDROID', version: '14' },
  recording: false,
  tags: [],
  ...over,
});

describe('Overview sessions from GET /v1/sessions (runModel.ts)', () => {
  it('maps a v1 session onto the row the Overview shows', () => {
    expect(sessionOfRun(raw(), NOW)).to.deep.include({
      id: 'ses_1',
      title: 'checkout works',
      status: 'success',
      build_name: 'nightly-42',
      device_id: 'R58M',
      device_name: 'Galaxy S21',
      device_platform: 'android',
      device_version: '14',
      duration_ms: 150_000,
      started_at: Date.parse('2026-11-29T11:00:00.000Z'),
      failure_category: null,
      failure_reason: null,
    });
  });

  it('counts a running session up to now', () => {
    expect(sessionOfRun(raw({ status: 'running', endedAt: null }), NOW).duration_ms).to.equal(
      3_600_000,
    );
  });

  it('falls back to the id and the udid when the session or device has no name', () => {
    const s = sessionOfRun(
      raw({ name: null, device: { udid: 'R58M', name: null, platform: 'iOS', version: '' } }),
      NOW,
    );
    expect(s.title).to.equal('ses_1');
    expect(s.device_name).to.equal('R58M');
    expect(s.device_platform).to.equal('ios');
  });

  it("reads every status the way the Hub's buckets do", () => {
    for (const status of STATUS_BUCKETS.passed) {
      expect(sessionOfRun(raw({ status }), NOW).status).to.equal('success');
    }
    for (const status of STATUS_BUCKETS.failed) {
      expect(sessionOfRun(raw({ status }), NOW).status).to.equal('failed');
    }
    expect(sessionOfRun(raw({ status: 'running' }), NOW).status).to.equal('running');
    // No verdict keeps its own word rather than reading as a pass or a failure.
    expect(sessionOfRun(raw({ status: 'unmarked' }), NOW).status).to.equal('unmarked');
    // Compared exactly, as the Hub's SQL does.
    expect(sessionOfRun(raw({ status: 'Success' }), NOW).status).to.equal('Success');
  });

  it('keeps the failure reason and category of a failed session', () => {
    const s = sessionOfRun(
      raw({ status: 'error', failureReason: 'no such element', failureCategory: 'locator' }),
      NOW,
    );
    expect(s.failure_reason).to.equal('no such element');
    expect(s.failure_category).to.equal('locator');
  });
});

describe('Overview builds from GET /v1/builds (runModel.ts)', () => {
  const build = {
    name: 'shop · main',
    status: 'failed' as const,
    total: 10,
    passed: 7,
    failed: 2,
    running: 0,
    other: 1,
    startedAt: '2026-11-29T10:00:00.000Z',
    lastActivityAt: '2026-11-29T10:20:00.000Z',
  };

  it('keeps the name, which is what opens a build', () => {
    const b = buildOfRun(build);
    expect(b.name).to.equal('shop · main');
    expect(b.commit).to.equal(null);
    expect(b.author).to.equal(null);
  });

  it('carries the counts and works out the pass rate over all sessions', () => {
    expect(buildOfRun(build)).to.deep.include({
      status: 'failed',
      total: 10,
      passed: 7,
      failed: 2,
      running: 0,
      pass_rate: 70,
    });
  });

  it('times a finished build from its first start to its last activity', () => {
    const b = buildOfRun(build);
    expect(b.started_at).to.equal(Date.parse('2026-11-29T10:00:00.000Z'));
    expect(b.duration_ms).to.equal(20 * 60_000);
  });

  it('gives a running build no duration yet', () => {
    expect(buildOfRun({ ...build, status: 'running', running: 1 }).duration_ms).to.equal(null);
  });

  it('keeps a build with no verdict as other, not failed', () => {
    expect(buildOfRun({ ...build, status: 'other' }).status).to.equal('other');
  });

  it('has a pass rate of 0 with no sessions', () => {
    expect(buildOfRun({ ...build, total: 0, passed: 0, failed: 0, other: 0 }).pass_rate).to.equal(
      0,
    );
  });

  it('keys two runs that share a name apart, by when each started', () => {
    const again = { ...build, startedAt: '2026-11-29T11:00:00.000Z' };
    expect(buildOfRun(build).id).to.not.equal(buildOfRun(again).id);
    expect(buildKey(build)).to.equal(buildOfRun(build).id);
    expect(buildKey(build)).to.equal(buildKey({ ...build }));
  });
});

describe('History sessions from GET /v1/sessions (runModel.ts)', () => {
  it('keeps the stored status and reads the rest of the row', () => {
    expect(runSessionOf(raw({ status: 'error', tags: ['smoke'] }))).to.deep.equal({
      id: 'ses_1',
      name: 'checkout works',
      status: 'error',
      startedAt: Date.parse('2026-11-29T11:00:00.000Z'),
      endedAt: Date.parse('2026-11-29T11:02:30.000Z'),
      udid: 'R58M',
      deviceName: 'Galaxy S21',
      platform: 'android',
      recording: false,
      build: 'nightly-42',
      failureReason: null,
      failureCategory: null,
      version: '14',
      tags: ['smoke'],
      performance: null,
      mine: false,
      origin: 'test',
      captureCa: null,
    });
  });

  it("keeps how a capturing session's device trusted the capture CA, for its Network panel", () => {
    expect(runSessionOf(raw({ captureCa: 'user_ca' })).captureCa).to.equal('user_ca');
  });

  it('keeps the failure category, for the Failure column (docs/adr/0036)', () => {
    expect(runSessionOf(raw({ failureCategory: 'APP_CRASH' })).failureCategory).to.equal(
      'APP_CRASH',
    );
  });

  it('keeps the performance verdict of the row (docs/adr/0035)', () => {
    expect(runSessionOf(raw({ performance: 'breached' })).performance).to.equal('breached');
  });

  it("keeps whether the viewer started it, for the read-only inspector's entry (ADR-0042)", () => {
    expect(runSessionOf(raw({ mine: true })).mine).to.equal(true);
    expect(runSessionOf(raw({})).mine).to.equal(false);
  });
});

describe('Day chart and durations (runModel.ts, format.ts)', () => {
  it('gives every UTC day from the start of the period a bar, empty ones included', () => {
    const days = padDays(
      [
        { day: '2026-11-24', passed: 3, failed: 1 },
        { day: '2026-11-27', passed: 2, failed: 0 },
      ],
      '2026-11-22T12:00:00.000Z',
      NOW,
    );
    expect(days.map((d) => d.day)).to.deep.equal([
      '2026-11-22',
      '2026-11-23',
      '2026-11-24',
      '2026-11-25',
      '2026-11-26',
      '2026-11-27',
      '2026-11-28',
      '2026-11-29',
    ]);
    expect(days[2]).to.deep.equal({ day: '2026-11-24', passed: 3, failed: 1 });
    expect(days[3]).to.deep.equal({ day: '2026-11-25', passed: 0, failed: 0 });
  });

  it('leaves all-time days as they are', () => {
    const daily = [{ day: '2026-01-01', passed: 1, failed: 0 }];
    expect(padDays(daily, undefined, NOW)).to.equal(daily);
  });

  it('shows hours and minutes from an hour, not hundreds of minutes', () => {
    expect(formatDur(42_000)).to.equal('42s');
    expect(formatDur(125_000)).to.equal('2m 5s');
    expect(formatDur(199 * 60_000 + 44_000)).to.equal('3h 19m');
    expect(formatDur(3_600_000)).to.equal('1h 0m');
  });
});
