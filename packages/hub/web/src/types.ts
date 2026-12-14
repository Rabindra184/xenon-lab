// Shared TypeScript contracts for the dashboard.

export type Density = 'compact' | 'balanced' | 'comfortable';
export type Theme = 'dark' | 'light';

export type Platform = 'android' | 'ios';
export type DeviceStatus = 'free' | 'busy' | 'offline' | 'reserved' | 'blocked';
export type NodeStatus = 'healthy' | 'degraded' | 'offline';
export type SessionStatus = 'running' | 'success' | 'failed' | 'pending';

export interface DashboardNode {
  id: string;
  host: string;
  region: string | null;
  heartbeat_age: number;
  device_count: number;
  devices_busy: number | null;
  uptime_hr: number | null;
  version: string | null;
  cpu: number | null;
  mem: number | null;
  status: NodeStatus;
  connected_at: number | null;
  /** Operating system of the Node's host (macos, linux), from the v1 path. */
  platform?: string | null;
  /** Node protocol version it speaks. */
  protocol_version?: number | null;
  /** When the Node first enrolled (ms since epoch). */
  enrolled_at?: number | null;
  /** Why the Hub calls it degraded (docs/adr/0023): host_disk_low, host_memory_low, … */
  degraded_reasons?: string[];
  /** The host's newest resources sample; null until the Node sends one. */
  host_health?: HostHealth | null;
  /** Maintenance state (docs/adr/0063); times are ISO strings. */
  drained_at?: string | null;
  drain_reason?: string | null;
  /** Draining and holding nothing. */
  drained?: boolean;
  revoked_at?: string | null;
}

/** A Node host's resources, as GET /v1/nodes serves them (docs/adr/0023). */
export interface HostHealth {
  cpu_count?: number;
  load_1m?: number;
  memory_total_bytes?: number;
  memory_available_bytes?: number;
  disk_total_bytes?: number;
  disk_free_bytes?: number;
}

/** A device's newest health sample, as GET /v1/devices serves it (docs/adr/0023). */
export interface DeviceHealth {
  sampledAt: string;
  battery?: {
    level_percent: number;
    charging?: boolean;
    powered?: boolean;
    temperature_c?: number;
    condition?: string;
  };
  storage?: { total_bytes: number; free_bytes: number };
  memory?: { total_bytes: number; available_bytes: number };
  /** Android thermal status: none, light, moderate, severe, critical, emergency, shutdown. */
  thermal?: string;
  /** Metrics the Node cannot read on this device at all. */
  unsupported?: string[];
  error?: string;
}

export interface DashboardDevice {
  id: string;
  udid: string;
  name: string;
  platform: Platform;
  version: string;
  status: DeviceStatus;
  node_id: string | null;
  node_host: string | null;
  battery: number | null;
  thermal: string | null;
  tags: string[];
  /** What people keep on the device (ADR-0020): at most 32 keys. */
  metadata?: Record<string, string>;
  current_session: string | null;
  reserved_by: string | null;
  /** When the reservation ends (ISO), if reserved. */
  reserved_until?: string | null;
  /** Lifecycle state from the v1 path (AVAILABLE, LEASED, MAINTENANCE, …); `status` buckets it. */
  state?: string | null;
  /** Whether the Node can reach and use the device: CONNECTED, NOT_READY or DISCONNECTED. */
  connection?: string | null;
  /** The Node's code for why it cannot use the device; only while NOT_READY. */
  not_ready_reason?: string | null;
  /** Another row of the same udid has a claim on the phone, so it is not granted (XEN-104). */
  identity_conflict?: boolean;
  model?: string | null;
  manufacturer?: string | null;
  /** real, emulator or simulator, as the Node reported it. */
  device_type?: 'real' | 'emulator' | 'simulator';
  /** The Node's newest health sample; null until one arrives. */
  health?: DeviceHealth | null;
  /** When the Hub received `health` (ISO). */
  health_reported_at?: string | null;
  /** What in `health` deserves a look: battery_low, storage_low, thermal_throttling, … */
  health_warnings?: string[];
  /** The first booking starting within 24 hours (XEN-132); null when none does. */
  next_booking?: NextBooking | null;
}

