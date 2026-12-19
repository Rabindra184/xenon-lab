import { expect } from 'chai';
import { CHANGES } from '../../src/testcases/comparison';
import {
  CHANGE_KEYS,
  buildNotes,
  changeKey,
  changeOptions,
  changeSummary,
  changeWord,
  matchedWords,
  percent,
  refusalOf,
  sameAsRow,
  sectionOf,
  warningWords,
} from '../../web/src/testInsightsModel';
import type { ComparedVerdict, ComparisonRow } from '../../web/src/testInsightsModel';
import { readListAgain } from '../../web/src/testResultsModel';

const side = (status: string, over: Partial<ComparedVerdict> = {}): ComparedVerdict => ({
  attemptId: 'a1',
  attempt: 1,
  status,
  durationMs: 1000,
  flaky: false,
  ...over,
});
const row = (
  change: ComparisonRow['change'],
  before: string | null,
  after: string | null,
): ComparisonRow => ({
  testCase: 'Shop#checkout',
  variant: 'android',
  change,
  before: before === null ? null : side(before),
  after: after === null ? null : side(after),
});

describe('comparing two builds on the dashboard (web/src/testInsightsModel)', () => {
  it('knows the same changes as the Hub, and reads no other from an address', () => {
    expect([...CHANGE_KEYS]).to.deep.equal([...CHANGES]);
    expect(changeKey('recovered')).to.equal('recovered');
    for (const raw of [null, undefined, '', 'Recovered', 'constructor', 'newly_skipped']) {
      expect(changeKey(raw), String(raw)).to.equal(null);
    }
  });

  it("keeps each section one unbroken run in the Hub's order of rows", () => {
    const inOrder = [
      row('new_failure', 'passed', 'failed'),
      row('added', null, 'failed'),
      row('still_failing', 'failed', 'failed'),
      row('incomparable', 'passed', 'skipped'),
      row('not_observed', 'passed', null),
      row('recovered', 'failed', 'passed'),
      row('added', null, 'passed'),
      row('still_passing', 'passed', 'passed'),
    ].map(sectionOf);
    expect(inOrder).to.deep.equal([
      'attention',
      'attention',
      'attention',
      'coverage',
      'coverage',
      'improvements',
      'rest',
      'rest',
    ]);
  });

  it('calls a test with no attempt not observed, apart from one that was not run', () => {
    expect(changeWord(row('not_observed', 'passed', null))).to.equal('Not observed');
    expect(changeWord(row('incomparable', 'passed', 'not_run'))).to.equal('Newly not run');
  });

  it('calls a skip new only when the baseline had a verdict, as the Hub counts it', () => {
    expect(changeWord(row('incomparable', 'failed', 'skipped'))).to.equal('Newly skipped');
    expect(changeWord(row('incomparable', 'skipped', 'skipped'))).to.equal('No verdict to compare');
    expect(changeWord(row('incomparable', 'skipped', 'passed'))).to.equal('No verdict to compare');
  });

  const counts = {
    keys: 9,
    changes: {
      newFailure: 1,
      stillFailing: 0,
      recovered: 1,
      stillPassing: 1,
      added: 3,
      notObserved: 1,
      incomparable: 2,
    },
    subcounts: { addedFailed: 1, newlySkipped: 1, newlyNotRun: 0, otherIncomparable: 1 },
  };

  it('counts every test once across the sections', () => {
    const summary = changeSummary(counts);
    expect(summary.map((s) => s.section)).to.deep.equal([
      'attention',
      'coverage',
      'improvements',
      'rest',
    ]);
    const all = summary.flatMap((s) => s.parts);
    expect(all.reduce((n, p) => n + p.count, 0)).to.equal(counts.keys);
    expect(all.some((p) => p.count === 0)).to.equal(false);
  });

  it('offers only the changes the Hub filters by', () => {
    const keys = changeOptions(counts).map(([k]) => k);
    expect(keys[0]).to.equal('');
    expect(keys.slice(1)).to.have.members([...CHANGES]);
  });

  it('never rounds a rate to all or none', () => {
    expect(percent(1)).to.equal('100%');
    expect(percent(0)).to.equal('0%');
    expect(percent(0.9999)).to.equal('99.9%');
    expect(percent(0.0001)).to.equal('under 0.1%');
    expect(percent(2 / 3)).to.equal('66.7%');
  });

  it('compares pass rates over the tests with a verdict in both builds, when there are any', () => {
    const matched = {
      keys: 4,
      baselinePassed: 2,
      currentPassed: 1,
      baselinePassRate: 0.5,
      currentPassRate: 0.25,
      passRateChange: -0.25,
    };
    expect(matchedWords(matched)).to.contain('50% passed before, 25% now (down 25 points)');
    const hundred = { ...matched, keys: 100, baselinePassRate: 0.9, currentPassRate: 0.91 };
    expect(matchedWords({ ...hundred, baselinePassed: 90, currentPassed: 91 })).to.match(
      /\(up 1 point\)$/,
    );
    expect(
      matchedWords({ ...matched, keys: 0, baselinePassRate: null, currentPassRate: null }),
    ).to.equal('No test has a verdict in both builds');
  });

  it('says a build is both running and incomplete when it is', () => {
    expect(buildNotes({ active: true, incomplete: true })).to.have.length(2);
    expect(buildNotes({ active: false, incomplete: false })).to.deep.equal([]);
  });

  it('leaves out a warning it does not know', () => {
    expect(warningWords(['unknown_repository', 'toString', 'later_one'])).to.have.length(1);
  });

  describe('a comparison that is not answered', () => {
    const refused = (status: number, code?: string) =>
      refusalOf({ status, code, message: `HTTP ${status}` }).kind;

    it('tells a build that is gone from a Hub without the route', () => {
      expect(refused(404, 'unknown_build')).to.equal('unavailable');
      expect(refused(404)).to.equal('older_hub');
      expect(refused(404, 'Not found')).to.equal('older_hub');
    });

    it('asks for another baseline, a yes, or another try', () => {
      expect(refused(409, 'ambiguous_build')).to.equal('other_baseline');
      expect(refused(400, 'same_build')).to.equal('other_baseline');
      expect(refused(400, 'different_repository')).to.equal('different_repository');
      expect(refused(503, 'busy')).to.equal('retry');
      expect(refusalOf({ message: 'Failed to fetch' })).to.deep.equal({
        kind: 'retry',
        message: 'Failed to fetch',
      });
    });
  });

  describe('the attempts a row opens on', () => {
    const variant = (over: object = {}, attempt: object = {}) =>
      ({
        variant: 'android',
        status: 'failed',
        flaky: false,
        attempts: [
          { id: 'a0', attempt: 1 },
          { id: 'a1', attempt: 2, ...attempt },
        ],
        ...over,
      }) as any;
    const shown = side('failed', { attempt: 2 });

    it('are the ones it was classified by', () => {
      expect(sameAsRow(shown, variant())).to.equal(true);
      expect(sameAsRow(null, null)).to.equal(true);
    });

    it('are not when a retry, a late verdict, or an attempt since gone or come says otherwise', () => {
      expect(sameAsRow(shown, variant({}, { id: 'a2' }))).to.equal(false);
      expect(sameAsRow(shown, variant({}, { attempt: 3 }))).to.equal(false);
      expect(sameAsRow(shown, variant({ status: 'passed' }))).to.equal(false);
      expect(sameAsRow(shown, variant({ flaky: true }))).to.equal(false);
      expect(sameAsRow(shown, null)).to.equal(false);
      expect(sameAsRow(null, variant())).to.equal(false);
    });
  });

  describe('a list read again from its start', () => {
    const moved = new Error('moved');
    const pages = (total: number, failures: number) => {
      const asked: number[] = [];
      let left = failures;
      return {
        asked,
        fetch: async ({ cursor, limit }: { cursor: string | null; limit: number }) => {
          if (cursor && left-- > 0) throw moved;
          asked.push(limit);
          const from = Number(cursor ?? 0);
          const items = Array.from(
            { length: Math.max(0, Math.min(limit, total - from)) },
            (_, i) => from + i,
          );
          const next = from + items.length < total ? String(from + items.length) : null;
          return { items, next, read: asked.length };
        },
      };
    };

    it('keeps the first page of the reading that held, and as many rows as were asked for', async () => {
      const p = pages(500, 1);
      const got = await readListAgain(
        p.fetch,
        (x) => x.items,
        250,
        (e) => e === moved,
      );
      expect(got.rows).to.deep.equal(Array.from({ length: 250 }, (_, i) => i));
      expect(got.next).to.equal('250');
      // The first reading's page is dropped with its rows.
      expect(got.first.read).to.equal(2);
    });

    it('gives up on a list that keeps moving, and on any other error at once', async () => {
      const always = pages(500, 99);
      const fail = (p: Promise<unknown>) => p.then(() => null).catch((e) => e);
      expect(
        await fail(
          readListAgain(
            always.fetch,
            (x) => x.items,
            250,
            (e) => e === moved,
          ),
        ),
      ).to.equal(moved);
      expect(always.asked).to.have.length(4);
      const once = pages(500, 99);
      expect(
        await fail(
          readListAgain(
            once.fetch,
            (x) => x.items,
            250,
            () => false,
          ),
        ),
      ).to.equal(moved);
      expect(once.asked).to.have.length(1);
    });
  });
});
