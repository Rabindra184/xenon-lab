/** What a CI provider's environment says about the build (`--from-ci`). */
export interface CiBuildInfo {
  provider?: string;
  commit?: string;
  branch?: string;
  pullRequest?: number;
  repository?: string;
  runUrl?: string;
}

type Env = NodeJS.ProcessEnv;

/** An empty value is unset: a CI system often defines a variable it has nothing for. */
const get = (env: Env, name: string): string | undefined => {
  const v = env[name];
  return v === undefined || v.trim() === '' ? undefined : v.trim();
};

function positiveInt(text: string | undefined): number | undefined {
  if (text === undefined || !/^\d{1,9}$/.test(text)) return undefined;
  const n = Number(text);
  return n >= 1 ? n : undefined;
}

function compact(info: CiBuildInfo): CiBuildInfo {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(info)) if (v !== undefined) out[k] = v;
  return out as CiBuildInfo;
}

/** The Hub's own limits (`testcases/identity.ts`): a field outside them would refuse the whole call. */
function usable(info: CiBuildInfo): { info: CiBuildInfo; dropped: string[] } {
  const dropped: string[] = [];
  const out: CiBuildInfo = { ...info };
  const drop = (field: keyof CiBuildInfo) => {
    delete out[field];
    dropped.push(field);
  };
  if (out.commit !== undefined && !/^[0-9a-f]{7,64}$/i.test(out.commit)) drop('commit');
  if (out.branch !== undefined && out.branch.length > 200) drop('branch');
  if (out.repository !== undefined && out.repository.length > 200) drop('repository');
  if (out.runUrl !== undefined) {
    let ok = out.runUrl.length <= 2000;
    if (ok) {
      try {
        const u = new URL(out.runUrl);
        ok = u.protocol === 'https:' && u.username === '' && u.password === '';
      } catch {
        ok = false;
      }
    }
    if (!ok) drop('runUrl');
  }
  return { info: out, dropped };
}

/** What the CI environment says, with the fields the Hub would refuse left out and named. */
export function ciBuildInfoChecked(env: Env): { info: CiBuildInfo; dropped: string[] } {
  return usable(detect(env));
}

export function ciBuildInfo(env: Env): CiBuildInfo {
  return ciBuildInfoChecked(env).info;
}

/**
 * The variable that marks each CI this client reads, in the order they are tried. `ci/xenon-run.sh`
 * asks for build information only when one is set and names the same list (a test keeps the two
 * in step).
 */
export const CI_MARKERS = ['GITHUB_ACTIONS', 'GITLAB_CI', 'JENKINS_URL', 'TF_BUILD'] as const;

/** The first provider found, in the order of `CI_MARKERS`; `{}` outside CI. */
function detect(env: Env): CiBuildInfo {
  if (get(env, 'GITHUB_ACTIONS')) {
    const repository = get(env, 'GITHUB_REPOSITORY');
    const server = get(env, 'GITHUB_SERVER_URL');
    const run = get(env, 'GITHUB_RUN_ID');
    const pr = /^refs\/pull\/(\d+)\/merge$/.exec(get(env, 'GITHUB_REF') ?? '');
    return compact({
      provider: 'github',
      commit: get(env, 'GITHUB_SHA'),
      branch: get(env, 'GITHUB_HEAD_REF') ?? get(env, 'GITHUB_REF_NAME'),
      pullRequest: positiveInt(pr?.[1]),
      repository,
      runUrl:
        server && repository && run ? `${server}/${repository}/actions/runs/${run}` : undefined,
    });
  }
  if (get(env, 'GITLAB_CI')) {
    return compact({
      provider: 'gitlab',
      commit: get(env, 'CI_COMMIT_SHA'),
      branch: get(env, 'CI_COMMIT_REF_NAME'),
      pullRequest: positiveInt(get(env, 'CI_MERGE_REQUEST_IID')),
      repository: get(env, 'CI_PROJECT_PATH'),
      runUrl: get(env, 'CI_PIPELINE_URL'),
    });
  }
  if (get(env, 'JENKINS_URL')) {
    return compact({
      provider: 'jenkins',
      commit: get(env, 'GIT_COMMIT'),
      branch: get(env, 'GIT_BRANCH'),
      pullRequest: positiveInt(get(env, 'CHANGE_ID')),
      runUrl: get(env, 'BUILD_URL'),
    });
  }
  if (get(env, 'TF_BUILD')) {
    const collection = get(env, 'SYSTEM_COLLECTIONURI');
    const project = get(env, 'SYSTEM_TEAMPROJECT');
    const id = get(env, 'BUILD_BUILDID');
    return compact({
      provider: 'azure',
      commit: get(env, 'BUILD_SOURCEVERSION'),
      branch: get(env, 'BUILD_SOURCEBRANCHNAME'),
      pullRequest: positiveInt(get(env, 'SYSTEM_PULLREQUEST_PULLREQUESTNUMBER')),
      repository: get(env, 'BUILD_REPOSITORY_NAME'),
      runUrl:
        collection && project && id
          ? `${collection}${project}/_build/results?buildId=${id}`
          : undefined,
    });
  }
  return {};
}