/** `GET /v1/devices` `nextBooking`; times in epoch milliseconds. */
export interface NextBooking {
  id: string;
  startsAt: number;
  endsAt: number;
  bookedBy: string;
}

export interface Session {
  id: string;
  title: string;
  /** A status with no verdict (the legacy path's `unmarked`, say) keeps its own word. */
  status: SessionStatus | (string & {});
  build_id: string | null;
  build_name: string | null;
  device_id: string | null;
  device_name: string;
  device_platform: Platform;
  device_version: string;
  node_host: string | null;
  duration_ms: number;
  started_at: number;
  healing_count: number;
  failure_category: string | null;
  commands_count: number;
  commands_failed: number;
  author: string | null;
  capabilities: Record<string, unknown>;
  failure_reason?: string | null;
  ai_analysis?: string | null;
}

export interface DashboardBuild {
  id: string;
  name: string;
  app: string;
  branch: string;
  status: string;
  total: number;
  passed: number;
  failed: number;
  running: number;
  pass_rate: number;
  duration_ms: number | null;
  started_at: number | null;
  commit: string | null;
  author: string | null;
  tags: string[];
}

export interface Webhook {
  id: string;
  url: string;
  /** Payload format: 'generic' JSON or 'slack'. */
  type: string;
  events: string[];
  active: boolean;
  ok_24h: number;
  fail_24h: number;
}

export interface HealingTier {
  tier: number;
  name: string;
  color: string;
  desc: string;
}

export interface HealingEvent {
  tier: number;
  status: 'success' | 'failed';
  at_ms: number;
  duration_ms: number;
  summary: string;
  resolved_selector?: string;
}

export interface DeviceLogEntry {
  ts: string;
  lvl: 'I' | 'W' | 'E' | 'D';
  tag: string;
  msg: string;
}

export interface Alert {
  id: string;
  level: 'error' | 'warn' | 'info';
  title: string;
  sub: string;
  age: number;
}

export interface ActivityItem {
  at: number;
  /** `end`: a session that has no result (a manual one) ended. */
  kind: 'fail' | 'heal' | 'node' | 'pass' | 'start' | 'end' | 'reserve' | 'device';
  msg: string;
  sub: string;
  sess?: string;
  level?: 'warn' | 'error';
}

export interface Reservation {
  udid: string;
  name: string;
  platform: Platform | null;
  version: string | null;
  reservedBy: string;
  /** The holder's name, when the Hub knows it (a person, a service account or the bootstrap key). */
  reservedByName: string | null;
  /** When the reservation began (epoch ms); an extension does not move it. */
  reservedAt: number;
  reservedUntil: number;
  remainingMs: number;
  reservationReason: string | null;
}

/** One session of the organisation, from `GET /v1/sessions`. */
export interface V1Session {
  id: string;
  name: string | null;
  /** `running`, `success` or `failed`. */
  status: string;
  startedAt: number;
  endedAt: number | null;
  udid: string;
  deviceName: string | null;
  platform: 'android' | 'ios';
  /** The session was recorded: asked for at its start, or started mid-session (ADR-0048). */
  recording: boolean;
  /** `manual` for the dashboard's take control: it has no result, so it only runs or ends. */
  origin?: 'test' | 'manual';
  /** Why it ended, when it says (history rows carry it). */
  failureReason?: string | null;
  /**
   * How a capturing session's device trusted the Node's capture CA (`Session.capture_ca`, docs/adr/0034);
   * null when it did not capture or the Hub is older. Words the Network panel's advice.
   */
  captureCa?: string | null;
}

