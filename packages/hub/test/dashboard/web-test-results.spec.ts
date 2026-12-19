import { expect } from 'chai';
import {
  failedSessionNote,
  TEST_STATUS_FILTERS,
  attemptsWord,
  boundedMessage,
  earlierAttempts,
  linkPlatform,
  mergeTestPages,
  newestAttempt,
  noSessionWord,
  openWord,
  readAgain,
  runLinkText,
  safeRunUrl,
  shortCommit,
  sourceParts,
  testCountParts,
  testQuery,
  testWords,
  variantsDiffer,
  verdictOf,
} from '../../web/src/testResultsModel';
import type { TestAttempt, TestRow, TestSessionLink, TestVariant } from '../../web/src/types';

const link = (over: Partial<TestSessionLink> = {}): TestSessionLink => ({
  sessionId: 'ses_1',
  role: null,
  device: { name: 'Galaxy S21', platform: 'ANDROID' },
  from: null,
  to: null,
  status: 'passed',
  ...over,
});

const attempt = (over: Partial<TestAttempt> = {}): TestAttempt => ({
  id: 'att_1',
  attempt: 1,
  status: 'passed',
  source: 'session',
  startedAt: '2026-12-07T10:00:00.000Z',
  durationMs: 1200,
  message: null,
  sessions: [],
  ...over,
});

const variant = (attempts: TestAttempt[], over: Partial<TestVariant> = {}): TestVariant => ({
  variant: '',
  status: 'passed',
  flaky: false,
  attempts,
  ...over,
});

const row = (testCase: string): TestRow => ({
  testCase,
  suite: null,
  variants: [variant([attempt()])],
});

