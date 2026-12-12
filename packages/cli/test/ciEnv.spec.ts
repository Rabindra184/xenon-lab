import { expect } from 'chai';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { CI_MARKERS, ciBuildInfo, ciBuildInfoChecked } from '../src/ciEnv';

describe('ciBuildInfo', () => {
  it('reads GitHub Actions, with the pull request from refs/pull/<n>/merge', () => {
    expect(
      ciBuildInfo({
        GITHUB_ACTIONS: 'true',
        GITHUB_SHA: 'abcdef1234567',
        GITHUB_HEAD_REF: 'feature/x',
        GITHUB_REF_NAME: '12/merge',
        GITHUB_REF: 'refs/pull/12/merge',
        GITHUB_REPOSITORY: 'acme/app',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '99',
      }),
    ).to.deep.equal({
      provider: 'github',
      commit: 'abcdef1234567',
      branch: 'feature/x',
      pullRequest: 12,
      repository: 'acme/app',
      runUrl: 'https://github.com/acme/app/actions/runs/99',
    });
  });

  it('takes GITHUB_REF_NAME when GITHUB_HEAD_REF is empty, and no pull request on a push', () => {
    const info = ciBuildInfo({
      GITHUB_ACTIONS: 'true',
      GITHUB_HEAD_REF: '',
      GITHUB_REF_NAME: 'main',
      GITHUB_REF: 'refs/heads/main',
    });
    expect(info).to.deep.equal({ provider: 'github', branch: 'main' });
  });

  it('reads GitLab', () => {
    expect(
      ciBuildInfo({
        GITLAB_CI: 'true',
        CI_COMMIT_SHA: 'deadbeef1',
        CI_COMMIT_REF_NAME: 'dev',
        CI_MERGE_REQUEST_IID: '7',
        CI_PROJECT_PATH: 'acme/app',
        CI_PIPELINE_URL: 'https://gitlab.example.com/acme/app/-/pipelines/5',
      }),
    ).to.deep.equal({
      provider: 'gitlab',
      commit: 'deadbeef1',
      branch: 'dev',
      pullRequest: 7,
      repository: 'acme/app',
      runUrl: 'https://gitlab.example.com/acme/app/-/pipelines/5',
    });
  });

  it('reads Jenkins', () => {
    expect(
      ciBuildInfo({
        JENKINS_URL: 'https://jenkins.example.com/',
        GIT_COMMIT: 'cafe1234',
        GIT_BRANCH: 'origin/main',
        CHANGE_ID: '3',
        BUILD_URL: 'https://jenkins.example.com/job/app/4/',
      }),
    ).to.deep.equal({
      provider: 'jenkins',
      commit: 'cafe1234',
      branch: 'origin/main',
      pullRequest: 3,
      runUrl: 'https://jenkins.example.com/job/app/4/',
    });
  });

  it('reads Azure DevOps', () => {
    expect(
      ciBuildInfo({
        TF_BUILD: 'True',
        BUILD_SOURCEVERSION: 'f00dbabe1',
        BUILD_SOURCEBRANCHNAME: 'main',
        SYSTEM_PULLREQUEST_PULLREQUESTNUMBER: '21',
        BUILD_REPOSITORY_NAME: 'app',
        SYSTEM_COLLECTIONURI: 'https://dev.azure.com/acme/',
        SYSTEM_TEAMPROJECT: 'proj',
        BUILD_BUILDID: '88',
      }),
    ).to.deep.equal({
      provider: 'azure',
      commit: 'f00dbabe1',
      branch: 'main',
      pullRequest: 21,
      repository: 'app',
      runUrl: 'https://dev.azure.com/acme/proj/_build/results?buildId=88',
    });
  });

  it('is empty outside CI, and treats empty values as unset', () => {
    expect(ciBuildInfo({})).to.deep.equal({});
    expect(ciBuildInfo({ GITHUB_ACTIONS: '', GITLAB_CI: 'true', CI_COMMIT_SHA: '' })).to.deep.equal(
      { provider: 'gitlab' },
    );
  });

  it('lets the first provider in order win', () => {
    const info = ciBuildInfo({
      GITHUB_ACTIONS: 'true',
      GITLAB_CI: 'true',
      CI_COMMIT_REF_NAME: 'x',
    });
    expect(info).to.deep.equal({ provider: 'github' });
  });

  it('leaves out a run link it cannot build, and a pull request that is not a number', () => {
    expect(
      ciBuildInfo({
        GITHUB_ACTIONS: 'true',
        GITHUB_RUN_ID: '1',
        CHANGE_ID: 'x',
        GITHUB_REF: 'refs/pull/x/merge',
      }),
    ).to.deep.equal({ provider: 'github' });
  });

  it('takes the pull request from the ref when GITHUB_HEAD_REF is empty', () => {
    expect(
      ciBuildInfo({
        GITHUB_ACTIONS: 'true',
        GITHUB_HEAD_REF: '',
        GITHUB_REF_NAME: '12/merge',
        GITHUB_REF: 'refs/pull/12/merge',
      }),
    ).to.deep.equal({ provider: 'github', branch: '12/merge', pullRequest: 12 });
  });

  it('drops what the Hub would refuse, and names it', () => {
    const { info, dropped } = ciBuildInfoChecked({
      JENKINS_URL: 'https://j/',
      GIT_COMMIT: 'cafe1234',
      GIT_BRANCH: 'main',
      BUILD_URL: 'http://j/job/1/',
    });
    expect(info).to.deep.equal({ provider: 'jenkins', commit: 'cafe1234', branch: 'main' });
    expect(dropped).to.deep.equal(['runUrl']);
    const bad = ciBuildInfoChecked({
      GITLAB_CI: 'true',
      CI_COMMIT_SHA: 'xyz',
      CI_COMMIT_REF_NAME: 'b'.repeat(201),
      CI_PIPELINE_URL: 'https://user:pw@gitlab.example.com/p/1',
    });
    expect(bad.info).to.deep.equal({ provider: 'gitlab' });
    expect(bad.dropped).to.have.members(['commit', 'branch', 'runUrl']);
    expect(
      ciBuildInfoChecked({ GITLAB_CI: 'true', CI_PIPELINE_URL: `https://x/${'a'.repeat(2000)}` })
        .dropped,
    ).to.deep.equal(['runUrl']);
  });
  it('names in CI_MARKERS each CI it reads, in the order it tries them', () => {
    const source = readFileSync(resolve(__dirname, '../src/ciEnv.ts'), 'utf8');
    const branches = [...source.matchAll(/^  if \(get\(env, '([A-Z_]+)'\)\)/gm)].map((m) => m[1]);

    expect(branches).to.deep.equal([...CI_MARKERS]);
    for (const marker of CI_MARKERS) {
      expect(ciBuildInfo({ [marker]: 'x' }).provider, marker).to.be.a('string');
    }
  });
});