/** One stored recording file of a session (a `video` artifact). */
/** One entry of an Appium session's timeline (`GET /v1/sessions/:id/commands`). */
export interface TimelineEntry {
  id: string;
  seq: number;
  /**
   * `command` (a WebDriver command), `step` (`xenon: step`), `status` (a verdict, an end),
   * `note` (a line the test wrote with `xenon: debug`) or `test` (a test's start, named by its id,
   * or end, named by its verdict: `xenon: startTest` / `endTest`).
   */
  kind: 'command' | 'step' | 'status' | 'note' | 'heal' | 'test';
  at: string;
  durationMs: number;
  method: string | null;
  path: string | null;
  name: string;
  detail: string | null;
  status: number | null;
  error: string | null;
  message: string | null;
  screenshotArtifactId: string | null;
  correlation: {
    appiumSessionId: string | null;
    tunnelId: string | null;
    tunnelRequestId: number | null;
    clientRequestId: string | null;
  };
  /**
   * From `xenon:actionEffect` (ADR-0062); null when the session did not ask or the command was
   * not checked.
   */
  effect?: {
    result: 'changed' | 'no_effect' | 'unknown';
    reason:
      | 'blind'
      | 'webview'
      | 'read_failed'
      | 'timeout'
      | 'budget'
      | 'late'
      | 'unsupported'
      | null;
    typed: 'matched' | 'mismatch' | 'unreadable' | null;
    ms: number;
  } | null;
}

/**
 * A build's test results (`GET /v1/builds/test-cases`, the Hub's `TestCaseReads`): one row per
 * test id, a verdict per variant and every attempt under it.
 */
export interface TestSessionLink {
  sessionId: string;
  role: string | null;
  device: { name: string | null; platform: string | null };
  /** The test's window on the session; both null for a whole-session link. */
  from: string | null;
  to: string | null;
  status: string;
}

export interface TestAttempt {
  id: string;
  attempt: number;
  status: string;
  /** `session` or `report`: where its verdict came from. */
  source: string;
  startedAt: string;
  durationMs: number | null;
  /** The failure text a test or report gave, at most 4000 characters. */
  message: string | null;
  sessions: TestSessionLink[];
}

export interface TestVariant {
  /** '' when the test has none. */
  variant: string;
  /** Its newest attempt's. */
  status: string;
  flaky: boolean;
  /** Oldest first. */
  attempts: TestAttempt[];
}

export interface TestRow {
  testCase: string;
  suite: string | null;
  variants: TestVariant[];
}

export interface TestPage {
  tests: TestRow[];
  next: string | null;
}

/** A test a session served (`GET /v1/sessions/:id/test-cases`), in the order it began there. */
export interface SessionTestCase {
  testCaseId: string;
  testCase: string;
  suite: string | null;
  variant: string;
  attempt: number;
  status: string;
  /** The failure text its test or a report gave. */
  message: string | null;
  role: string | null;
  /** This session's own window's `endTest` verdict; null while it runs or when none was given. */
  windowStatus: string | null;
  from: string | null;
  to: string | null;
}

/** A file stored for a session: a screenshot or a device log. */
export interface SessionArtifact {
  id: string;
  name: string;
  size: number;
  createdAt: number;
}

export interface RecordingFile {
  id: string;
  name: string;
  size: number;
}

export interface AppRecord {
  id: string;
  /** The uploaded file's name. */
  name: string;
  platform: Platform | null;
  /** Android package or iOS bundle id, read from the file. */
  packageId: string;
  version: string | null;
  buildNumber: string | null;
  size: number;
  sha256: string;
  /** How the file is signed (XEN-112); null for apps uploaded before it was recorded. */
  signing: AppSigning | null;
  /** `simulator`: a zipped .app for iOS simulators only (ADR-0039); `device` otherwise. */
  buildTarget: 'device' | 'simulator';
  createdAt: number;
  /** The team whose members see it (ADR-0038); null: the whole organisation. */
  teamId: string | null;
}

export type AppSigning =
  | { platform: 'android'; schemes: string[] }
  | {
      platform: 'ios';
      profile: {
        name: string | null;
        kind: 'development' | 'ad_hoc' | 'enterprise' | 'app_store';
        expiresAt: string;
        devices: string[] | 'all';
      };
    }
  | { platform: 'ios'; target: 'simulator'; codeSigned: boolean };

export interface KpiSeries {
  active_sessions: number[];
  queue_depth: number[];
  pass_rate_24h: number[];
  free_devices: number[];
  healing_rate: number[];
}