describe('Test results view model (testResultsModel.ts)', () => {
  it('words every Hub verdict, with an unknown one in its own words', () => {
    expect(verdictOf('passed')).to.deep.equal({ word: 'Passed', tone: 'ok' });
    expect(verdictOf('failed')).to.deep.equal({ word: 'Failed', tone: 'error' });
    expect(verdictOf('skipped')).to.deep.equal({ word: 'Skipped', tone: 'off' });
    expect(verdictOf('not_run')).to.deep.equal({ word: 'Not run', tone: 'warn' });
    expect(verdictOf('running')).to.deep.equal({ word: 'Running', tone: 'busy' });
    expect(verdictOf('unknown')).to.deep.equal({ word: 'No verdict', tone: 'off' });
    expect(verdictOf('new_word')).to.deep.equal({ word: 'New word', tone: 'off' });
  });
  it('filters by the Hub verdicts only, failed first, no flaky', () => {
    expect(TEST_STATUS_FILTERS.map(([k]) => k)).to.deep.equal([
      '',
      'failed',
      'unknown',
      'not_run',
      'running',
      'skipped',
      'passed',
    ]);
  });
  it('names the non-zero counts in header order, flaky apart from the verdicts', () => {
    const parts = testCountParts({
      total: 12,
      passed: 7,
      failed: 2,
      skipped: 1,
      notRun: 0,
      running: 0,
      unknown: 2,
      flaky: 1,
    });
    expect(parts.map((p) => `${p.count} ${p.word}`)).to.deep.equal([
      '2 failed',
      '1 flaky',
      '7 passed',
      '1 skipped',
      '2 no verdict',
    ]);
    expect(parts.find((p) => p.key === 'flaky')!.tone).to.equal('warn');
  });
  it("words a test by what follows its id's first #, under its suite", () => {
    expect(
      testWords({ testCase: 'login and checkout#pays the order', suite: 'login-checkout' }),
    ).to.deep.equal({ title: 'pays the order', caption: 'login-checkout' });
    // No suite stored: the id's own prefix says where the test belongs.
    expect(testWords({ testCase: 'login#pays # twice', suite: null })).to.deep.equal({
      title: 'pays # twice',
      caption: 'login',
    });
  });
  it('shows an id whole when its # does not join a suite to a test', () => {
    for (const id of ['LoginTest.pays[#3]', 'checkout item #2 works', 'pays (#12 again)', 'a#1']) {
      expect(testWords({ testCase: id, suite: 'LoginTest' }), id).to.deep.equal({
        title: id,
        caption: 'LoginTest',
      });
    }
  });
  it('shows an id whole when it has no #, or nothing after or before it', () => {
    expect(testWords({ testCase: 'com.acme.LoginTest.pays', suite: 'LoginTest' })).to.deep.equal({
      title: 'com.acme.LoginTest.pays',
      caption: 'LoginTest',
    });
    expect(testWords({ testCase: 'login#', suite: null })).to.deep.equal({
      title: 'login#',
      caption: null,
    });
    expect(testWords({ testCase: '#pays', suite: null })).to.deep.equal({
      title: '#pays',
      caption: null,
    });
  });
  it('names variants only when the tests shown did not all run as the same one', () => {
    const on = (...names: string[]): Pick<TestRow, 'variants'> => ({
      variants: names.map((n) => variant([attempt()], { variant: n })),
    });
    expect(variantsDiffer([])).to.equal(false);
    expect(variantsDiffer([on('android'), on('android')])).to.equal(false);
    expect(variantsDiffer([on('android'), on('ios')])).to.equal(true);
    expect(variantsDiffer([on('android', 'ios')])).to.equal(true);
  });
  it('links only a well-formed https run URL without credentials', () => {
    expect(safeRunUrl('https://ci.example.com/runs/1')).to.equal('https://ci.example.com/runs/1');
    for (const bad of [
      'http://ci.example.com/r',
      'javascript:alert(1)',
      'https://u:p@ci.example.com/r',
      'not a url',
      undefined,
      42,
      `https://ci.example.com/${'a'.repeat(2001)}`,
    ]) {
      expect(safeRunUrl(bad), String(bad)).to.equal(null);
    }
    expect(runLinkText()).to.equal('CI run');
    expect(runLinkText('GitHub Actions')).to.equal('GitHub Actions run');
  });
  it('shows branch, short commit, pull request and repository only when given', () => {
    expect(shortCommit('a1b2c3d4e5f6')).to.equal('a1b2c3d');
    expect(
      sourceParts({
        branch: 'main',
        commit: 'a1b2c3d4e5f6',
        pullRequest: 184,
        repository: 'acme/app',
        provider: 'github',
        runUrl: 'https://ci.example.com/r',
      }),
    ).to.deep.equal([
      { key: 'branch', text: 'main', mono: true },
      { key: 'commit', text: 'a1b2c3d', title: 'a1b2c3d4e5f6', mono: true },
      { key: 'pullRequest', text: '#184', mono: false },
      { key: 'repository', text: 'acme/app', mono: true },
    ]);
    expect(sourceParts(null)).to.deep.equal([]);
    expect(sourceParts({ provider: 'github' })).to.deep.equal([]);
  });
  it('keeps the first copy of a test that comes back on a later page', () => {
    const b = row('B');
    const merged = mergeTestPages([row('A'), b], [row('B'), row('C')]);
    expect(merged.map((r) => r.testCase)).to.deep.equal(['A', 'B', 'C']);
    expect(merged[1]).to.equal(b);
  });
  describe('reading a changed list again', () => {
    const CHANGED = new Error('changed');
    const changed = (err: unknown) => err === CHANGED;
    /** A list of `n` tests, whose reads number `fails` answer that it changed. */
    const listOf = (n: number, fails: number[] = []) => {
      const asked: Array<[string | null, number]> = [];
      const fetchPage = async (o: { cursor: string | null; limit: number }) => {
        asked.push([o.cursor, o.limit]);
        if (fails.includes(asked.length)) throw CHANGED;
        const from = Number(o.cursor ?? 0);
        const to = Math.min(from + o.limit, n);
        const tests = Array.from({ length: to - from }, (_, i) => row(`t${from + i}`));
        return { tests, next: to < n ? String(to) : null };
      };
      return { asked, fetchPage };
    };

    it('shows one page more than before, however many were shown', async () => {
      const { asked, fetchPage } = listOf(1000);
      const page = await readAgain(fetchPage, 400, changed);
      expect(page.tests.map((t) => t.testCase)).to.deep.equal(
        Array.from({ length: 450 }, (_, i) => `t${i}`),
      );
      expect(page.next).to.equal('450');
      expect(asked).to.deep.equal([
        [null, 200],
        ['200', 200],
        ['400', 50],
      ]);
    });

    it('stops at the end of a list that became shorter', async () => {
      const page = await readAgain(listOf(30).fetchPage, 400, changed);
      expect([page.tests.length, page.next]).to.deep.equal([30, null]);
    });

    it('begins again when it changes meanwhile, with no test twice, and gives up in the end', async () => {
      const once = await readAgain(listOf(1000, [2]).fetchPage, 400, changed);
      expect(new Set(once.tests.map((t) => t.testCase)).size).to.equal(450);
      const always = listOf(1000, [1, 2, 3, 4, 5, 6]);
      expect(await readAgain(always.fetchPage, 400, changed).catch((e) => e)).to.equal(CHANGED);
      expect(always.asked).to.have.length(4);
    });
  });
  it('reads the newest attempt as the last one, and counts attempts only past one', () => {
    expect(
      newestAttempt(variant([attempt({ attempt: 1 }), attempt({ attempt: 2, durationMs: null })]))!
        .attempt,
    ).to.equal(2);
    expect(newestAttempt(variant([]))).to.equal(null);
    expect(attemptsWord(1)).to.equal(null);
    expect(attemptsWord(3)).to.equal('3 attempts');
  });
  it('lists earlier attempts newest first, leaving out the newest', () => {
    const v = variant([attempt({ attempt: 1 }), attempt({ attempt: 2 }), attempt({ attempt: 3 })]);
    expect(earlierAttempts(v).map((a) => a.attempt)).to.deep.equal([2, 1]);
    expect(v.attempts.map((a) => a.attempt)).to.deep.equal([1, 2, 3]);
    expect(earlierAttempts(variant([attempt()]))).to.deep.equal([]);
    expect(earlierAttempts(variant([]))).to.deep.equal([]);
  });
  it("narrows a linked session's platform to the badge's, whatever its case", () => {
    expect(linkPlatform('ANDROID')).to.equal('android');
    expect(linkPlatform('iOS')).to.equal('ios');
    expect(linkPlatform('windows')).to.equal(null);
    expect(linkPlatform(null)).to.equal(null);
  });
  it('opens at the test start only when the link has a window', () => {
    expect(openWord(link({ from: '2026-12-07T10:00:01.000Z' }))).to.equal('Open at test start');
    expect(openWord(link({ from: null }))).to.equal('Open session');
  });
  it('says why an attempt has no session', () => {
    expect(noSessionWord(attempt({ sessions: [link()] }))).to.equal(null);
    expect(noSessionWord(attempt({ sessions: [], source: 'report', status: 'failed' }))).to.equal(
      'From the report only',
    );
    expect(noSessionWord(attempt({ sessions: [], source: 'session', status: 'not_run' }))).to.equal(
      'Never got a device',
    );
    expect(noSessionWord(attempt({ sessions: [], source: 'session', status: 'unknown' }))).to.equal(
      'No session',
    );
  });
  it('cuts a failure message at 4000 characters and leaves markup as text', () => {
    expect(boundedMessage(null)).to.equal(null);
    const cut = boundedMessage('x'.repeat(5000))!;
    expect(cut).to.have.length(4001);
    expect(cut.endsWith('…')).to.equal(true);
    expect(boundedMessage('<b>bold</b>')).to.equal('<b>bold</b>');
  });
  it("trims the search and cuts it to the Hub's 100 characters", () => {
    expect(testQuery('  Login ')).to.equal('Login');
    expect(testQuery('a'.repeat(150))).to.have.length(100);
  });
});

describe('A failed session under a passed test (failedSessionNote)', () => {
  it('says the test passed, and says nothing for any other pair', () => {
    expect(failedSessionNote('passed', 'failed')).to.contain('The test passed');
    expect(failedSessionNote('failed', 'failed')).to.equal(null);
    expect(failedSessionNote('passed', 'passed')).to.equal(null);
    expect(failedSessionNote('passed', null)).to.equal(null);
  });
});
