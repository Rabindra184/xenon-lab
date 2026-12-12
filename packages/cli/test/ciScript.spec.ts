/**
 * `ci/xenon-run.sh`, the CI step, run for real against a fake Hub (docs/ci.md). Needs bash.
 */
import { expect } from 'chai';
import { spawn, spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { CI_MARKERS } from '../src/ciEnv';
import { FakeServer, KEY } from './support/fakeHub';

const V1 = '/xenon/api/v1';
const SCRIPT = resolve(__dirname, '../ci/xenon-run.sh');

describe('the CI step (ci/xenon-run.sh)', function () {
  this.timeout(60_000);

  let hub: FakeServer;
  let dir: string;
  let cli: string;

  before(() => {
    // The CLI from source, so the test needs no build.
    dir = mkdtempSync(join(tmpdir(), 'xenon-ci-cli-'));
    cli = join(dir, 'cli.js');
    writeFileSync(
      cli,
      `require(${JSON.stringify(require.resolve('ts-node'))}).register(` +
        `{ transpileOnly: true, project: ${JSON.stringify(resolve(__dirname, '../tsconfig.json'))} });\n` +
        `require(${JSON.stringify(resolve(__dirname, '../src/cli.ts'))});\n`,
    );
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  let work: string;

  beforeEach(async () => {
    hub = await new FakeServer().start();
    work = mkdtempSync(join(tmpdir(), 'xenon-ci-'));
    hub.on('POST', `${V1}/builds/test-results`, { body: { matched: 0, created: 1 } });
    hub.on('PUT', `${V1}/builds/info`, { body: { name: 'b', info: {} } });
    hub.on('GET', `${V1}/builds/test-cases`, { body: { tests: [], next: null } });
  });

  afterEach(async () => {
    await hub.stop();
    rmSync(work, { recursive: true, force: true });
  });

  /** Runs the script in `work` with only what is given in its environment. */
  function step(command: string, env: Record<string, string> = {}) {
    return new Promise<{ code: number | null; out: string }>((done) => {
      const child = spawn('bash', [SCRIPT, command], {
        cwd: work,
        env: {
          PATH: process.env.PATH,
          HOME: work,
          XENON_CLI: cli,
          XENON_HUB_URL: hub.url,
          XENON_API_KEY: KEY,
          XENON_BUILD: 'ci-7',
          ...env,
        },
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => done({ code, out }));
    });
  }

  const reports = () => hub.calls('POST', `${V1}/builds/test-results`);
  const writeReport = 'mkdir -p out && echo "<testsuite/>" > out/junit.xml';

  it('runs the tests under the build name, then uploads their reports', async () => {
    const r = await step(`${writeReport} && printf %s "$XENON_BUILD" > seen`, {
      XENON_REPORTS: 'out/*.xml',
      XENON_VARIANT: 'android',
    });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('ci-7');
    const [sent] = reports();
    expect(sent.query.get('name')).to.equal('ci-7');
    expect(sent.query.get('variant')).to.equal('android');
    expect(r.out).not.to.contain(KEY);
  });

  it('keeps the exit code of failing tests, and still uploads their reports', async () => {
    const r = await step(`${writeReport}; exit 7`, { XENON_REPORTS: 'out/*.xml' });

    expect(r.code, r.out).to.equal(7);
    expect(reports()).to.have.length(1);
  });

  it('fails passing tests whose report the Hub refused', async () => {
    hub.on('POST', `${V1}/builds/test-results`, {
      status: 400,
      body: { error: 'invalid_report', message: 'not a report' },
    });

    const r = await step(writeReport, { XENON_REPORTS: 'out/*.xml' });

    expect(r.code, r.out).to.equal(1);
  });

  it('fails when reports were asked for and none was written', async () => {
    const r = await step('true', { XENON_REPORTS: 'out/*.xml' });

    expect(r.code, r.out).to.equal(1);
    expect(r.out).to.contain('no report file');
    expect(reports()).to.have.length(0);
  });

  it('uploads the app first and names it to the tests', async () => {
    writeFileSync(join(work, 'app.apk'), 'apk');
    hub.on('POST', `${V1}/apps/uploads`, { body: { app: { id: 'app_9' }, upload: null } });

    const r = await step('printf %s "$XENON_APP" > seen', { XENON_APP_FILE: 'app.apk' });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('xenon://app_9');
  });

  it('runs no test when the app cannot be uploaded', async () => {
    writeFileSync(join(work, 'app.apk'), 'apk');
    hub.on('POST', `${V1}/apps/uploads`, { status: 403, body: { error: 'forbidden' } });

    const r = await step('touch ran', { XENON_APP_FILE: 'app.apk' });

    expect(r.code, r.out).to.equal(3);
    expect(() => readFileSync(join(work, 'ran'))).to.throw();
  });

  it('writes a summary with the build and its page on the Hub', async () => {
    const summary = join(work, 'summary.md');

    const r = await step('true', { GITHUB_STEP_SUMMARY: summary, XENON_BUILD: 'ci 7&x' });

    expect(r.code, r.out).to.equal(0);
    const text = readFileSync(summary, 'utf8');
    expect(text).to.contain('ci 7&x');
    expect(text).to.contain(`${hub.url}/xenon/#/builds?name=ci%207%26x`);
    expect(text).to.contain('passed');
    expect(text).not.to.contain(KEY);
  });

  it('names a build after the CI run when none is given', async () => {
    const r = await step('printf %s "$XENON_BUILD" > seen', {
      XENON_BUILD: '',
      GITHUB_REPOSITORY: 'acme/shop',
      GITHUB_RUN_ID: '42',
      GITHUB_RUN_ATTEMPT: '2',
    });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('shop-42-2');
  });

  it('gives the build name to later GitHub steps, on one line', async () => {
    const output = join(work, 'output');

    const r = await step('true', { GITHUB_OUTPUT: output, XENON_BUILD: 'ci-7\nother=1' });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(output, 'utf8')).to.equal('build=ci-7other=1\n');
  });

  it('fails when any line of the command fails, as a CI shell does', async () => {
    const r = await step('false\ntouch ran');

    expect(r.code, r.out).to.equal(1);
    expect(() => readFileSync(join(work, 'ran'))).to.throw();
  });

  it('takes ** as any depth, or refuses it before the tests where bash cannot', async () => {
    const globstar = spawnSync('bash', ['-c', 'shopt -s globstar']).status === 0;

    const r = await step(
      'mkdir -p out/a/b && echo "<a/>" > out/top.xml && echo "<b/>" > out/a/b/deep.xml && touch ran',
      { XENON_REPORTS: 'out/**/*.xml' },
    );

    if (globstar) {
      expect(r.code, r.out).to.equal(0);
      expect(reports()).to.have.length(2);
    } else {
      expect(r.code, r.out).to.equal(2);
      expect(r.out).to.contain('**');
      expect(() => readFileSync(join(work, 'ran'))).to.throw();
    }
  });

  for (const [name, env] of [
    ['a Hub address', { XENON_HUB_URL: '' }],
    ['a key', { XENON_API_KEY: '' }],
  ] as const) {
    it(`runs no test without ${name}`, async () => {
      const r = await step('touch ran', env);

      expect(r.code, r.out).to.equal(2);
      expect(() => readFileSync(join(work, 'ran'))).to.throw();
    });
  }

  it('treats blank reports as none, and survives a run id without a repository', async () => {
    const r = await step('printf %s "$XENON_BUILD" > seen', {
      XENON_REPORTS: ' \n ',
      XENON_BUILD: '',
      GITHUB_RUN_ID: '42',
    });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal('run-42-1');
    expect(reports()).to.have.length(0);
  });

  it('keeps the summary short when very many tests failed', async () => {
    const row = (n: number) => ({
      testCase: `t.fail${n}`,
      suite: 's',
      variants: [{ variant: '', status: 'failed', flaky: false, attempts: [] }],
    });
    hub.on('GET', `${V1}/builds/test-cases`, {
      body: { tests: Array.from({ length: 150 }, (_, n) => row(n)), next: null },
    });
    const summary = join(work, 'summary.md');

    const r = await step('true', { GITHUB_STEP_SUMMARY: summary });

    expect(r.code, r.out).to.equal(0);
    const text = readFileSync(summary, 'utf8');
    expect(text).to.contain('t.fail0').and.not.to.contain('t.fail120');
    expect(text).to.contain('more on the build');
  });

  const infos = () => hub.calls('PUT', `${V1}/builds/info`);

  it('asks for no build information outside a CI, and says nothing about it', async () => {
    const r = await step('true');

    expect(r.code, r.out).to.equal(0);
    expect(infos()).to.have.length(0);
    expect(r.out).not.to.match(/no CI environment|source was not stored|--help/);
  });

  it('sends the build information inside each CI the client reads', async () => {
    for (const marker of CI_MARKERS) {
      hub.seen.length = 0;
      const r = await step('true', { [marker]: marker === 'JENKINS_URL' ? 'https://ci' : 'true' });

      expect(r.code, `${marker}: ${r.out}`).to.equal(0);
      expect(infos(), marker).to.have.length(1);
    }
  });

  it('asks about the same CIs as the client', () => {
    const guard = /\$\{GITHUB_ACTIONS:-\}[^\n]*\]/.exec(readFileSync(SCRIPT, 'utf8'));
    const named = [...(guard?.[0] ?? '').matchAll(/\$\{([A-Z_]+):-\}/g)].map((m) => m[1]);

    expect(named).to.deep.equal([...CI_MARKERS]);
  });

  it('hands the test command the key file as an absolute path', async () => {
    writeFileSync(join(work, 'key'), KEY);
    chmodSync(join(work, 'key'), 0o600);
    const r = await step('printf %s "$XENON_API_KEY_FILE" > seen', {
      XENON_API_KEY: '',
      XENON_API_KEY_FILE: 'key',
    });

    expect(r.code, r.out).to.equal(0);
    expect(readFileSync(join(work, 'seen'), 'utf8')).to.equal(join(realpathSync(work), 'key'));
  });

  it('refuses to start without a command', async () => {
    const r = await step('');

    expect(r.code, r.out).to.equal(2);
  });
});
