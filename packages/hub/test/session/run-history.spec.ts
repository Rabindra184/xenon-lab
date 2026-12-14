import { expect } from 'chai';
import {
  RunFilterError,
  bucketOf,
  buildStatus,
  csvCell,
  exportFileName,
  runFilterFromQuery,
  sessionsCsv,
} from '../../src/session/RunHistory';

describe('Session history filters and export', () => {
  it('reads a filter from a query, leaving blanks out', () => {
    expect(
      runFilterFromQuery({
        status: 'failed',
        build: ' nightly ',
        tag: 'smoke',
        device: ' R58M123 ',
        q: '',
        since: '2026-11-20T00:00:00Z',
      }),
    ).to.deep.equal({
      status: 'failed',
      build: 'nightly',
      tag: 'smoke',
      device: 'R58M123',
      since: new Date('2026-11-20T00:00:00Z'),
    });
  });

  it('refuses what is not a filter', () => {
    for (const bad of [
      { status: 'passing' },
      { since: 'yesterday' },
      { build: ['a', 'b'] },
      { q: 'x'.repeat(201) },
      { since: '2026-11-21T00:00:00Z', until: '2026-11-20T00:00:00Z' },
    ]) {
      expect(() => runFilterFromQuery(bad), JSON.stringify(bad)).to.throw(RunFilterError);
    }
  });

  it('reads origin test, manual or all, leaving the default (tests) unset', () => {
    expect(runFilterFromQuery({})).to.not.have.property('origin');
    for (const origin of ['test', 'manual', 'all']) {
      expect(runFilterFromQuery({ origin })).to.deep.equal({ origin });
    }
  });

  it('origin=bogus is 400: refused as a filter, like a repeated origin', () => {
    for (const bad of [{ origin: 'bogus' }, { origin: 'Manual' }, { origin: ['test', 'all'] }]) {
      expect(() => runFilterFromQuery(bad), JSON.stringify(bad)).to.throw(RunFilterError);
    }
  });

  it('buckets every status the legacy path or v1 writes', () => {
    expect(['success', 'passed', 'ended'].map(bucketOf)).to.deep.equal([
      'passed',
      'passed',
      'passed',
    ]);
    expect(['failed', 'error', 'timeout'].map(bucketOf)).to.deep.equal([
      'failed',
      'failed',
      'failed',
    ]);
    expect(bucketOf('running')).to.equal('running');
    expect(bucketOf('unmarked')).to.equal('other');
  });

  it('neutralises spreadsheet formulas, and quotes what CSV needs quoted', () => {
    expect(csvCell('=1+1')).to.equal("'=1+1");
    expect(csvCell('+44 20')).to.equal("'+44 20");
    expect(csvCell('-x')).to.equal("'-x");
    expect(csvCell('@SUM(A1)')).to.equal("'@SUM(A1)");
    expect(csvCell('a,b')).to.equal('"a,b"');
    expect(csvCell('line\nbreak')).to.equal('"line\nbreak"');
    expect(csvCell(-5)).to.equal('-5');
    expect(csvCell(null)).to.equal('');
  });

  it("exports a manual session's result as other, whatever its stored status, with its origin", () => {
    const row = (origin: 'test' | 'manual') => ({
      id: origin,
      name: null,
      status: 'failed',
      build: null,
      startedAt: '2026-11-26T10:00:00.000Z',
      endedAt: '2026-11-26T10:01:00.000Z',
      failureReason: 'lease expired',
      device: { udid: 'pixel', name: 'Pixel', platform: 'android', version: '17' },
      recording: false,
      tags: [],
      origin,
      captureCa: null,
    });
    const [header, test, manual] = sessionsCsv([row('test'), row('manual')])
      .trim()
      .split('\r\n');
    expect(header.endsWith(',performance,origin')).to.equal(true);
    expect(test).to.contain(',failed,failed,lease expired,');
    expect(test.endsWith(',test')).to.equal(true);
    expect(manual).to.contain(',failed,other,lease expired,');
    expect(manual.endsWith(',manual')).to.equal(true);
  });

  it('names an export file without the raw build name', () => {
    const at = new Date('2026-11-26T10:00:00Z');
    expect(exportFileName(undefined, 'csv', at)).to.equal('sessions-2026-11-26.csv');
    expect(exportFileName('release/1.2 "rc"\r\n', 'json', at)).to.equal(
      'build-release-1.2-rc-2026-11-26.json',
    );
    expect(exportFileName('../..', 'csv', at)).to.equal('sessions-2026-11-26.csv');
  });
});

describe("A build's verdict", () => {
  const sessions = (running: number, failed: number, passed: number) => ({
    running,
    failed,
    passed,
  });
  const tests = (t: Partial<Record<'total' | 'running' | 'failed' | 'passed', number>>) => ({
    total: 0,
    running: 0,
    failed: 0,
    passed: 0,
    ...t,
  });

  it('comes from its sessions when it has no test cases', () => {
    expect(buildStatus(sessions(0, 2, 10), null)).to.equal('failed');
    expect(buildStatus(sessions(0, 0, 3), null)).to.equal('passed');
    expect(buildStatus(sessions(0, 0, 0), null)).to.equal('other');
  });

  it('is passed when every test passed, even if the suite failed a session on purpose', () => {
    expect(buildStatus(sessions(0, 2, 10), tests({ total: 10, passed: 10 }))).to.equal('passed');
  });

  it('is failed when a test failed, whatever its sessions say', () => {
    expect(buildStatus(sessions(0, 0, 4), tests({ total: 4, passed: 3, failed: 1 }))).to.equal(
      'failed',
    );
  });

  it('is running while a session runs, before any verdict', () => {
    expect(buildStatus(sessions(1, 0, 0), tests({ total: 2, failed: 1 }))).to.equal('running');
  });

  it('is not held running by a test attempt left running after its sessions ended', () => {
    expect(buildStatus(sessions(0, 0, 3), tests({ total: 2, running: 1, passed: 1 }))).to.equal(
      'passed',
    );
  });

  it('falls back to its sessions when its tests were all skipped, not run or unknown', () => {
    expect(buildStatus(sessions(0, 1, 0), tests({ total: 2 }))).to.equal('failed');
    expect(buildStatus(sessions(0, 0, 2), tests({ total: 2 }))).to.equal('passed');
    expect(buildStatus(sessions(0, 0, 0), tests({ total: 2 }))).to.equal('other');
  });
});
