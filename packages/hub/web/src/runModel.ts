// Sessions and builds of the v1 history (`GET /v1/sessions`, `GET /v1/builds`) as the Overview
// shows them. No React and no network here, so the rules can be tested on their own
// (test/dashboard/web-runs.spec.ts).

import type { DashboardBuild, Platform, Session, V1Session } from './types';

/** One session of `GET /v1/sessions` and its export (the Hub's `SessionSummary`). */
export interface RawRunSession {
  id: string;
  name: string | null;
  status: string;
  build: string | null;
  startedAt: string;
  endedAt: string | null;
  failureReason: string | null;
  failureCategory?: string | null;
  device: { udid: string; name: string | null; platform: string; version?: string | null };
  recording: boolean;
  tags?: string[];
  /** Its verdict against its performance limits (docs/adr/0035); null before it is rolled up. */
  performance?: import('./types').PerformanceVerdictWord | null;
  /** The viewer started it (listings only). */
  mine?: boolean;
  /** `manual` for the dashboard's take control; absent from an older Hub (a test run). */
  origin?: 'test' | 'manual';
  /** How a capturing session's device trusted the capture CA; absent from an older Hub. */
  captureCa?: string | null;
}

export interface RunCounts {
  total: number;
  passed: number;
  failed: number;
  running: number;
  other: number;
  /** Sessions over their performance limits (docs/adr/0035); absent from an older Hub. */
  overLimit?: number;
}

export interface BuildDevice extends RunCounts {
  udid: string;
  name: string;
  platform: string;
}

/** One build of `GET /v1/builds` or `/v1/builds/by-name` (the Hub's `BuildSummary`). */
export interface BuildSummary extends RunCounts {
  name: string;
  status: 'running' | 'failed' | 'passed' | 'other';
  startedAt: string;
  lastActivityAt: string;
  /** Only for one build read by name: the devices it ran on. */
  devices?: BuildDevice[];
  /** Where the build came from; null when it said nothing, absent from an older Hub. */
  info?: BuildInfo | null;
  /** Its tests, one per test id and variant; null when it has none, absent from an older Hub. */
  tests?: TestCounts | null;
}

/** What a build says about its source (the Hub's `BuildInfo`). */
export interface BuildInfo {
  commit?: string;
  branch?: string;
  pullRequest?: number;
  repository?: string;
  runUrl?: string;
  provider?: string;
}

/** A build's tests by their newest attempt (the Hub's `TestCounts`). */
export interface TestCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  running: number;
  unknown: number;
  flaky: number;
}

/**
 * A key for one build in a list. The list has no id and the same name can stand for separate
 * runs (separate `Build` rows), so the name alone is not unique.
 */
export const buildKey = (b: { name: string; startedAt: string }): string =>
  `${b.name}\u0000${b.startedAt}`;

/** A session as the history pages show it. */
export interface RunSession extends V1Session {
  build: string | null;
  failureReason: string | null;
  /** Its filed failure category (docs/adr/0036), shown in the list's Failure column. */
  failureCategory: string | null;
  version: string;
  tags: string[];
  /** Its verdict against its performance limits (docs/adr/0035); null before it is rolled up. */
  performance: import('./types').PerformanceVerdictWord | null;
  /** The viewer started it: the read-only inspector is offered on it while it runs. */
  mine: boolean;
}

/**
 * The Hub's status buckets (`STATUS_BUCKETS` in session/RunHistory.ts): the legacy path wrote more
 * words than `success`, `failed` and `running`. A status with no verdict keeps its own word.
 */
const PASSED = ['success', 'passed', 'ended'];
const FAILED = ['failed', 'error', 'timeout'];

/** Compared exactly, as the Hub's SQL does: `Success` is no verdict there, so none here. */
function sessionStatus(raw: string): Session['status'] {
  if (PASSED.includes(raw)) return 'success';
  if (FAILED.includes(raw)) return 'failed';
  return raw;
}

const platformOf = (raw: string | null | undefined): Platform =>
  String(raw ?? '').toLowerCase() === 'ios' ? 'ios' : 'android';

export const runSessionOf = (raw: RawRunSession): RunSession => ({
  id: raw.id,
  name: raw.name,
  status: raw.status,
  startedAt: Date.parse(raw.startedAt),
  endedAt: raw.endedAt ? Date.parse(raw.endedAt) : null,
  udid: raw.device.udid,
  deviceName: raw.device.name,
  platform: platformOf(raw.device.platform),
  recording: raw.recording,
  build: raw.build ?? null,
  failureReason: raw.failureReason ?? null,
  failureCategory: raw.failureCategory ?? null,
  version: raw.device.version ?? '',
  tags: Array.isArray(raw.tags) ? raw.tags : [],
  performance: raw.performance ?? null,
  mine: raw.mine === true,
  origin: raw.origin === 'manual' ? 'manual' : 'test',
  captureCa: raw.captureCa ?? null,
});

export function sessionOfRun(raw: RawRunSession, now = Date.now()): Session {
  const started = Date.parse(raw.startedAt);
  const ended = raw.endedAt ? Date.parse(raw.endedAt) : null;
  return {
    id: raw.id,
    title: raw.name ?? raw.id,
    status: sessionStatus(raw.status),
    build_id: raw.build ?? null,
    build_name: raw.build ?? null,
    device_id: raw.device.udid,
    device_name: raw.device.name ?? raw.device.udid,
    device_platform: platformOf(raw.device.platform),
    device_version: raw.device.version ?? '',
    node_host: null,
    duration_ms: Math.max(0, (ended ?? now) - started),
    started_at: started,
    // v1 keeps heals per selector (Selector health), not per session.
    healing_count: 0,
    failure_category: raw.failureCategory ?? null,
    commands_count: 0,
    commands_failed: 0,
    author: null,
    capabilities: {},
    failure_reason: raw.failureReason ?? null,
    ai_analysis: null,
  };
}

/** A v1 build has a name, no id, commit or author; `id` is its list key (`buildKey`). */
export function buildOfRun(raw: BuildSummary): DashboardBuild {
  const started = Date.parse(raw.startedAt);
  return {
    id: buildKey(raw),
    name: raw.name,
    app: raw.name.split(' · ')[0] ?? raw.name,
    branch: raw.name.split(' · ')[1] ?? '',
    status: raw.status,
    total: raw.total,
    passed: raw.passed,
    failed: raw.failed,
    running: raw.running,
    pass_rate: raw.total > 0 ? +((raw.passed / raw.total) * 100).toFixed(1) : 0,
    duration_ms: raw.status === 'running' ? null : Date.parse(raw.lastActivityAt) - started,
    started_at: started,
    commit: null,
    author: null,
    tags: [],
  };
}

/**
 * Sessions per day from `since` to `now`, every UTC day present: the summary lists only days
 * that had sessions, and a chart without the empty ones squeezes a quiet week into a few bars.
 * Without a start (all time) the days are returned as they are.
 */
export const padDays = (
  daily: { day: string; passed: number; failed: number }[],
  since: string | undefined,
  now: number,
): { day: string; passed: number; failed: number }[] => {
  if (!since) return daily;
  const byDay = new Map(daily.map((d) => [d.day, d]));
  const out: { day: string; passed: number; failed: number }[] = [];
  const DAY = 86_400_000;
  const first = Math.floor(Date.parse(since) / DAY) * DAY;
  // The server caps the chart at 62 days, so never draw more.
  for (let t = first; t <= now && out.length < 62; t += DAY) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push(byDay.get(day) ?? { day, passed: 0, failed: 0 });
  }
  return out;
};