/** One CPU and memory sample of a session (`GET /v1/sessions/:id/metrics`, docs/adr/0035). */
export interface MetricPoint {
  t: number;
  deviceCpu: number | null;
  deviceMemMb: number | null;
  deviceMemTotalMb: number | null;
  appCpu: number | null;
  appMemMb: number | null;
  app: string | null;
}

export interface SessionMetrics {
  sessionId: string;
  platform: string | null;
  intervalMs: number;
  appId: string | null;
  series: { deviceCpu: boolean; deviceMem: boolean; appCpu: boolean; appMem: boolean };
  recording: 'sampling' | 'stopped' | 'off';
  samples: MetricPoint[];
  /** Its limits and how it did (docs/adr/0035); null without limits before it is rolled up. */
  performance?: PerformanceVerdict | null;
}

export type PerfMetric = 'appCpu' | 'appMemMb' | 'deviceCpu' | 'deviceMemMb';
export type PerfStat = 'max' | 'avg' | 'p95';

export interface PerformanceCheck {
  metric: PerfMetric;
  stat: PerfStat;
  limit: number;
  value: number | null;
  breached: boolean;
}

/** `none` (no limits), `pending` until rolled up, then `passed`, `breached` or `no_data`. */
export type PerformanceVerdictWord = 'none' | 'pending' | 'passed' | 'breached' | 'no_data';

export interface PerformanceVerdict {
  verdict: PerformanceVerdictWord;
  thresholds: Partial<Record<PerfMetric, Partial<Record<PerfStat, number>>>> | null;
  checks: PerformanceCheck[];
  evaluatedAt: string | null;
}

export interface PerformanceTrendSeries {
  avg: number | null;
  p95: number | null;
  peak: number | null;
}

/** `GET /v1/sessions/performance-trends` (PERF-012). */
export interface PerformanceTrends {
  by: 'day' | 'build';
  appId: string | null;
  platform: string | null;
  points: {
    key: string;
    startedAt: string;
    sessions: number;
    overLimit: number;
    series: Record<PerfMetric, PerformanceTrendSeries>;
  }[];
  apps: { appId: string; platform: string | null; sessions: number }[];
}

/** `GET /v1/sessions/:id/failure` (docs/adr/0036). */
export interface SessionFailure {
  sessionId: string;
  status: string | null;
  reason: string | null;
  category: string | null;
  /** The provider's likely cause, plain text. */
  analysis: string | null;
  diagnosis: 'on' | 'off';
}

/** One crash or ANR of a session (`GET /v1/sessions/:id/crashes`, docs/adr/0058). */
export interface SessionCrash {
  id: string;
  kind: 'crash' | 'anr';
  process: string;
  pid: number | null;
  /** True when the process is the app under test; null when that is not known. */
  app: boolean | null;
  /** Epoch milliseconds. */
  at: number;
  summary: string;
  source: 'logcat' | 'ios_crash_report';
  /**
   * The file name an iPhone crash report was stored under, as a `device_log` of the session (not
   * an artifact id; `crashReportLogId` finds the log). Null for a logcat crash.
   */
  artifact: string | null;
}

/** A mark over a recording (docs/adr/0037): coordinates from 0 to 1 of the picture. */
export interface RecordingMark {
  id: string;
  at: string;
  endAt: string | null;
  shape: 'rect' | 'circle' | 'arrow' | 'freehand' | 'text';
  geometry: { x: number; y: number; w?: number; h?: number; points?: [number, number][] };
  color: string;
  text: string | null;
  createdBy: { type: string; id: string };
}

export interface RecordingBookmark {
  id: string;
  at: string;
  label: string;
  note: string | null;
  source: 'test' | 'user';
  createdBy: { type: string; id: string };
}

export interface RecordingPart {
  artifactId: string;
  name: string | null;
  startedAt: string;
  approximate: boolean;
  sizeBytes: number;
  sha256: string;
}

/** `GET /v1/sessions/:id/recording`. */
export interface RecordingView {
  sessionId: string;
  groupId: string | null;
  role: string | null;
  status: string | null;
  startedAt: string | null;
  endedAt: string | null;
  device: { udid: string | null; name: string | null; platform: string | null } | null;
  parts: RecordingPart[];
  marks: RecordingMark[];
  bookmarks: RecordingBookmark[];
}
