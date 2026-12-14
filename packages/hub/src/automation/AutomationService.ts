import { ROOT_CONTEXT, SpanStatusCode, type Context, type Span } from '@opentelemetry/api';
import {
  ATTR,
  countCommand,
  countHeal,
  countSessionEnd,
  countSessionStart,
  endWithReply,
  inboundContext,
  recordHealAttempt,
  nodeTraceOf,
  routeOf,
  type NodeTraceContext,
  startCommandSpan,
  startSessionCreate,
  startSessionSpan,
  traceIdOf,
} from '../telemetry/tracing';
import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { createLogger, nodeProtocol } from '@xenon-device-management/core';
import { endVerdictFromArgs, ignoredCapabilities, testRefFromArgs } from '../testcases/identity';
import { cut, messageText } from '../testcases/text';
import {
  MAX_TEST_CASES_PER_BUILD,
  MAX_WINDOWS_PER_SESSION,
  type TestCaseService,
} from '../testcases/TestCaseService';
import {
  AUTOMATION_APP_CAPABILITY,
  CommandError,
  NETWORK_TUNNEL_CAPABILITY,
  type NodeGateway,
} from '../node-gateway/NodeGateway';
import { safeEqual } from '../auth/secrets';
import { hashCredential } from '../node-gateway/NodeGateway';
import {
  admitNodeChannel,
  certificateMatchesPin,
  type NodeChannelMode,
} from '../node-gateway/NodeTls';
import type { AllocatedSession, LeasedSessionService } from '../session/LeasedSessionService';
import { can, type Principal } from '../auth/principal';
import type {
  NetworkTunnelService,
  TunnelRecord,
  UseRefusal,
} from '../network/NetworkTunnelService';
import { hostAllowed, localTarget } from '../network/frames';
import {
  SESSION_OWNED_BY_ANOTHER,
  mayActOnSession,
  type SessionCreator,
} from '../auth/sessionOwnership';
import { ReservationOwnerError } from '../reservation/ReservationManager';
import { PoolAccessError, SelectorError } from '../device/selection';
import { SdkLeaseError } from '../lease/SdkLeaseService';
import type { SessionHistory } from '../session/SessionHistory';
import {
  asksAppInstall,
  installsApp,
  emulatorOnlyScript,
  pluginText,
  debugLevel,
  DEBUG_LEVELS,
  pluginVerdict,
  translatePluginCapabilities,
  xenonScript,
  isVisionScript,
  visionRoute,
  type VisionRoute,
  type VisionScriptKind,
  type XenonScriptKind,
} from './pluginCompat';
import {
  VISION_LOCATORS,
  VisionError,
  VisionSession,
  isVirtualElementId,
  type VisionCommands,
} from '../vision/VisionCommands';
import { CommandAddresses, withoutCommandSecrets } from './commandAddress';
import {
  CommandTimeline,
  describeCommand,
  errorOf,
  type TimelineCursor,
  type TimelineEntry,
} from './CommandTimeline';
import {
  appIdOf,
  isNoSuchElement,
  locatorOf,
  selfHealingWanted,
  sessionTiers,
  startsInWeb,
  type HealingSession,
  type HubRequest,
  type SelfHealing,
} from '../healing/SelfHealing';
import { platformOf } from '../healing/locatorMatch';
import { ActionEffectChecker } from './ActionEffectChecker';
import { captureCaOf } from './captureCa';
import {
  checkedAction,
  parseActionEffect,
  type ActionEffectProps,
  type EffectOutcome,
} from './actionEffect';
import {
  AUTOWAIT_DEFAULTS,
  autowaitAnswer,
  enabledCheckedAction,
  enabledTimeoutMessage,
  findLook,
  mergeAutowait,
  parseAutowait,
  type AutowaitProps,
} from './autowait';
import { claimUpgrade } from '../http/upgradeClaim';
import {
  AIRPLANE_CAPABILITY,
  NETWORK_AT_START,
  NETWORK_COMMAND,
  NORMAL,
  OFFLINE_CAPABILITY,
  PROFILE_LIST,
  afterAirplaneOn,
  airplaneArgument,
  airplaneRefusal,
  delayOnly,
  isNetworkProfile,
  lossNotApplied,
  lossNote,
  lossPpmOf,
  NETWORK_LOSS,
  offlineRefusal,
  profileAtStart,
  requestedAirplane,
  requestedLoss,
  requestedProfile,
  shapes,
  reshapesAfterAirplane,
  settledAtStart,
  stateOf,
  type NetworkProfile,
  type NetworkState,
} from './networkProfiles';
import {
  CAPTURE_CAPABILITY,
  CAPTURE_COMMAND,
  CAPTURE_SCRIPTS,
  captureRefusal,
  isCaptureScript,
  requestedCapture,
  ruleRefusal,
  type CaptureParams,
  type CaptureScript,
} from './networkCapture';
import { metricsFor, sessionAppPackage } from '../session/SessionMetricsService';
import {
  describeBreaches,
  parseThresholds,
  requestedThresholds,
  type SessionPerformance,
  type Thresholds,
} from '../session/SessionPerformance';
import { parseCapabilities } from '../device/capabilities';
import { readLibraryAppRef, scrubAppPath, withApp } from './libraryAppRef';
import {
  LIBRARY_APP_CAPABILITY,
  libraryAppOf,
  type LibraryAppBinding,
} from '../session/sessionApp';
// Types only: the library (and the object store behind it) loads with artifact storage, and
// /wd/hub must load without it.
import type { AppLibraryError, AppLibraryService } from '../apps/AppLibraryService';

export { sessionAppPackage };

/** A vision command, as the request named it (docs/adr/0041). */
type VisionCommand =
  | { kind: 'script'; script: VisionScriptKind; args: unknown[] }
  | { kind: 'route'; route: VisionRoute; payload: any }
  | { kind: 'find'; strategy: string; selector: string; many: boolean }
  | { kind: 'element'; method: string; id: string; command: string; body: string | undefined };

const VIRTUAL_ELEMENT = /^\/element\/(omni_[^/]+)(\/.*)$/;

/** The vision command a request is, or null: a plugin route, an AI find, a virtual element. */
export function visionCommandOf(
  method: string,
  rest: string,
  body: string | undefined,
): VisionCommand | null {
  const route = visionRoute(method, rest);
  if (route) {
    let payload: any = {};
    try {
      payload = body ? JSON.parse(body) : {};
    } catch {
      payload = {};
    }
    return { kind: 'route', route, payload: payload && typeof payload === 'object' ? payload : {} };
  }
  if (method === 'POST' && (rest === '/element' || rest === '/elements') && body) {
    try {
      const { using, value } = JSON.parse(body);
      if ((VISION_LOCATORS as readonly string[]).includes(using)) {
        return {
          kind: 'find',
          strategy: using,
          selector: typeof value === 'string' ? value : '',
          many: rest === '/elements',
        };
      }
    } catch {
      return null;
    }
  }
  const element = VIRTUAL_ELEMENT.exec(rest);
  if (element && isVirtualElementId(element[1])) {
    return { kind: 'element', method, id: element[1], command: element[2], body };
  }
  return null;
}

/** The plugin's script payload: its first argument when that is an object, else nothing. */
function payloadOf(args: unknown[]): any {
  const first = args[0];
  return first && typeof first === 'object' && !Array.isArray(first) ? first : {};
}

function runVision(
  vision: VisionCommands,
  s: VisionSession,
  request: HubRequest,
  command: VisionCommand,
): Promise<unknown> {
  if (command.kind === 'find') {
    return vision.find(s, request, command.strategy, command.selector, command.many);
  }
  if (command.kind === 'element') {
    return vision.element(s, request, command.method, command.id, command.command, command.body);
  }
  const what = command.kind === 'script' ? command.script : command.route;
  const payload = command.kind === 'script' ? payloadOf(command.args) : command.payload;
  switch (what) {
    case 'smartTap':
      return vision.smartTap(s, request, payload);
    case 'omniClick':
      return vision.omniClick(s, request, payload);
    case 'visualTap':
      return vision.visualTap(s, request, payload);
    case 'uiInventory':
    case 'uiScanExport':
      return vision.uiInventory(s, request, payload);
    case 'analyzeScreen':
    case 'omniScan':
      return vision.analyzeScreen(s, request);
    case 'assertVisualState':
      return vision.assertVisualState(
        s,
        request,
        command.kind === 'script' ? command.args : [command.payload],
      );
    case 'testLocator':
      return vision.testLocator(s, request, payload);
    case 'verifyLocator':
      return vision.verifyLocator(s, request, payload);
  }
}

/** Listed by a Node that samples sessions' CPU and memory (docs/adr/0035). */
const SESSION_METRICS_CAPABILITY = 'session.metrics';
/** How long a Node may take over a network profile: its own bound is 45 s (docs/adr/0049). */
const NETWORK_TIMEOUT_MS = 60_000;
/** Why a capture on an iPhone is refused before any device is leased. */
const NO_IPHONE_CAPTURES =
  'No iPhone here is set up for network capture: run xenon-node ios-capture-setup --udid <udid> on its Node and follow the steps it prints (docs/adr/0034)';
/** Why a tunnel on an iPhone is refused before any device is leased (docs/adr/0025). */
const NO_IPHONE_TUNNELS =
  'No iPhone here is set up for network tunnels: run xenon-node ios-capture-setup --udid <udid> on its Node (with XENON_IOS_CAPTURE_PRIVATE on) and follow the steps it prints (docs/adr/0025)';
/**
 * The Node holds a simulator's `automation.start` until its grant has recorded the simulator's
 * baseline and settings, up to `SETTLE_WAIT` (160 s, `crates/xenon-node/src/hub.rs`), and only
 * then starts Appium (docs/adr/0039). The Hub waits that much longer for a simulator, with a
 * margin, so a cold simulator's first session is not refused as `appium_start_failed`. Keep it
 * above the Node's `SETTLE_WAIT`. A real device, an emulator and an older Node (which does not
 * wait) are unaffected: only a slow start of a simulator is waited on longer.
 */
export const SIMULATOR_SETTLE_ALLOWANCE_MS = 180_000;

/**
 * Listed by a Node, and by each device it can do it for, that fetches a library app inside
 * `automation.start` and answers its path (ADR-0060).
 */
export const AUTOMATION_APP = AUTOMATION_APP_CAPABILITY;
/**
 * What a start that carries an app gets beyond the usual: the Node's fetch is bounded at 270 s,
 * and Appium installs the build in `POST /session` after it.
 */
export const APP_START_ALLOWANCE_MS = 300_000;
/**
 * How often a session being created renews its lease. Only a test's commands renew it once it
 * runs, and a start (a simulator's allowances, an app's fetch and install) can outlast it.
 */
export const START_RENEW_INTERVAL_MS = 60_000;
import type { AuditSink } from '../audit/AuditService';
import { actorOf } from '../audit/context';
import type { SelectorHealthService } from '../healing/SelectorHealthService';
import type { HealingDefaults } from '../healing/HealingSettings';

const log = createLogger('AutomationService');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the WebDriver endpoint answers with: an HTTP status and a JSON-ish body. */
export interface WebDriverReply {
  status: number;
  body: string;
  /** Extra response headers: the correlation ids of the command (docs/adr/0026). */
  headers?: Record<string, string>;
}

/** What the WebDriver router knows about a request beyond its method, path and body. */
export interface CommandContext {
  /** The client's own request id (`X-Request-Id`, `traceparent`), kept with the timeline entry. */
  clientRequestId?: string | null;
  /** The request's W3C trace context, so the Hub's spans join the test's trace (ADR-0040). */
  traceparent?: unknown;
  tracestate?: unknown;
  /** Aborted when the client hangs up: an autowait stops asking the device (catalogue AUT-013). */
  signal?: AbortSignal;
}

export interface AutomationOptions {
  db: any;
  gateway: Pick<NodeGateway, 'sendCommand'> & Partial<Pick<NodeGateway, 'supports'>>;
  /** Where every command is recorded (XEN-123); without it nothing is. */
  timeline?: CommandTimeline;
  /** Private-network tunnels (ADR-0025); without it, sessions asking for one are refused. */
  networkTunnels?: Pick<
    NetworkTunnelService,
    'authorizeUse' | 'openChannel' | 'closeChannel' | 'recordUse' | 'refuseAfterAllocation'
  >;
  sessions: Pick<LeasedSessionService, 'create' | 'renew' | 'end' | 'get'>;
  /** Where capture starts are audited (docs/adr/0034). */
  audit?: AuditSink;
  /** The plugin's OCR and AI vision commands (docs/adr/0041); without it they are refused. */
  vision?: VisionCommands | null;
  /** Self-healing of root finds (docs/adr/0031); without it nothing heals or is learnt. */
  healing?: {
    engine: SelfHealing;
    store: Pick<SelectorHealthService, 'recordHeal'>;
    /** The organisation's own default (`healing_settings`); without it the Hub's applies. */
    settings?: HealingDefaults;
  };
  /** The sessions' records; without it a test cannot name or tag its session. */
  history?: Pick<SessionHistory, 'rename' | 'addTag' | 'captureStarted'>;
  /** Lease length for an automation session; renewed by every command. */
  leaseTtlMs?: number;
  /** Keeps `xenon: bookmark` (docs/adr/0037). */
  marks?: Pick<import('../recordings/RecordingMarks').RecordingMarks, 'addBookmark'>;
  /** `xenon:performanceThresholds` and `xenon: assertPerformance` (docs/adr/0035). */
  performance?: Pick<SessionPerformance, 'expect' | 'assert'>;
  /** `xenon: startRecording` / `xenon: stopRecording` (docs/adr/0048). */
  recording?: Pick<import('../recordings/RecordingControl').RecordingControl, 'start' | 'stop'>;
  /** How long a new session may wait for a device. */
  queueTimeoutMs?: number;
  /**
   * Appium start-up plus the Node opening its tunnel. A simulator gets
   * `SIMULATOR_SETTLE_ALLOWANCE_MS` more for `automation.start` (docs/adr/0039).
   */
  startTimeoutMs?: number;
  /** One WebDriver command, end to end. Appium session creation can take minutes. */
  requestTimeoutMs?: number;
  sweepIntervalMs?: number;
  /**
   * The app library (ADR-0060): a session naming `xenon://<app id>` in `appium:app` gets that
   * build. Without it, such a session is refused (artifact storage is not configured).
   */
  apps?: Pick<AppLibraryService, 'resolveForSession' | 'startParams'>;
  /** How often a session being created renews its lease, from the grant until it is active. */
  startRenewIntervalMs?: number;
  /**
   * `xenon: startTest` / `xenon: endTest`, and a failed test failing its session at the quit.
   * Without it the two scripts are refused and a quit ends as it always did.
   */
  testCases?: Pick<TestCaseService, 'openWindow' | 'closeWindow' | 'failedForEnd'>;
}

interface Tunnel {
  id: string;
  nodeId: string;
  socket: WebSocket | null;
  connected: Promise<void>;
  resolveConnected: () => void;
  rejectConnected: (err: Error) => void;
  nextId: number;
  pending: Map<number, { resolve: (r: WebDriverReply) => void; timer: NodeJS.Timeout }>;
  /**
   * The library app's file on the Node and the reference the client wrote (ADR-0060). Every
   * reply on the tunnel shows the reference instead of the path: the create's, a test's later
   * commands', and the Hub's own requests (healing, vision, the inspector).
   */
  app: TunnelApp | null;
}

interface TunnelApp {
  path: string;
  /** The path as it appears inside a JSON string. */
  escaped: string;
  written: string;
}

/** A reply body with the Node's path of the session's app replaced by the client's reference. */
function withoutAppPath(body: string, app: TunnelApp | null): string {
  if (!app || typeof body !== 'string') return body;
  // Replies can be large (a page source, a screenshot): copied only when the path is in them.
  if (!body.includes(app.path) && !body.includes(app.escaped)) return body;
  return scrubAppPath(body, app.path, app.written);
}

/**
 * A library app a create names (ADR-0060), and what its `app.install` audit event says. Filled in
 * as the create goes, and recorded once when it answers, whichever way it ends.
 */
interface CreateApp {
  appId: string | null;
  written: string;
  packageId?: string;
  sessionId?: string;
  deviceId?: string;
  udid?: string;
  /** Set once Appium's session exists: the build was handed to it. */
  provided: boolean;
  /** Why it was not, as a code: never Appium's or the Node's words. */
  reason?: string;
}

/** What a create shares with `newSession`, which settles it however the create ends. */
interface Starting {
  /** The v1 session, from the grant until the create answers. */
  id?: string;
  /** Renews the lease from the grant until the session is active. */
  renewal?: { lost: boolean; stop(): void };
  app?: CreateApp;
}

/**
 * The Node's refusals of a library app it was asked to fetch (the codes of `app.install`): only
 * the codes nothing else in an `automation.start` answers (crates/xenon-node `apps.rs`
 * `fetch_for_session`, `sim_install.rs`). Not `unsupported` or `invalid_params`, which a start
 * also answers for a tunnel or capture it cannot serve: the Hub checks the app's own
 * `unsupported` cases (`automation.app`, `app.install`) before the start.
 */
const APP_FETCH_CODES: ReadonlySet<string> = new Set([
  'download_failed',
  'checksum_mismatch',
  'platform_mismatch',
  'protected_app',
  'baseline_app',
  'baseline_unknown',
  'wrong_target',
  'invalid_app',
  'install_failed',
]);

/** Shortest and longest local path of a library app the Hub believes from a Node. */
const APP_PATH_MIN = 8;
const APP_PATH_MAX = 4096;

/**
 * The Node's path of a session's library app, or null when it is not one: every reply on the
 * tunnel has it replaced, so a short or relative value could rewrite unrelated text.
 */
function readableAppPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.length < APP_PATH_MIN || value.length > APP_PATH_MAX) return null;
  // POSIX, or a Windows drive path.
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) ? value : null;
}

function isAppLibraryError(err: unknown): err is AppLibraryError {
  return err instanceof Error && err.name === 'AppLibraryError' && 'status' in err;
}

/** What a client is told about a library app the Hub refused (same words for hidden and gone). */
function appRefusal(err: AppLibraryError): string {
  return err.code === 'not_found' ? 'unknown app' : err.message;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** `xenon:capabilities` as a list: an array, or a comma-separated string. */
function capabilityList(listed: unknown): unknown[] {
  return Array.isArray(listed)
    ? listed
    : typeof listed === 'string'
      ? listed.split(',').map((c) => c.trim())
      : [];
}

/** The Hub's own record, deleted wherever Appium would read a client's copy of it. */
function withoutLibraryApp(caps: Record<string, unknown>): Record<string, unknown> {
  return withoutCapability(caps, LIBRARY_APP_CAPABILITY);
}

/** `caps` without `name`, at the top level and inside `appium:options` or `options`. */
function withoutCapability(caps: Record<string, unknown>, name: string): Record<string, unknown> {
  const out = { ...caps };
  delete out[name];
  for (const key of ['appium:options', 'options']) {
    const options = out[key];
    if (options && typeof options === 'object' && !Array.isArray(options)) {
      const copy = { ...(options as Record<string, unknown>) };
      delete copy[name];
      out[key] = copy;
    }
  }
  return out;
}

const ACTION_EFFECT_CAPABILITY = 'xenon:actionEffect';

/** What an action effect check answers around one forwarded command. */
interface EffectRun {
  result: { reply: WebDriverReply; requestId: number | null };
  effect: EffectOutcome | null;
  /** The check's own time, also when the command failed and there is no verdict. */
  ms: number;
  /** An earlier `no_effect` row the screen proved late. */
  correct: string | null;
}

interface AutomationSession {
  /** Appium's session id, which the client uses in every URL. */
  appiumId: string;
  /** The v1 session that holds the device's lease. */
  leaseSession: AllocatedSession;
  /** Organisation of the principal that created it; only that organisation can use it. */
  orgId: string;
  /** Who created it: the actor `LeasedSessionService.create` recorded on its session request. */
  creator: SessionCreator;
  tunnel: Tunnel;
  /** The private-network channel this session's Node opened (ADR-0025), if it asked for one. */
  networkChannelId: string | null;
  lastRenewedAt: number;
  timeline: TimelineCursor;
  /** What the test said about itself with `xenon: status`; decides a quit's result. */
  declared: { result: 'success' | 'failed'; reason: string | null } | null;
  /** Its self-healing state; null when healing is off for it or the platform is unknown. */
  healing: HealingSession | null;
  /** Its virtual elements and screen reads (docs/adr/0041), dropped with the session. */
  vision: VisionSession;
  /** Its network profile (docs/adr/0032); every forwarded command waits its delay. */
  network: NetworkState;
  /**
   * The UDP loss it asked for (docs/adr/0049), parts per million; 0 for none. Asked again with
   * every profile that shapes, so a profile switch or airplane mode's end keeps it.
   */
  packetLossPpm: number;
  /** Whether the device is in airplane mode by the session's asking (docs/adr/0032). */
  airplane: boolean;
  /** Whether its traffic is captured (docs/adr/0034). */
  capturing: boolean;
  /** Its span (ADR-0040), ended with the session, and the context its commands start under. */
  span?: Span;
  spanContext?: Context;
  /** Screenshots after each command that changes the screen (`xenon:screenshotOnEveryCommand`). */
  stepShots: StepShots | null;
  /**
   * False on a simulator whose Node did not opt in to app installs (docs/adr/0039): an app it
   * installs runs as the Node's macOS user, so `mobile: installApp` is refused.
   */
  appInstalls: boolean;
  /** Its implicit wait (catalogue AUT-013): `xenon:autowait`, changed by the test's scripts. */
  autowait: AutowaitProps;
  /** Whether a failed command gets a screenshot (`xenon:failureScreenshots`, ADR-0026). */
  failureScreenshots: boolean;
  /** Whether a tap or typing changed the screen (`xenon:actionEffect`); null when not asked. */
  actionEffect: ActionEffectChecker | null;
}

/**
 * One session's per-command screenshots: taken one at a time, in order, a little after the
 * command's reply (never before it, so a command is not slower), up to a cap that bounds storage.
 */
export class StepShots {
  private chain: Promise<unknown> = Promise.resolve();
  private waiting = 0;
  taken = 0;

  constructor(
    private readonly max = MAX_STEP_SHOTS,
    private readonly maxWaiting = MAX_STEP_SHOTS_WAITING,
  ) {}

  /** Queue `take` unless the cap is reached or too many are already waiting. */
  enqueue(take: () => Promise<void>): boolean {
    if (this.taken >= this.max || this.waiting >= this.maxWaiting) return false;
    this.taken++;
    this.waiting++;
    // A failed shot must not stop the ones behind it.
    this.chain = this.chain
      .then(take)
      .catch(() => undefined)
      .finally(() => this.waiting--);
    return true;
  }
}

/** Per session, as many screenshots as this: 200 is about a long test's every step. */
const MAX_STEP_SHOTS = 200;
/** Behind a slow device the queue drops newer steps instead of growing. */
const MAX_STEP_SHOTS_WAITING = 8;

/**
 * Whether a command that succeeded may have changed what the screen shows: a tap, typing, a
 * gesture, navigation, an alert answered, a `mobile:` script. Finds and reads never do.
 */
export function changesScreen(method: string, rest: string, status: number): boolean {
  if (method !== 'POST' || status >= 400) return false;
  return /^\/(element\/[^/]+\/(click|value|clear)|(url|back|forward|refresh|actions|keys|orientation)$|alert\/(accept|dismiss|text)$|appium\/|execute\/|touch\/)/.test(
    rest,
  );
}

/** A network profile the device could not take. */
class NetworkProfileError extends Error {}

/** What a new session asks of a private-network tunnel (ADR-0025). */
export interface NetworkRequest {
  tunnelId: string;
  /** Phone `localhost` ports forwarded to the tester's `localhost`. */
  ports: number[];
  /** Route the phone's HTTP(S) through the tunnel as a system proxy. */
  proxy: boolean;
}

/** At most this many forwarded ports per session. */
export const MAX_NETWORK_PORTS = 16;

/**
 * `xenon:networkTunnel`, `xenon:networkPorts` and `xenon:networkProxy`, checked for shape only.
 * Null when no tunnel is asked for; a string naming the problem when malformed.
 */
export function networkRequestOf(caps: Record<string, unknown>): NetworkRequest | null | string {
  const tunnelId = caps['xenon:networkTunnel'];
  const ports = caps['xenon:networkPorts'];
  const proxy = caps['xenon:networkProxy'];
  if (tunnelId === undefined || tunnelId === null) {
    return ports !== undefined || proxy !== undefined
      ? 'xenon:networkPorts and xenon:networkProxy need xenon:networkTunnel'
      : null;
  }
  if (typeof tunnelId !== 'string' || tunnelId.length === 0 || tunnelId.length > 100) {
    return 'xenon:networkTunnel must be a tunnel id';
  }
  if (proxy !== undefined && typeof proxy !== 'boolean') {
    return 'xenon:networkProxy must be true or false';
  }
  const list = ports === undefined ? [] : ports;
  if (
    !Array.isArray(list) ||
    list.length > MAX_NETWORK_PORTS ||
    !list.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535)
  ) {
    return `xenon:networkPorts must be a list of at most ${MAX_NETWORK_PORTS} port numbers`;
  }
  const request = { tunnelId, ports: [...new Set(list as number[])], proxy: proxy !== false };
  if (!request.proxy && request.ports.length === 0) {
    return 'xenon:networkProxy is false and xenon:networkPorts is empty: nothing to route';
  }
  return request;
}

/**
 * Why an iOS session cannot have the tunnel it asks for, whatever the tunnel (docs/adr/0025), or
 * null. An iPhone's tunnel is its capture port's proxy: there is no `adb reverse` for ports, and
 * nothing to route without the proxy. Read before the shape check, so `xenon:networkProxy: false`
 * alone is answered for iOS rather than as "nothing to route".
 */
export function iosTunnelRefusal(caps: Record<string, unknown>): string | null {
  const tunnelId = caps['xenon:networkTunnel'];
  if (tunnelId === undefined || tunnelId === null) return null;
  const platform = String(caps.platformName ?? caps['appium:platformName'] ?? '').toLowerCase();
  if (platform !== 'ios') return null;
  const ports = caps['xenon:networkPorts'];
  if (Array.isArray(ports) && ports.length > 0) {
    return 'xenon:networkPorts is not available on iOS: the phone sends localhost directly, see docs/adr/0025';
  }
  if (caps['xenon:networkProxy'] === false) {
    return "xenon:networkProxy cannot be false on iOS: an iPhone's tunnel is its proxy, see docs/adr/0025";
  }
  if (String(caps['xenon:deviceType'] ?? '').toLowerCase() === 'simulator') {
    // No simulator lists network.tunnel: refused here rather than queued to time out.
    return 'Network tunnels are not available on iOS simulators, only on iPhones set up for them (docs/adr/0025)';
  }
  return null;
}

const USE_REFUSALS: Record<UseRefusal, [number, string, (id: string) => string]> = {
  unknown: [400, 'invalid argument', (id) => `Unknown network tunnel ${id}`],
  not_owner: [403, 'session not created', () => 'network tunnel belongs to another user'],
  closed: [400, 'invalid argument', (id) => `Network tunnel ${id} is closed or expired`],
  not_connected: [
    400,
    'session not created',
    (id) => `Network tunnel ${id} has no client attached; start xenon-tunnel first`,
  ],
};

/** WebDriver error body, as clients expect it. */
/** What a command answers when its client hung up during an autowait: nothing more is sent. */
function clientGone(): WebDriverReply {
  return webdriverError(
    500,
    'unknown error',
    'The client closed the connection; autowait stopped waiting',
  );
}

/** A sleep that ends early when the client hangs up. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** The device connection's own failure (`forward`): no answer from Appium at all. */
function unreachable(reply: WebDriverReply): boolean {
  return reply.status === 502 || reply.status === 504;
}

/** What a test is answered when `xenon: startTest` cannot open its window. */
const TEST_START_REFUSALS: Record<
  'too_many' | 'unknown_session' | 'manual' | 'not_running',
  string
> = {
  too_many: `too many tests: a session opens at most ${MAX_WINDOWS_PER_SESSION}, a build holds at most ${MAX_TEST_CASES_PER_BUILD}`,
  unknown_session: 'this session has no history to keep tests in',
  manual: 'a manual session is never a test case',
  not_running: 'this session has ended',
};

/** A `/elements` answer that found nothing: 200 with an empty list. */
function isEmptyList(reply: WebDriverReply): boolean {
  if (reply.status !== 200) return false;
  try {
    const value = JSON.parse(reply.body)?.value;
    return Array.isArray(value) && value.length === 0;
  } catch {
    return false;
  }
}

export function webdriverError(status: number, error: string, message: string): WebDriverReply {
  return { status, body: JSON.stringify({ value: { error, message, stacktrace: '' } }) };
}

const DEFAULT_AUTOMATION: Record<string, string> = { android: 'UiAutomator2', ios: 'XCUITest' };

/** W3C capabilities: alwaysMatch merged with the first firstMatch entry. */
export function mergeCapabilities(body: any): Record<string, unknown> {
  const caps = body?.capabilities ?? {};
  const first =
    Array.isArray(caps.firstMatch) && caps.firstMatch.length > 0 ? caps.firstMatch[0] : {};
  return { ...(caps.alwaysMatch ?? {}), ...first };
}

/**
 * Capabilities a client never chooses. `udid` is the leased device; `webDriverAgentUrl` names the
 * WebDriverAgent the Node started for this session (XEN-051). Taken from a client, either could
 * point Appium at another device or another session's runner on the same Node.
 */
const PINNED_CAPABILITIES = new Set(['udid', 'webdriveragenturl']);

function withoutPinned(caps: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(caps)) {
    if (!PINNED_CAPABILITIES.has(key.replace(/^appium:/, '').toLowerCase())) out[key] = value;
  }
  return out;
}

/** The capabilities Appium gets: pinned to the leased device, with a sensible driver. */
export function capabilitiesForDevice(
  requested: Record<string, unknown>,
  device: AllocatedSession['device'],
): Record<string, unknown> {
  const platform = (device.platform ?? '').toLowerCase();
  // The Hub's own record of a library app is never Appium's (ADR-0060), nor is its action effect
  // check, which only the Hub runs.
  const caps = withoutPinned(
    withoutCapability(withoutLibraryApp(requested), ACTION_EFFECT_CAPABILITY),
  );
  // Appium lifts what is inside `appium:options` to the top level, over what is already there.
  const options = caps['appium:options'];
  if (options && typeof options === 'object' && !Array.isArray(options)) {
    caps['appium:options'] = withoutPinned(options as Record<string, unknown>);
  }
  caps['appium:udid'] = device.udid;
  if (!caps['appium:automationName'] && DEFAULT_AUTOMATION[platform]) {
    caps['appium:automationName'] = DEFAULT_AUTOMATION[platform];
  }
  return caps;
}

/**
 * What the Node collects for the session (docs/adr/0026), sent with `automation.start`. Failure
 * screenshots and the device log are on unless the client turns them off:
 * `xenon:failureScreenshots: false`, `xenon:deviceLogs: false`. Appium's own log holds more than
 * the timeline, so it is off unless the test asks: `xenon:debugLog: true`.
 */
export function stepScreenshotsRequested(requested: Record<string, unknown>): boolean {
  const v = requested['xenon:screenshotOnEveryCommand'];
  return v === true || v === 'true';
}

/**
 * `xenon:actionEffect`: whether the Hub checks that each tap or typing changed the screen, and
 * how long it waits for a change. Unlike the switches above, a string is refused, not read as a
 * switch: it is a diagnostic mode that slows every action, so it is only on when plainly asked.
 */
export function actionEffectRequested(
  requested: Record<string, unknown>,
): ActionEffectProps | { error: string } {
  // Only the top level is read: one inside `appium:options` would be dropped before Appium and
  // leave the check off silently, so it is refused instead.
  for (const key of ['appium:options', 'options']) {
    const nested = requested[key];
    if (nested && typeof nested === 'object' && ACTION_EFFECT_CAPABILITY in nested) {
      return { error: `${ACTION_EFFECT_CAPABILITY} must be a top-level capability, not in ${key}` };
    }
  }
  const parsed = parseActionEffect(requested[ACTION_EFFECT_CAPABILITY]);
  return 'error' in parsed ? parsed : parsed.props;
}

export function evidenceFor(requested: Record<string, unknown>): {
  failure_screenshots: boolean;
  device_logs: boolean;
  debug_log: boolean;
  crashes: boolean;
} {
  const debug = requested['xenon:debugLog'];
  const deviceLogs = requested['xenon:deviceLogs'] !== false;
  return {
    failure_screenshots: requested['xenon:failureScreenshots'] !== false,
    device_logs: deviceLogs,
    debug_log: debug === true || debug === 'true',
    // The Node scans the device log it already reads for crashes and ANRs and sends session.crash
    // (docs/adr/0058); an older Node ignores the flag and sends nothing.
    crashes: deviceLogs,
  };
}

export { xenonScript };

const SCREENSHOT_COMMAND = 'device.screenshot';
const STEP_SCREENSHOT_TIMEOUT_MS = 30_000;

/** How shaped app traffic was shaped, for the timeline (docs/adr/0049). */
export function viaNote(n: NetworkState): string {
  if (n.appTraffic !== 'shaped' || !n.via) return '';
  return n.via === 'vpn' ? ' (on-phone VPN)' : ' (emulator console)';
}

/**
 * Appium sessions through the Hub. A client opens a WebDriver session at the Hub; the Hub leases
 * a matching device, tells its Node to start Appium for it, and forwards every WebDriver command
 * over a tunnel the Node opens outbound, so the Hub never needs to reach the Node. The device's
 * lease lives as long as the client keeps sending commands.
 */
/** How long a request the Hub stopped waiting for may still hold its caller's lock (3 min). */
export const LATE_REPLY_CEILING_MS = 3 * 60_000;

export class AutomationService {
  private readonly db: any;
  private readonly gateway: AutomationOptions['gateway'];
  private readonly networkTunnels: AutomationOptions['networkTunnels'] | null;
  private readonly sessions: AutomationOptions['sessions'];
  private readonly leaseTtlMs: number;
  /** Bookmarks of `xenon: bookmark` (docs/adr/0037); without it they are not kept. */
  private readonly marks: AutomationOptions['marks'] | null;
  private readonly performance: AutomationOptions['performance'] | null;
  private readonly recording: AutomationOptions['recording'] | null;
  private readonly queueTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly sweepIntervalMs: number;
  private readonly timeline: CommandTimeline | null;
  private readonly history: AutomationOptions['history'] | null;
  private readonly healing: AutomationOptions['healing'] | null;
  /**
   * The span context of the command an action effect check runs for: a session's checker is built
   * once, but each of its reads belongs under the command that caused it (docs/adr/0040).
   */
  private readonly effectTrace = new AsyncLocalStorage<NodeTraceContext | null>();
  private readonly vision: VisionCommands | null;
  private readonly audit: AuditSink | null;
  private readonly apps: AutomationOptions['apps'] | null;
  private readonly testCases: AutomationOptions['testCases'] | null;
  private readonly startRenewIntervalMs: number;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private readonly tunnels = new Map<string, Tunnel>();
  private readonly active = new Map<string, AutomationSession>();
  private readonly commandAddresses = new CommandAddresses();
  /**
   * Xenon sessions of Appium sessions being created: from the lease's grant until the create
   * answers, before `active` knows them (Appium and WebDriverAgent can take minutes to start).
   */
  private readonly starting = new Set<string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private readonly listeners: Array<[http.Server, (...args: any[]) => void]> = [];
  /** True once tunnels are served on the mutual-TLS Node listener (ADR-0016). */
  private mtls = false;

  private upgradeHandler(mode: NodeChannelMode) {
    return (req: http.IncomingMessage, socket: any, head: Buffer) =>
      this.onUpgrade(req, socket, head, mode);
  }

  private onUpgrade(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    mode: NodeChannelMode,
  ): void {
    const path = (req.url ?? '').split('?')[0];
    if (!path.startsWith(nodeProtocol.NODE_TUNNEL_WS_PREFIX)) return;
    claimUpgrade(req);
    let tunnelId: string;
    try {
      tunnelId = decodeURIComponent(path.slice(nodeProtocol.NODE_TUNNEL_WS_PREFIX.length));
    } catch {
      // A malformed escape must not throw out of the upgrade handler and take the Hub down.
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const admitted = admitNodeChannel(req, socket, mode);
    if (!admitted) return;
    void this.acceptTunnel(req, socket, head, tunnelId, admitted.certificateSha256);
  }

  constructor(options: AutomationOptions) {
    this.db = options.db;
    this.gateway = options.gateway;
    this.networkTunnels = options.networkTunnels ?? null;
    this.sessions = options.sessions;
    this.leaseTtlMs = options.leaseTtlMs ?? 10 * 60_000;
    this.marks = options.marks ?? null;
    this.performance = options.performance ?? null;
    this.recording = options.recording ?? null;
    this.queueTimeoutMs = options.queueTimeoutMs ?? 5 * 60_000;
    this.startTimeoutMs = options.startTimeoutMs ?? 120_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10 * 60_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 15_000;
    this.timeline = options.timeline ?? null;
    this.history = options.history ?? null;
    this.healing = options.healing ?? null;
    this.vision = options.vision ?? null;
    this.audit = options.audit ?? null;
    this.apps = options.apps ?? null;
    this.testCases = options.testCases ?? null;
    this.startRenewIntervalMs = options.startRenewIntervalMs ?? START_RENEW_INTERVAL_MS;
  }

  /** Record a timeline entry; returns the headers that name it to the client. */
  private record(cursor: TimelineCursor, entry: TimelineEntry): Record<string, string> {
    const headers: Record<string, string> = { 'X-Xenon-Session-Id': cursor.sessionId };
    const id = this.timeline?.record(cursor, entry);
    if (id) headers['X-Xenon-Command-Id'] = id;
    return headers;
  }

  /** A script the Hub answered with an error, noted so the timeline shows why a test stopped. */
  private noteFailure(
    session: AutomationSession,
    name: string,
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
    reply: WebDriverReply,
    withMessage = true,
  ): WebDriverReply {
    const failure = errorOf(reply.status, reply.body.toString());
    if (!failure) return reply;
    const headers = this.record(session.timeline, {
      kind: 'note',
      name,
      status: reply.status,
      error: failure.error,
      message: withMessage ? failure.message : null,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    return { ...reply, headers: { ...reply.headers, ...headers } };
  }

  /**
   * Serve tunnels on `server`; with `nodeServer` (the mutual-TLS Node listener, ADR-0016) serve
   * them there only, to Nodes with their pinned certificate, and refuse them on `server`.
   */
  attach(server: http.Server, nodeServer?: http.Server): void {
    this.mtls = nodeServer !== undefined;
    this.listen(server, nodeServer ? 'closed' : 'plain');
    if (nodeServer) this.listen(nodeServer, 'mtls');
    this.sweepTimer = setInterval(() => void this.sweep(), this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  private listen(server: http.Server, mode: NodeChannelMode): void {
    const handler = this.upgradeHandler(mode);
    server.on('upgrade', handler);
    this.listeners.push([server, handler]);
  }

  async close(): Promise<void> {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const [server, handler] of this.listeners.splice(0)) server.off('upgrade', handler);
    for (const session of [...this.active.values()])
      await this.finish(session, 'hub shutting down', 'failed');
    for (const client of this.wss.clients) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  activeSessions(): { appiumId: string; udid: string; sessionId: string }[] {
    return [...this.active.values()].map((s) => ({
      appiumId: s.appiumId,
      udid: s.leaseSession.device.udid,
      sessionId: s.leaseSession.sessionId,
    }));
  }

  /**
   * A secret standing for the WebDriver `token` on this session's commands (ADR-0030), dropped
   * with the session; null when it has already ended.
   */
  commandAddress(appiumId: string, token: string): string | null {
    return this.active.has(appiumId) ? this.commandAddresses.issue(appiumId, token) : null;
  }

  /** The token behind a command address of this session; null when it is none of ours. */
  commandToken(secret: string, appiumId: string): string | null {
    return this.commandAddresses.tokenFor(secret, appiumId);
  }

  /**
   * Whether a Xenon session is an Appium session of this Hub, started or still starting: its
   * network and settings are its own (docs/adr/0032).
   */
  isAppiumSession(sessionId: string): boolean {
    if (this.starting.has(sessionId)) return true;
    for (const s of this.active.values()) if (s.leaseSession.sessionId === sessionId) return true;
    return false;
  }

  /** POST /session */
  /**
   * Create an Appium session, traced (ADR-0040): the create is a span, and a started session
   * gets a span of its own that lasts until it ends, both in the test's trace when the request
   * carried a `traceparent`. The trace id is kept with the session's history.
   */
  async newSession(
    principal: Principal,
    body: any,
    context: CommandContext = {},
  ): Promise<WebDriverReply> {
    const parent = inboundContext(context.traceparent, context.tracestate);
    const create = startSessionCreate(parent);
    create.setAttribute(ATTR.ORG_ID, principal.orgId);
    const began = Date.now();
    let reply: WebDriverReply;
    const starting: Starting = {};
    try {
      // The Node's spans for Appium's start join the create's (docs/adr/0040).
      reply = await this.createSession(principal, body, context, nodeTraceOf(create), starting);
    } catch (err) {
      endWithReply(create, 500, 'session not created');
      throw err;
    } finally {
      // Started (now in `active`, renewed by its commands) or failed (its lease ended): either
      // way no longer starting.
      starting.renewal?.stop();
      if (starting.id) this.starting.delete(starting.id);
      if (starting.app) await this.auditApp(principal, starting.app);
    }
    const appiumId = reply.status < 400 ? sessionIdOf(reply) : null;
    const session = appiumId ? this.active.get(appiumId) : undefined;
    const platform = String(
      session?.leaseSession.device.platform ?? mergeCapabilities(body).platformName ?? 'unknown',
    ).toLowerCase();
    if (session) {
      const attributes = {
        [ATTR.SESSION_ID]: session.leaseSession.sessionId,
        [ATTR.APPIUM_SESSION_ID]: session.appiumId,
        [ATTR.ORG_ID]: session.orgId,
        [ATTR.DEVICE_UDID]: session.leaseSession.device.udid,
        [ATTR.DEVICE_PLATFORM]: platform,
      };
      create.setAttributes(attributes);
      const { span, context: sessionContext } = startSessionSpan(parent, attributes);
      session.span = span;
      session.spanContext = sessionContext;
      const traceId = traceIdOf(span);
      if (traceId) {
        await this.db.session
          .updateMany({ where: { id: session.leaseSession.sessionId }, data: { traceId } })
          .catch(() => undefined);
      }
    }
    endWithReply(create, reply.status, errorOf(reply.status, reply.body)?.error);
    countSessionStart(platform, session ? 'started' : 'failed', Date.now() - began, 'webdriver');
    return reply;
  }

  private async createSession(
    principal: Principal,
    body: any,
    context: CommandContext = {},
    trace: NodeTraceContext | null = null,
    starting: Starting = {},
  ): Promise<WebDriverReply> {
    const orgId = principal.orgId;
    const startedAt = new Date();
    // The plugin's spellings become the Hub's own before anything reads or stores them.
    const translated = translatePluginCapabilities(mergeCapabilities(body));
    if (translated.refusals.length > 0) {
      return webdriverError(400, 'invalid argument', translated.refusals.join('; '));
    }
    if (translated.ignored.length > 0) {
      log.info(`New session: plugin capabilities with no effect: ${translated.ignored.join('; ')}`);
    }
    // A client's `xenon:libraryApp` is dropped before anything reads it: only the Hub says which
    // library app a session runs (ADR-0060).
    const requested = withoutLibraryApp(translated.capabilities);
    // A library app is resolved first: it fills in the platform the checks below read.
    const library = await this.resolveLibraryApp(principal, requested, starting);
    if ('refused' in library) return library.refused;
    const libraryApp = library.app;
    // A network profile is checked before any device is leased (docs/adr/0032).
    const profile = requestedProfile(requested);
    if (profile && typeof profile === 'object') {
      return webdriverError(400, 'invalid argument', profile.refusal);
    }
    // Packet loss rides on a shaping profile (docs/adr/0049), checked before any lease too.
    const lossPpm = requestedLoss(requested, profile);
    if (typeof lossPpm === 'object') {
      return webdriverError(400, 'invalid argument', lossPpm.refusal);
    }
    if (profile === 'Offline') {
      const why = offlineRefusal(
        requested.platformName ?? requested['appium:platformName'],
        requested['xenon:networkTunnel'],
      );
      if (why) return webdriverError(400, 'invalid argument', why);
      // Only a device that can be taken offline, and put back, is chosen.
      const listed = requested['xenon:capabilities'];
      const list = Array.isArray(listed)
        ? listed
        : typeof listed === 'string'
          ? listed.split(',').map((c) => c.trim())
          : [];
      requested['xenon:capabilities'] = [...new Set([...list, OFFLINE_CAPABILITY])];
    }
    // Airplane mode (docs/adr/0032), checked before any device is leased.
    const airplane = requestedAirplane(requested);
    if (typeof airplane === 'object') {
      return webdriverError(400, 'invalid argument', airplane.refusal);
    }
    if (airplane) {
      const why = airplaneRefusal(
        requested.platformName ?? requested['appium:platformName'],
        requested['xenon:networkTunnel'],
      );
      if (why) return webdriverError(400, 'invalid argument', why);
      // Only a device whose airplane mode can be switched, and put back, is chosen.
      const listed = requested['xenon:capabilities'];
      const list = Array.isArray(listed)
        ? listed
        : typeof listed === 'string'
          ? listed.split(',').map((c) => c.trim())
          : [];
      requested['xenon:capabilities'] = [...new Set([...list, AIRPLANE_CAPABILITY])];
    }
    // Network capture (docs/adr/0034), checked before any device is leased.
    const capture = requestedCapture(requested);
    if (capture && 'refusal' in capture) {
      return webdriverError(400, 'invalid argument', capture.refusal);
    }
    if (capture) {
      const why = captureRefusal(requested);
      if (why) return webdriverError(400, 'invalid argument', why);
      // Refused here rather than queued to time out: an iPhone captures only once set up by
      // hand, so with none set up no wait can help. One set up but busy still queues.
      const platform = String(requested.platformName ?? requested['appium:platformName'] ?? '');
      if (
        platform.toLowerCase() === 'ios' &&
        !(await this.anyIphoneOffers(principal.orgId, CAPTURE_CAPABILITY))
      ) {
        return webdriverError(400, 'invalid argument', NO_IPHONE_CAPTURES);
      }
      const listed = requested['xenon:capabilities'];
      const list = Array.isArray(listed)
        ? listed
        : typeof listed === 'string'
          ? listed.split(',').map((c) => c.trim())
          : [];
      requested['xenon:capabilities'] = [...new Set([...list, CAPTURE_CAPABILITY])];
    }
    // Autowait (catalogue AUT-013), checked before any device is leased.
    const autowait = parseAutowait(requested['xenon:autowait']);
    if ('error' in autowait) {
      return webdriverError(400, 'invalid argument', `xenon:autowait: ${autowait.error}`);
    }
    // Action effect, checked before any device is leased too. Its errors name the capability.
    const actionEffect = actionEffectRequested(requested);
    if ('error' in actionEffect) {
      return webdriverError(400, 'invalid argument', actionEffect.error);
    }
    // Performance limits (docs/adr/0035), checked before any device is leased.
    const thresholds = requestedThresholds(requested);
    if (typeof thresholds === 'string') return webdriverError(400, 'invalid argument', thresholds);
    if (thresholds && !this.performance) {
      return webdriverError(400, 'invalid argument', 'This Hub keeps no performance thresholds');
    }
    // A tunnel is checked before any device is leased, so a refusal never holds one.
    const iosTunnel = iosTunnelRefusal(requested);
    if (iosTunnel) return webdriverError(400, 'invalid argument', iosTunnel);
    const network = networkRequestOf(requested);
    if (typeof network === 'string') return webdriverError(400, 'invalid argument', network);
    let tunnel: TunnelRecord | null = null;
    if (network) {
      if (!this.networkTunnels) {
        return webdriverError(400, 'invalid argument', 'This Hub serves no network tunnels');
      }
      if (!can(principal, 'network_tunnels:use')) {
        return webdriverError(403, 'session not created', 'Missing permission network_tunnels:use');
      }
      const platform = String(requested.platformName ?? requested['appium:platformName'] ?? '');
      if (platform.toLowerCase() === 'ios') {
        // As for capture: with no iPhone set up no wait can help; one set up but busy queues.
        if (!(await this.anyIphoneOffers(principal.orgId, NETWORK_TUNNEL_CAPABILITY))) {
          return webdriverError(400, 'invalid argument', NO_IPHONE_TUNNELS);
        }
        // On an iPhone the tunnel is the device's own capability (Android's stays the Node's):
        // an older Node never lists it on an iPhone, so its iPhones are never matched.
        const listed = requested['xenon:capabilities'];
        const list = Array.isArray(listed)
          ? listed
          : typeof listed === 'string'
            ? listed.split(',').map((c) => c.trim())
            : [];
        requested['xenon:capabilities'] = [...new Set([...list, NETWORK_TUNNEL_CAPABILITY])];
      }
      const use = await this.networkTunnels.authorizeUse(principal, network.tunnelId);
      if (!use.ok) {
        const [status, error, message] = USE_REFUSALS[use.refusal];
        return webdriverError(status, error, message(network.tunnelId));
      }
      const outside = network.ports.filter((p) => !hostAllowed(use.tunnel.hosts, localTarget(p)));
      if (outside.length > 0) {
        return webdriverError(
          400,
          'invalid argument',
          `xenon:networkPorts ${outside.join(', ')} are not in the tunnel's hosts as localhost:<port>`,
        );
      }
      tunnel = use.tunnel;
    }
    const queueTimeoutMs = Number(requested['xenon:queueTimeoutMs']) || this.queueTimeoutMs;
    let outcome;
    try {
      outcome = await this.sessions.create(principal, requested, {
        ttlMs: this.leaseTtlMs,
        queueTimeoutMs,
        waitMs: queueTimeoutMs,
        webdriver: true,
        ...(libraryApp ? { libraryApp: libraryApp.binding } : {}),
      });
    } catch (err) {
      if (starting.app) {
        starting.app.reason =
          err instanceof SdkLeaseError ? err.code : (err as Error)?.name || 'refused';
      }
      if (err instanceof ReservationOwnerError || err instanceof PoolAccessError) {
        return webdriverError(403, 'session not created', err.message);
      }
      if (err instanceof SelectorError) {
        return webdriverError(400, 'invalid argument', err.message);
      }
      if (err instanceof SdkLeaseError) {
        return webdriverError(
          err.status === 400 ? 400 : err.status === 409 ? 500 : err.status,
          err.status === 400 ? 'invalid argument' : 'session not created',
          err.message,
        );
      }
      throw err;
    }
    // The session's creation is the first entry of its timeline, failed or not.
    const cursor = this.timeline?.cursor(orgId, outcome.sessionId) ?? null;
    // A test identity or build information it cannot read never fails the start: dropped, and
    // said so by name only.
    const ignoredIdentity = ignoredCapabilities(requested);
    const started = (reply: WebDriverReply, extra: Partial<TimelineEntry> = {}): WebDriverReply => {
      if (!cursor) return reply;
      const failure = errorOf(reply.status, reply.body);
      const headers = this.record(cursor, {
        kind: 'command',
        method: 'POST',
        path: '',
        name: 'new session',
        status: reply.status,
        error: failure?.error,
        message: failure?.message,
        startedAt,
        durationMs: Date.now() - startedAt.getTime(),
        clientRequestId: context.clientRequestId,
        ...extra,
      });
      if (ignoredIdentity.length > 0) {
        // A note, never a status: the dashboard reads every status entry as a verdict.
        this.record(cursor, {
          kind: 'note',
          name: 'test identity ignored',
          detail: ignoredIdentity.splice(0).join(', '),
          startedAt: new Date(),
          durationMs: 0,
        });
      }
      return { ...reply, headers: { ...reply.headers, ...headers } };
    };
    if (outcome.status !== 'ALLOCATED') {
      const why =
        outcome.status === 'QUEUED'
          ? `no matching device became free within ${queueTimeoutMs} ms`
          : `${outcome.status.toLowerCase()}: ${'reason' in outcome ? outcome.reason : ''}`;
      if (outcome.status === 'QUEUED')
        await this.sessions.end(outcome.sessionId, orgId, 'no_device');
      if (starting.app) {
        starting.app.sessionId = outcome.sessionId;
        starting.app.reason =
          outcome.status === 'QUEUED' ? 'no_device' : outcome.status.toLowerCase();
      }
      const reply = started(
        webdriverError(500, 'session not created', `Xenon could not allocate a device: ${why}`),
      );
      await this.timeline?.flush();
      return reply;
    }
    // From here the session holds a device: an Appium session's, even before Appium answers.
    this.starting.add(outcome.sessionId);
    starting.id = outcome.sessionId;
    // Only a test's commands renew a running session's lease; until it runs, the Hub does, since
    // a start (a simulator's allowances, an app's fetch and install) can outlast the lease.
    starting.renewal = this.renewWhileStarting(outcome.sessionId, orgId);
    if (starting.app) {
      Object.assign(starting.app, {
        sessionId: outcome.sessionId,
        deviceId: outcome.device.id,
        udid: outcome.device.udid,
      });
    }

    // The device must be able to serve the tunnel; it never runs silently without it.
    let channel: { channelId: string; connected: Promise<void> } | null = null;
    if (network && tunnel) {
      // Checked again: the queue may have waited minutes, and the tunnel may have closed or lost
      // its client meanwhile.
      const still = await this.networkTunnels!.authorizeUse(principal, tunnel.id);
      if (still.ok) tunnel = still.tunnel;
      const platform = (outcome.device.platform ?? '').toLowerCase();
      const why = !still.ok
        ? `the tunnel is no longer usable (${still.refusal})`
        : platform === 'ios'
          ? !(await this.deviceOffers(outcome.device.id, NETWORK_TUNNEL_CAPABILITY))
            ? 'the iPhone does not serve network tunnels'
            : // A request naming no platform passed the iOS checks before the lease.
              network.ports.length > 0 || !network.proxy
              ? 'an iPhone takes no xenon:networkPorts and needs xenon:networkProxy (docs/adr/0025)'
              : null
          : platform !== 'android'
            ? 'network tunnels are served on Android devices and set-up iPhones only'
            : !this.gateway.supports?.(outcome.device.nodeId, NETWORK_TUNNEL_CAPABILITY)
              ? "the device's Node does not serve network tunnels"
              : null;
      if (why) {
        await this.networkTunnels!.refuseAfterAllocation(principal, tunnel.id, why, {
          sessionId: outcome.sessionId,
          udid: outcome.device.udid,
        });
        await this.sessions.end(outcome.sessionId, orgId, 'network_tunnel_unsupported', 'failed');
        const reply = started(
          webdriverError(500, 'session not created', `Xenon could not route the tunnel: ${why}`),
        );
        await this.timeline?.flush();
        return reply;
      }
      channel = this.networkTunnels!.openChannel({
        tunnel,
        nodeId: outcome.device.nodeId,
        sessionId: outcome.sessionId,
        udid: outcome.device.udid,
      });
    }

    // Its device reported fetching library apps, but its Node must still list it now: one that
    // reconnected as an older version would ignore the app and start Appium on the reference.
    if (libraryApp && this.gateway.supports?.(outcome.device.nodeId, AUTOMATION_APP) !== true) {
      if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      await this.sessions.end(outcome.sessionId, orgId, 'library_app_unavailable', 'failed');
      starting.app!.reason = 'not_supported_by_node';
      const reply = started(
        webdriverError(
          500,
          'session not created',
          "Xenon could not install the library app: the device's Node cannot install a library app; upgrade it",
        ),
      );
      await this.timeline?.flush();
      return reply;
    }
    // A simulator app runs as its Node's macOS user: Appium installs one only on a Node that
    // opted in, which its device then lists as `app.install` (docs/adr/0039).
    const appInstalls = await this.appInstallsAllowed(outcome.device.id);
    if (!appInstalls && asksAppInstall(requested)) {
      if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      await this.sessions.end(outcome.sessionId, orgId, 'app_install_not_allowed', 'failed');
      const reply = started(
        webdriverError(
          500,
          'session not created',
          "Xenon could not install appium:app or appium:otherApps: this simulator's Node does not install apps (XENON_SIMULATOR_APP_INSTALL)",
        ),
      );
      await this.timeline?.flush();
      return reply;
    }
    // A Node that cannot capture never runs the session uncaptured.
    if (
      capture &&
      this.gateway.supports &&
      !this.gateway.supports(outcome.device.nodeId, CAPTURE_COMMAND)
    ) {
      if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      await this.sessions.end(outcome.sessionId, orgId, 'network_capture_unsupported', 'failed');
      const reply = started(
        webdriverError(
          500,
          'session not created',
          "Xenon could not capture the session's traffic: the device's Node does not capture",
        ),
      );
      await this.timeline?.flush();
      return reply;
    }
    // Only a Node that lists it may be sent it: its batches are a message an older Hub refuses.
    const metrics =
      this.gateway.supports?.(outcome.device.nodeId, SESSION_METRICS_CAPABILITY) === true
        ? metricsFor(requested, outcome.device.platform ?? '')
        : null;
    // Limits with nothing to judge them by would read as a pass: no session instead.
    if (thresholds && !metrics) {
      if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      await this.sessions.end(
        outcome.sessionId,
        orgId,
        'performance_thresholds_unsupported',
        'failed',
      );
      const reply = started(
        webdriverError(
          500,
          'session not created',
          "Xenon could not apply xenon:performanceThresholds: the device's Node does not sample CPU and memory",
        ),
      );
      await this.timeline?.flush();
      return reply;
    }
    // The library app is read again (the request may have waited while it was deleted or
    // hidden) and its download URL minted for the Node only, just before the start.
    let appParams: Awaited<ReturnType<AppLibraryService['startParams']>> | null = null;
    if (libraryApp) {
      try {
        appParams = await this.apps!.startParams(principal, libraryApp.appId, {
          id: outcome.device.id,
          udid: outcome.device.udid,
        });
      } catch (err) {
        // The session holds a device: whatever went wrong, it is ended rather than left to expire.
        const known = isAppLibraryError(err);
        if (!known) log.warn(`Library app for session ${outcome.sessionId} not read: ${err}`);
        if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
        await this.sessions.end(outcome.sessionId, orgId, 'library_app_unavailable', 'failed');
        starting.app!.reason = known ? err.code : 'internal_error';
        const reply = started(
          webdriverError(
            500,
            'session not created',
            `Xenon could not install the library app: ${known ? appRefusal(err) : 'internal error'}`,
          ),
        );
        await this.timeline?.flush();
        return reply;
      }
    }
    // The organisation's healing default is read while Appium starts, so keeping the session
    // below waits on nothing new (a tunnel close or shutdown in between would race it). Never
    // rejects.
    const orgHealingRead: Promise<boolean | null> =
      this.healing?.settings && selfHealingWanted(requested) === undefined
        ? this.healing.settings.enabledFor(orgId).catch(() => null)
        : Promise.resolve(null);
    const appToStop = sessionAppPackage(requested, outcome.device.platform ?? '');
    const appiumTunnel = this.openTunnel(outcome.device.nodeId);
    const device = { detail: outcome.device.udid, tunnelId: appiumTunnel.id };
    // Whether the Node put its capture CA in the device's trust store (XEN-136).
    let captureAnswer: nodeProtocol.CaptureStartAnswer | undefined;
    // Shaped before Appium launches the app (docs/adr/0049): the profile goes with the start
    // to a Node that applies it there, and the start's answer says how it went.
    const startProfile = profileAtStart(
      profile,
      requested,
      outcome.device.platform,
      this.gateway.supports?.(outcome.device.nodeId, NETWORK_AT_START) === true,
    );
    let startNetwork: nodeProtocol.AutomationStartResult['network'];
    // Loss goes with the start only to a Node that applies it; else it is reported not applied.
    const startLoss =
      startProfile && lossPpm > 0 && this.gateway.supports?.(outcome.device.nodeId, NETWORK_LOSS)
        ? lossPpm
        : 0;
    try {
      const startResult = await this.gateway.sendCommand(outcome.device.nodeId, {
        commandType: 'automation.start',
        deviceUdid: outcome.device.udid,
        fencingToken: BigInt(outcome.fencingToken),
        timeoutMs:
          (outcome.device.deviceType === 'simulator'
            ? this.startTimeoutMs + SIMULATOR_SETTLE_ALLOWANCE_MS
            : this.startTimeoutMs) +
          (startProfile ? NETWORK_TIMEOUT_MS : 0) +
          (appParams ? APP_START_ALLOWANCE_MS : 0),
        params: {
          tunnel_id: appiumTunnel.id,
          platform: outcome.device.platform,
          // An older Node ignores both, and collects nothing (docs/adr/0026).
          session_id: outcome.sessionId,
          evidence: evidenceFor(requested),
          // Only to a Node that sends session.metrics back (ADR-0035): an older one ignores it.
          ...(metrics ? { metrics } : {}),
          // The app the session runs, stopped by the Node when the session ends, so a later
          // `noReset` session does not find it running behind the home screen and leave it
          // there. An older Node ignores it.
          ...(appToStop ? { app_package: appToStop } : {}),
          ...(capture ? { capture } : {}),
          // Only to a Node that lists NETWORK_AT_START; an older one would ignore it.
          ...(startProfile ? { network_profile: startProfile } : {}),
          ...(startLoss > 0 ? { network_loss_ppm: startLoss } : {}),
          ...(channel && network && tunnel
            ? {
                network: {
                  channel_id: channel.channelId,
                  hosts: tunnel.hosts,
                  ports: network.ports,
                  proxy: network.proxy,
                },
              }
            : {}),
          // Only to the Node, never to a client; an older Node ignores it.
          ...(trace ? { trace } : {}),
          // Only to a Node that lists AUTOMATION_APP. Its URL is a bearer secret: never logged.
          ...(appParams ? { app: appParams } : {}),
        },
      });
      const startAnswer = nodeProtocol.parseAutomationStartResult(startResult);
      captureAnswer = startAnswer?.capture;
      startNetwork = startProfile ? startAnswer?.network : undefined;
      if (libraryApp) {
        // Without the file's path Appium would be handed the reference itself. Never quoted:
        // nothing scrubs it from the reply yet.
        const path = readableAppPath(startAnswer?.app?.path);
        if (!path) {
          throw new Error("the device's Node answered no readable path for the library app");
        }
        // Set before any request goes down the tunnel, so no reply is read unscrubbed.
        appiumTunnel.app = {
          path,
          escaped: JSON.stringify(path).slice(1, -1),
          written: libraryApp.written,
        };
      }
      await withTimeout(
        appiumTunnel.connected,
        this.startTimeoutMs,
        'the Node did not open its Appium tunnel',
      );
      if (channel) {
        await withTimeout(
          channel.connected,
          this.startTimeoutMs,
          'the Node did not open its network channel',
        );
      }
    } catch (err) {
      // A Node that quotes its download URL in an error must not pass it on.
      const why = appParams
        ? scrubAppPath((err as Error).message, appParams.download.url, '[download URL]')
        : (err as Error).message;
      this.closeTunnel(appiumTunnel, why);
      if (channel) {
        this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      }
      // The Node may have started Appium and changed the phone's proxy: undo both. With an app,
      // it drops the fetch and the file, failed or timed out (ADR-0060).
      if (channel || appParams) await this.stopOnNode(outcome, appiumTunnel);
      // The Node refused the profile before starting Appium (docs/adr/0049): as when it is
      // refused once Appium is up, no session rather than one on the wrong network.
      const profileRefused =
        err instanceof CommandError && err.nodeCode === 'network_profile_failed';
      // The Node's refusal of the app (its fetch or its checks): the Node's failure, never the
      // device's, so nothing counts towards quarantine (only a refused grant does).
      const appRefused =
        appParams && err instanceof CommandError && APP_FETCH_CODES.has(err.nodeCode ?? '')
          ? err.nodeCode!
          : null;
      if (starting.app) {
        starting.app.reason =
          appRefused ?? (profileRefused ? 'network_profile_failed' : 'appium_start_failed');
      }
      // A build that failed the Node's fetch or checks is not Appium failing (ADR-0036).
      await this.sessions.end(
        outcome.sessionId,
        orgId,
        profileRefused
          ? 'network profile not applied'
          : appRefused
            ? 'library_app_failed'
            : 'appium_start_failed',
        'failed',
      );
      const reply = started(
        webdriverError(
          500,
          'session not created',
          profileRefused
            ? `Xenon could not apply the network profile ${startProfile}: ${why.slice(0, 300)}`
            : appRefused
              ? `Xenon could not install the library app ${libraryApp!.written}: ${why}`
              : `Appium did not start on the device's Node: ${why}`,
        ),
        device,
      );
      await this.timeline?.flush();
      return reply;
    }

    // The renewal failed while the Node started Appium: the device may already be another's.
    if (starting.renewal?.lost) {
      return this.leaseLostWhileStarting(
        outcome,
        orgId,
        appiumTunnel,
        channel,
        null,
        starting,
        started,
      );
    }
    // Appium is given the Node's file wherever the test named the reference.
    const caps = capabilitiesForDevice(
      appiumTunnel.app ? withApp(requested, appiumTunnel.app.path) : requested,
      outcome.device,
    );
    const { reply, requestId } = await this.forward(
      appiumTunnel,
      'POST',
      '/session',
      JSON.stringify({
        capabilities: { alwaysMatch: caps, firstMatch: [{}] },
      }),
      true,
      trace,
    );
    const appiumId = sessionIdOf(reply);
    if (!appiumId) {
      if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
      this.closeTunnel(appiumTunnel, 'appium refused the session');
      await this.stopOnNode(outcome, appiumTunnel);
      await this.sessions.end(outcome.sessionId, orgId, 'appium_session_failed', 'failed');
      if (starting.app) starting.app.reason = 'appium_session_failed';
      const refused = started(
        reply.status >= 400
          ? reply
          : webdriverError(500, 'session not created', 'Appium returned no session id'),
        { ...device, tunnelRequestId: requestId },
      );
      await this.timeline?.flush();
      return refused;
    }
    if (starting.renewal?.lost) {
      return this.leaseLostWhileStarting(
        outcome,
        orgId,
        appiumTunnel,
        channel,
        appiumId,
        starting,
        started,
      );
    }
    // Appium has the session, so it was given the build (with noReset it may install nothing).
    if (starting.app) starting.app.provided = true;
    const answered = started(reply, {
      ...device,
      tunnelRequestId: requestId,
      appiumSessionId: appiumId,
    });
    const visionSession = new VisionSession(
      orgId,
      outcome.sessionId,
      appiumId,
      outcome.device.platform ?? '',
      requested['xenon:aiVision'] === false || requested['xenon:aiVision'] === 'false',
    );
    // Started before automation.start and long settled by now; healingFor is not async.
    const orgHealing = await orgHealingRead;
    this.active.set(appiumId, {
      appiumId,
      leaseSession: outcome,
      orgId,
      creator: { createdByType: principal.actor.type, createdById: principal.actor.id },
      tunnel: appiumTunnel,
      networkChannelId: channel?.channelId ?? null,
      lastRenewedAt: Date.now(),
      timeline: cursor ?? { orgId, sessionId: outcome.sessionId, nextSeq: 1, truncated: false },
      declared: null,
      healing: this.healingFor(
        orgId,
        appiumId,
        outcome,
        requested,
        reply.body,
        visionSession,
        orgHealing,
      ),
      vision: visionSession,
      network: NORMAL,
      packetLossPpm: lossPpm,
      airplane: false,
      capturing: !!capture,
      stepShots: stepScreenshotsRequested(requested) ? new StepShots() : null,
      appInstalls,
      autowait: mergeAutowait(AUTOWAIT_DEFAULTS, autowait.props),
      failureScreenshots: evidenceFor(requested).failure_screenshots,
      actionEffect: actionEffect.enabled
        ? this.actionEffectFor(
            appiumTunnel,
            appiumId,
            outcome,
            caps,
            requested,
            reply.body,
            actionEffect.settleMs,
          )
        : null,
    });
    if (thresholds) {
      // Kept only once Appium has the session, so a start that failed gets no verdict.
      try {
        await this.performance!.expect(orgId, outcome.sessionId, thresholds);
      } catch (err) {
        const session = this.active.get(appiumId)!;
        await this.finish(session, 'performance thresholds not kept', 'failed');
        return webdriverError(
          500,
          'session not created',
          `Xenon could not keep xenon:performanceThresholds: ${(err as Error).message}`,
        );
      }
    }
    if (capture) {
      this.auditCapture(
        principal,
        outcome.sessionId,
        capture as CaptureParams,
        captureAnswer,
        outcome.device.platform,
      );
    }
    if (profile && profile !== 'Normal') {
      const session = this.active.get(appiumId)!;
      try {
        // Applied before Appium by the Node (docs/adr/0049), else now, as an older Node needs.
        session.network = settledAtStart(startNetwork)
          ? startLoss === lossPpm
            ? stateOf(profile, startNetwork, lossPpm)
            : lossNotApplied(
                stateOf(profile, startNetwork),
                lossPpm,
                'node',
                "the device's Node applies no packet loss",
              )
          : await this.applyNetwork(session, profile);
        this.noteNetwork(session, new Date());
      } catch (err) {
        // The test asked for a network it would not get: no session rather than the wrong one.
        await this.finish(session, 'network profile not applied', 'failed');
        return webdriverError(
          500,
          'session not created',
          `Xenon could not apply the network profile ${profile}: ${(err as Error).message}`,
        );
      }
    }
    if (airplane) {
      const session = this.active.get(appiumId)!;
      try {
        const startedAt = new Date();
        const answer = await this.applyAirplane(session, true);
        session.airplane = true;
        this.noteAirplane(session, startedAt);
        await this.networkAfterAirplane(session, false, answer, startedAt);
      } catch (err) {
        // A test that asked for airplane mode would pass for the wrong reason online.
        await this.finish(session, 'airplane mode not applied', 'failed');
        return webdriverError(
          500,
          'session not created',
          `Xenon could not turn airplane mode on: ${(err as Error).message}`,
        );
      }
    }
    if (channel && network && tunnel) {
      await this.networkTunnels!.recordUse(principal, tunnel.id, {
        sessionId: outcome.sessionId,
        udid: outcome.device.udid,
        ports: network.ports.join(','),
        proxy: network.proxy,
        platform: (outcome.device.platform ?? '').toLowerCase() === 'ios' ? 'ios' : 'android',
      });
    }
    await this.db.session
      .updateMany({
        where: { id: outcome.sessionId },
        data: { sessionCapabilities: reply.body.slice(0, 64_000) },
      })
      .catch(() => undefined);
    log.info(
      `Automation session ${appiumId} on ${outcome.device.udid} (lease ${outcome.sessionId})`,
    );
    return answered;
  }

  /**
   * The library app a create names in `appium:app` (ADR-0060), resolved before any device is
   * leased: refused here when it cannot be used, else it fills in what the lease reads (the
   * platform, an iOS build's kind of device, a device whose Node can fetch it) and the Hub's own
   * `xenon:libraryApp`, so every reader of the session's app sees it. Appium never gets that.
   */
  private async resolveLibraryApp(
    principal: Principal,
    requested: Record<string, unknown>,
    starting: Starting,
  ): Promise<
    | { refused: WebDriverReply }
    | { app: { appId: string; written: string; binding: LibraryAppBinding } | null }
  > {
    const ref = readLibraryAppRef(requested);
    if (!ref) return { app: null };
    if ('refusal' in ref) {
      starting.app = { appId: null, written: '', provided: false, reason: 'invalid_reference' };
      return { refused: webdriverError(400, 'invalid argument', ref.refusal) };
    }
    const app: CreateApp = { appId: ref.appId, written: ref.written, provided: false };
    starting.app = app;
    const refuse = (status: number, reason: string, message: string) => {
      app.reason = reason;
      return {
        refused: webdriverError(
          status,
          status === 400 ? 'invalid argument' : 'session not created',
          message,
        ),
      };
    };
    if (!this.apps) {
      return refuse(
        400,
        'no_app_library',
        'appium:app names a library app, but this Hub has no app library (artifact storage is not configured)',
      );
    }
    if (!can(principal, 'artifacts:read')) {
      return refuse(403, 'forbidden', 'Missing permission artifacts:read for a library app');
    }
    // Only well-formed pins narrow the choice: the lease's own reading refuses the rest.
    const udids = requested['xenon:udids'];
    let resolved;
    try {
      resolved = await this.apps.resolveForSession(principal, ref.appId, {
        platform: text(requested.platformName) ?? text(requested['appium:platformName']),
        deviceType: text(requested['xenon:deviceType']),
        udid: text(requested['appium:udid']),
        udids:
          Array.isArray(udids) && udids.every((u) => typeof u === 'string') ? udids : undefined,
      });
    } catch (err) {
      if (!isAppLibraryError(err)) throw err;
      return refuse(
        err.status >= 500 ? 500 : err.status === 403 ? 403 : 400,
        err.code,
        `appium:app names a library app Xenon cannot use: ${appRefusal(err)}`,
      );
    }
    app.packageId = resolved.packageId;
    if (!text(requested.platformName)) {
      requested.platformName = resolved.platform === 'ios' ? 'iOS' : 'Android';
    }
    // `null` reads as absent everywhere else (the lease too), so it is no choice of its own.
    if (resolved.deviceType && requested['xenon:deviceType'] == null) {
      requested['xenon:deviceType'] = resolved.deviceType;
    }
    // Only a device whose Node can fetch the app is chosen, as capture adds its own. Any other
    // kind of value is left for the lease to refuse, as it would without a library app.
    const listed = requested['xenon:capabilities'];
    if (listed == null || Array.isArray(listed) || typeof listed === 'string') {
      requested['xenon:capabilities'] = [...new Set([...capabilityList(listed), AUTOMATION_APP])];
    }
    // Absent `devices`: any device (resolveForSession answers null for that, never an empty list).
    const binding: LibraryAppBinding = {
      id: resolved.id,
      packageId: resolved.packageId,
      ...(resolved.deviceIds ? { devices: resolved.deviceIds } : {}),
    };
    requested[LIBRARY_APP_CAPABILITY] = binding;
    return { app: { appId: resolved.id, written: ref.written, binding } };
  }

  /**
   * Renews a session's lease every `startRenewIntervalMs` while it starts. A renewal that finds
   * no lease marks it lost, and the create gives up at its next step; one that fails otherwise
   * (the database) is tried again at the next tick.
   */
  private renewWhileStarting(sessionId: string, orgId: string): Starting['renewal'] {
    let busy = false;
    const renewal = {
      lost: false,
      stop: () => clearInterval(timer),
    };
    const timer = setInterval(() => {
      if (busy || renewal.lost) return;
      busy = true;
      this.sessions
        .renew(sessionId, orgId, this.leaseTtlMs)
        .then((expiresAt) => {
          if (!expiresAt) renewal.lost = true;
        })
        // The session id only: the error could name a path or an address.
        .catch(() => log.warn(`Lease of starting session ${sessionId} not renewed; trying again`))
        .finally(() => {
          busy = false;
        });
    }, this.startRenewIntervalMs);
    timer.unref?.();
    return renewal;
  }

  /** A create whose lease ended while Appium started: nothing of it may stay on the device. */
  private async leaseLostWhileStarting(
    outcome: AllocatedSession,
    orgId: string,
    tunnel: Tunnel,
    channel: { channelId: string } | null,
    appiumId: string | null,
    starting: Starting,
    started: (reply: WebDriverReply, extra?: Partial<TimelineEntry>) => WebDriverReply,
  ): Promise<WebDriverReply> {
    if (appiumId) {
      // Appium's session would go on running on a device that may already be another's.
      await this.forward(
        tunnel,
        'DELETE',
        `/session/${encodeURIComponent(appiumId)}`,
        undefined,
        false,
        null,
        30_000,
      );
    }
    if (channel) this.networkTunnels!.closeChannel(channel.channelId, 'session not started');
    this.closeTunnel(tunnel, 'lease lost');
    await this.stopOnNode(outcome, tunnel);
    await this.sessions.end(outcome.sessionId, orgId, 'lease lost', 'failed');
    if (starting.app) starting.app.reason = 'lease_lost';
    const reply = started(
      webdriverError(
        500,
        'session not created',
        'The device lease for this session ended while Appium was starting',
      ),
      { detail: outcome.device.udid, tunnelId: tunnel.id },
    );
    await this.timeline?.flush();
    return reply;
  }

  /**
   * One `app.install` event per create that named a library app (ADR-0060): success once
   * Appium's session exists, else a failure with a code. Never the download URL or the path.
   */
  private async auditApp(principal: Principal, app: CreateApp): Promise<void> {
    const detail: Record<string, string> = { via: 'capability' };
    for (const key of ['packageId', 'sessionId', 'deviceId', 'udid'] as const) {
      const value = app[key];
      if (value) detail[key] = value;
    }
    await this.audit
      ?.record({
        orgId: principal.orgId,
        action: 'app.install',
        actor: actorOf(principal),
        target: app.appId ? { type: 'app', id: app.appId } : null,
        outcome: app.provided ? 'success' : 'failure',
        ...(app.provided ? {} : { reason: app.reason ?? 'session_not_created' }),
        detail,
      })
      .catch(() => undefined);
  }

  /**
   * Any command on an existing session. DELETE /session/:id ends it. Another organisation's
   * session answers 404; someone else's of the same organisation 403, unless the caller's role may
   * act on others' sessions (`auth/sessionOwnership.ts`).
   */
  async command(
    principal: Principal,
    method: 'GET' | 'POST' | 'DELETE',
    appiumId: string,
    rest: string,
    body?: string,
    context: CommandContext = {},
  ): Promise<WebDriverReply> {
    // A span per command (ADR-0040): under the command's own traceparent when it sends one,
    // else under its session's span. Another organisation's session lends no parent.
    const inbound = inboundContext(context.traceparent, context.tracestate);
    const known = this.active.get(appiumId);
    const parent =
      inbound !== ROOT_CONTEXT
        ? inbound
        : known && known.orgId === principal.orgId
          ? (known.spanContext ?? ROOT_CONTEXT)
          : ROOT_CONTEXT;
    const span = startCommandSpan(parent, method, routeOf(rest));
    span.setAttribute(ATTR.APPIUM_SESSION_ID, appiumId);
    const began = Date.now();
    // Filled in by `runCommand` when an action effect check ran around the command.
    const timing = { checkMs: 0 };
    try {
      const reply = await this.runCommand(
        principal,
        method,
        appiumId,
        rest,
        body,
        context,
        nodeTraceOf(span),
        timing,
      );
      const effect = reply.headers?.['X-Xenon-Effect'];
      if (effect) span.setAttribute(ATTR.COMMAND_EFFECT, effect);
      // The span keeps its real end (the check's read spans are its children); the check's time
      // is an attribute, and the metric leaves it out as the timeline's duration does.
      if (timing.checkMs > 0) span.setAttribute(ATTR.COMMAND_CHECK_MS, timing.checkMs);
      endWithReply(span, reply.status, errorOf(reply.status, reply.body)?.error);
      countCommand(reply.status, Math.max(0, Date.now() - began - timing.checkMs));
      return reply;
    } catch (err) {
      endWithReply(span, 500, 'unknown error');
      throw err;
    }
  }

  private async runCommand(
    principal: Principal,
    method: 'GET' | 'POST' | 'DELETE',
    appiumId: string,
    rest: string,
    body?: string,
    context: CommandContext = {},
    trace: NodeTraceContext | null = null,
    timing: { checkMs: number } = { checkMs: 0 },
  ): Promise<WebDriverReply> {
    const session = this.active.get(appiumId);
    // Another organisation's session answers exactly like an unknown one.
    if (!session || session.orgId !== principal.orgId) {
      return webdriverError(404, 'invalid session id', `No active session ${appiumId}`);
    }
    // Bound to its creator (org admins and platform admins excepted), checked before the lease is
    // renewed so a refused command never keeps someone else's device leased.
    if (!mayActOnSession(principal, session.creator)) {
      return webdriverError(403, 'unknown error', SESSION_OWNED_BY_ANOTHER);
    }
    const startedAt = new Date();
    const correlation = {
      appiumSessionId: appiumId,
      tunnelId: session.tunnel.id,
      clientRequestId: context.clientRequestId,
    };
    // Every command keeps the device's lease alive; at most one renewal every 30 s.
    if (Date.now() - session.lastRenewedAt > 30_000) {
      session.lastRenewedAt = Date.now();
      const renewed = await this.sessions.renew(
        session.leaseSession.sessionId,
        session.orgId,
        this.leaseTtlMs,
      );
      if (!renewed) {
        const reply = webdriverError(
          404,
          'invalid session id',
          'The device lease for this session has ended',
        );
        const { name, detail } = describeCommand(method, rest, body);
        this.record(session.timeline, {
          kind: 'command',
          method,
          path: rest,
          name,
          detail,
          status: reply.status,
          error: 'invalid session id',
          message: 'The device lease for this session has ended',
          startedAt,
          durationMs: Date.now() - startedAt.getTime(),
          ...correlation,
        });
        await this.finish(session, 'lease lost', 'failed');
        return reply;
      }
    }
    if (!session.appInstalls && installsApp(method, rest, body)) {
      return webdriverError(
        500,
        'unsupported operation',
        'Xenon does not install apps on this simulator: its Node did not opt in (XENON_SIMULATOR_APP_INSTALL)',
      );
    }
    const emulatorOnly = emulatorOnlyScript(session.leaseSession.device, method, rest, body);
    if (emulatorOnly) {
      return webdriverError(
        500,
        'unsupported operation',
        `${emulatorOnly} works on Android emulators only; this session's device is a real phone`,
      );
    }
    if (method === 'POST' && rest === '/execute/sync') {
      // What a test says through the Hub's own scripts is kept, so no address secret in it.
      const script = xenonScript(body === undefined ? body : withoutCommandSecrets(body));
      if (script) return this.mark(session, script, startedAt, correlation, principal, trace);
    }
    // The plugin's OCR and AI vision commands are the Hub's (docs/adr/0041), never Appium's.
    const vision = visionCommandOf(method, rest, body);
    if (vision) {
      // The profile's latency, as for a command that reaches the device.
      if (session.network.commandDelayMs > 0) await sleep(session.network.commandDelayMs);
      return this.visionReply(session, method, rest, body, vision, startedAt, correlation, trace);
    }
    // Whether this command's forward ran inside the action effect check, and what it answered.
    let effectRun: EffectRun | null = null;
    const path = `/session/${encodeURIComponent(appiumId)}${rest}`;
    // The profile's latency, before the command reaches the device, as in the plugin. Once per
    // client command, however many times autowait asks the device.
    if (session.network.commandDelayMs > 0) await sleep(session.network.commandDelayMs);
    let reply: WebDriverReply;
    let requestId: number | null;
    const action = session.autowait.enabled ? enabledCheckedAction(method, rest) : null;
    const notEnabled =
      action && !session.autowait.excludeEnabledCheck.includes(action.command)
        ? await this.waitUntilEnabled(session, action.elementId, context.signal)
        : null;
    // An element that stayed disabled never reaches the Node, so the Node takes no failure
    // screenshot: the Hub asks for one, as the Node would before replying (docs/adr/0026).
    const refusalShot =
      notEnabled?.status === 400 && session.failureScreenshots
        ? await this.stepScreenshot(session)
        : null;
    if (notEnabled) {
      ({ reply, requestId } = { reply: notEnabled, requestId: null });
    } else if (
      session.autowait.enabled &&
      method === 'POST' &&
      (rest === '/element' || rest === '/elements')
    ) {
      ({ reply, requestId } = await this.findWithAutowait(
        session,
        path,
        rest,
        body ?? '{}',
        context.signal,
      ));
    } else {
      const send = () =>
        this.forward(
          session.tunnel,
          method,
          path,
          method === 'POST' ? (body ?? '{}') : undefined,
          true,
          trace,
        );
      // Action effect (`xenon:actionEffect`): the screen is read around this forward only, after
      // the profile's delay and autowait's enabled wait, so neither reads as the action's effect.
      const checked = session.actionEffect ? checkedAction(method, rest) : null;
      if (checked) {
        effectRun = await this.effectTrace.run(trace, () =>
          session.actionEffect!.run(checked, body, send, context.signal),
        );
        ({ reply, requestId } = effectRun.result);
        timing.checkMs = effectRun.ms;
      } else {
        ({ reply, requestId } = await send());
      }
    }
    // Self-healing of a root find (docs/adr/0031): a "no such element" may be answered with the
    // element that best fits what the same locator found before.
    const healing = session.healing;
    const locator = healing && method === 'POST' && rest === '/element' ? locatorOf(body) : null;
    let healed: Awaited<ReturnType<SelfHealing['heal']>> = null;
    if (healing && locator && isNoSuchElement(reply.status, reply.body)) {
      healed = await this.healing!.engine.heal(
        healing,
        this.hubRequest(session, trace),
        locator,
        context.signal,
        // Counted only when the tiers ran: a wait polling a locator never learnt is not a heal.
        (found, ms, failed) =>
          recordHealAttempt(
            found ? 'healed' : failed ? 'error' : 'none',
            found ? found.tier : 'none',
            ms,
          ),
      );
      if (healed)
        ({ reply, requestId } = {
          reply: { ...reply, ...healed.reply },
          requestId: healed.requestId,
        });
    }
    if (healing) this.healing!.engine.noteContext(healing, rest, body, reply.status);
    const effect = effectRun?.effect ?? null;
    if (session.actionEffect) {
      // Its own record of the context: healing's exists only while healing is on.
      session.actionEffect.noteContext(rest, body, reply.status);
      // A screen changed by a command it does not check proves nothing about an earlier no_effect.
      if (!effectRun && changesScreen(method, rest, reply.status)) {
        session.actionEffect.noteUncheckedAction();
      }
    }
    const { name, detail, typing } = describeCommand(method, rest, body);
    const failure = errorOf(reply.status, reply.body);
    const headers = this.record(session.timeline, {
      kind: 'command',
      method,
      path: rest,
      name,
      detail,
      status: reply.status,
      error: failure?.error,
      // What was typed could come back in the message; the error code is enough there. The
      // Hub's own refusal holds no typed text, and the failure categories read it.
      message: typing && !notEnabled ? null : failure?.message,
      ...(refusalShot?.artifactId ? { screenshotArtifactId: refusalShot.artifactId } : {}),
      startedAt,
      // The check's own time is not the command's, so durations compare with sessions without it.
      durationMs: Math.max(0, Date.now() - startedAt.getTime() - (effectRun?.ms ?? 0)),
      tunnelRequestId: requestId,
      effect,
      ...correlation,
    });
    if (effectRun) this.noteEffect(session, effectRun, headers);
    this.stepShotAfter(session, method, rest, reply.status, headers['X-Xenon-Command-Id']);
    if (healing && locator && healed) {
      this.recordHeal(session, healing, locator, healed, headers['X-Xenon-Command-Id'] ?? null);
      headers['X-Xenon-Healed'] = healed.tier;
    } else if (healing && locator && reply.status === 200) {
      this.healing!.engine.afterFind(healing, this.hubRequest(session, trace), locator, reply.body);
    }
    if (failure) {
      log.info(
        `Session ${session.leaseSession.sessionId} ${name} failed: ${reply.status} ` +
          `${failure.error ?? ''} (command ${headers['X-Xenon-Command-Id'] ?? '-'}, ` +
          `tunnel ${session.tunnel.id}#${requestId ?? '-'})`,
      );
    }
    if (method === 'DELETE' && rest === '') {
      // The test's own verdict for the session always stands; else a test that said it failed
      // fails the session.
      const declared =
        session.declared ??
        ((await this.failedByTest(session))
          ? { result: 'failed' as const, reason: 'test_failed' }
          : null);
      await this.finish(
        session,
        declared?.result === 'failed' ? (declared.reason ?? 'failed_by_test') : 'ended_by_client',
        declared?.result ?? 'success',
        true,
      );
    }
    return { ...reply, headers: { ...reply.headers, ...headers } };
  }

  /**
   * Whether a test of this session said it failed, so the quit fails the session
   * (`TestCaseService.failedForEnd`, which also closes a test still open with no verdict). A read
   * that fails keeps today's result: the quit must still end the session and its lease.
   */
  private async failedByTest(session: AutomationSession): Promise<boolean> {
    if (!this.testCases) return false;
    const { sessionId } = session.leaseSession;
    try {
      return await this.testCases.failedForEnd(session.orgId, sessionId);
    } catch (err: any) {
      log.warn(`Session ${sessionId}: its tests' verdicts were not read (${err?.code ?? 'error'})`);
      return false;
    }
  }

  /**
   * `xenon: startTest` (`{ testCase, suite?, role?, variant? }` or the id alone) opens a test's
   * window on this session, closing an open one with no verdict; `xenon: endTest`
   * (`{ status: passed | failed | skipped, message? }` or the status alone) closes it. Both answer
   * `{ testCaseId }`. The failure message is kept on the test case only: never on the timeline,
   * which bug reports and the AI diagnosis read, nor in a log.
   */
  private async testCaseScript(
    session: AutomationSession,
    kind: 'startTest' | 'endTest',
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    const refuse = (message: string) =>
      this.noteFailure(
        session,
        kind === 'startTest' ? 'test start refused' : 'test end refused',
        startedAt,
        correlation,
        webdriverError(400, 'invalid argument', `xenon: ${kind}: ${message}`),
      );
    if (!this.testCases) return refuse('test cases are not available');
    const { orgId } = session;
    const { sessionId } = session.leaseSession;
    const testCases = this.testCases;
    let testCaseId: string;
    let name: string;
    let detail: string | null = null;
    try {
      if (kind === 'startTest') {
        const ref = testRefFromArgs(args[0] ?? null);
        if (typeof ref === 'string') return refuse(ref);
        const opened = await testCases.openWindow(orgId, sessionId, ref, startedAt);
        if ('refused' in opened) return refuse(TEST_START_REFUSALS[opened.refused]);
        testCaseId = opened.testCaseId;
        name = cut(ref.testCase, 200);
        detail = ref.suite;
      } else {
        const verdict = endVerdictFromArgs(args[0] ?? null);
        if (typeof verdict === 'string') return refuse(verdict);
        const closed = await testCases.closeWindow(orgId, sessionId, verdict, startedAt);
        if (!closed) return refuse('no test is open on this session');
        testCaseId = closed.testCaseId;
        name = verdict.status;
      }
    } catch (err: any) {
      // The error code only: a message could repeat the test's id or its failure text.
      log.warn(`Session ${sessionId}: xenon: ${kind} not kept (${err?.code ?? 'error'})`);
      return this.noteFailure(
        session,
        kind === 'startTest' ? 'test start refused' : 'test end refused',
        startedAt,
        correlation,
        webdriverError(500, 'unknown error', `xenon: ${kind}: not kept, try again`),
      );
    }
    const headers = this.record(session.timeline, {
      kind: 'test',
      name,
      detail,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    return { status: 200, body: JSON.stringify({ value: { testCaseId } }), headers };
  }

  /**
   * `xenon: step` marks a step on the timeline, with a screenshot if asked
   * (`{ name, screenshot: true }`); `xenon: status` records the test's own verdict
   * (`{ status: 'passed' | 'failed', reason }`), which a quit then keeps as the session's result.
   * The plugin's session-detail commands are answered by `pluginCommand`.
   */
  private async mark(
    session: AutomationSession,
    script: { kind: XenonScriptKind; args: unknown[]; waitPlugin?: true },
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
    principal: Principal,
    trace: NodeTraceContext | null = null,
  ): Promise<WebDriverReply> {
    if (isCaptureScript(script.kind)) {
      // Status and code only: the message could repeat a rule, a URL or traffic (docs/adr/0034).
      return this.noteFailure(
        session,
        `network capture: ${script.kind}`,
        startedAt,
        correlation,
        await this.captureScript(session, script.kind, script.args, startedAt, correlation),
        false,
      );
    }
    if (isVisionScript(script.kind)) {
      // They act on the device: the profile's latency, as for a forwarded command.
      if (session.network.commandDelayMs > 0) await sleep(session.network.commandDelayMs);
      return this.visionReply(
        session,
        'POST',
        '/execute/sync',
        JSON.stringify({ script: `xe:${script.kind}`, args: script.args }),
        { kind: 'script', script: script.kind, args: script.args },
        startedAt,
        correlation,
        trace,
      );
    }
    if (script.kind === 'setNetworkProfile' || script.kind === 'getNetworkProfile') {
      return this.noteFailure(
        session,
        // Not the success note's name: that one lists the profiles applied.
        'network profile refused',
        startedAt,
        correlation,
        await this.networkScript(session, script.kind, script.args, startedAt, correlation),
      );
    }
    if (script.kind === 'setAutowaitProperties' || script.kind === 'getAutowaitProperties') {
      return this.autowaitScript(session, { ...script, kind: script.kind }, startedAt, correlation);
    }
    if (script.kind === 'setAirplaneMode') {
      return this.noteFailure(
        session,
        'airplane mode refused',
        startedAt,
        correlation,
        await this.airplaneScript(session, script.args, startedAt, correlation),
      );
    }
    if (script.kind === 'bookmark') {
      return this.bookmarkScript(session, script.args, startedAt, correlation);
    }
    if (script.kind === 'startRecording' || script.kind === 'stopRecording') {
      return this.recordingScript(session, script.kind, startedAt, correlation, principal);
    }
    if (script.kind === 'assertPerformance') {
      return this.assertPerformance(session, script.args, startedAt, correlation);
    }
    if (script.kind === 'startTest' || script.kind === 'endTest') {
      return this.testCaseScript(session, script.kind, script.args, startedAt, correlation);
    }
    if (script.kind !== 'step' && script.kind !== 'status') {
      return this.pluginCommand(session, script.kind, script.args, startedAt, correlation);
    }
    const arg: any = script.args[0] ?? null;
    const text = (value: unknown, max: number) =>
      typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
    if (script.kind === 'status') {
      const status = typeof arg === 'string' ? arg : arg?.status;
      if (status !== 'passed' && status !== 'failed') {
        return webdriverError(
          400,
          'invalid argument',
          "xenon: status takes { status: 'passed' | 'failed', reason? }",
        );
      }
      const reason = text(arg?.reason, 200);
      session.declared = { result: status === 'passed' ? 'success' : 'failed', reason };
      const headers = this.record(session.timeline, {
        kind: 'status',
        name: status,
        detail: reason,
        startedAt,
        durationMs: 0,
        ...correlation,
      });
      return { status: 200, body: JSON.stringify({ value: null }), headers };
    }
    const name = text(typeof arg === 'string' ? arg : arg?.name, 200);
    if (!name) {
      return webdriverError(400, 'invalid argument', 'xenon: step takes { name, screenshot? }');
    }
    let screenshot: { artifactId: string | null; error: string | null } | null = null;
    if (arg?.screenshot === true) screenshot = await this.stepScreenshot(session);
    const headers = this.record(session.timeline, {
      kind: 'step',
      name,
      message: screenshot?.error ?? null,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      screenshotArtifactId: screenshot?.artifactId ?? null,
      ...correlation,
    });
    return {
      status: 200,
      body: JSON.stringify({
        value: {
          commandId: headers['X-Xenon-Command-Id'] ?? null,
          screenshotArtifactId: screenshot?.artifactId ?? null,
          screenshotError: screenshot?.error ?? null,
        },
      }),
      headers,
    };
  }

  /**
   * `xenon: bookmark` names this moment of the session (`{ label, note? }` or the label alone),
   * for its recording and proof bundle (docs/adr/0037). The Hub's clock when the command arrived.
   * Never fails a test: a bookmark that cannot be kept answers `{ recorded: false, message }`.
   */
  private async bookmarkScript(
    session: AutomationSession,
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    const arg: any = args[0] ?? null;
    const label = typeof arg === 'string' ? arg : arg?.label;
    if (typeof label !== 'string' || !label.trim()) {
      return webdriverError(400, 'invalid argument', 'xenon: bookmark takes { label, note? }');
    }
    let value: Record<string, unknown>;
    if (!this.marks) {
      value = { recorded: false, message: 'this Hub keeps no bookmarks' };
    } else {
      try {
        const bookmark = await this.marks.addBookmark(
          session.orgId,
          {
            type: session.creator.createdByType ?? 'anonymous',
            id: session.creator.createdById ?? 'unknown',
          },
          session.leaseSession.sessionId,
          { at: startedAt.getTime(), label, note: arg?.note },
          'test',
        );
        value = { recorded: true, bookmarkId: bookmark.id, at: bookmark.at };
      } catch (err: any) {
        value = { recorded: false, message: err?.message ?? 'not kept' };
      }
    }
    const headers = this.record(session.timeline, {
      kind: 'step',
      name: `bookmark: ${label.trim().slice(0, 180)}`,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    return { status: 200, body: JSON.stringify({ value }), headers };
  }

  /**
   * `xenon: startRecording` / `xenon: stopRecording` (docs/adr/0048): record the session's device
   * from now, or stop. As the caller, with devices:control, like the REST route. A refusal
   * (the Node cannot, no storage) is a WebDriver error the test sees; repeating either is not.
   */
  private async recordingScript(
    session: AutomationSession,
    kind: 'startRecording' | 'stopRecording',
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
    principal: Principal,
  ): Promise<WebDriverReply> {
    const control = this.recording;
    const name = kind === 'startRecording' ? 'recording start' : 'recording stop';
    let value: Record<string, unknown> | null = null;
    let failure: { status: number; code: string; message: string } | null = null;
    if (!control) {
      failure = { status: 501, code: 'recording_unavailable', message: 'not configured' };
    } else {
      try {
        // The caller, never the session's creator: devices:control and who may act are checked
        // for them, and the audit trail names them (an admin acting on another's session).
        const caller = { principal };
        const sessionId = session.leaseSession.sessionId;
        const answer =
          kind === 'startRecording'
            ? await control.start(caller, sessionId, 'webdriver')
            : await control.stop(caller, sessionId, 'webdriver');
        value = { ...answer };
      } catch (err: any) {
        failure = {
          status: typeof err?.status === 'number' ? err.status : 500,
          code: typeof err?.code === 'string' ? err.code : 'internal_error',
          message: err?.message ?? 'failed',
        };
      }
    }
    // What the test is answered, which its timeline entry records too.
    let refused: { status: number; error: string } | null = null;
    if (failure) {
      const unsupported =
        failure.code === 'unsupported' || failure.code === 'storage_not_configured';
      refused = {
        status: unsupported || failure.status >= 500 ? 500 : 400,
        error: unsupported
          ? 'unsupported operation'
          : failure.status >= 500
            ? 'unknown error'
            : 'invalid argument',
      };
    }
    const headers = this.record(session.timeline, {
      kind: 'note',
      name,
      detail: value ? String(value.state).replace('_', ' ') : null,
      status: refused?.status ?? null,
      error: refused?.error ?? null,
      message: failure ? `${failure.code}: ${failure.message}` : null,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    if (failure && refused) {
      const reply = webdriverError(
        refused.status,
        refused.error,
        `xenon: ${kind}: ${failure.code}: ${failure.message}`,
      );
      return { ...reply, headers: { ...reply.headers, ...headers } };
    }
    return { status: 200, body: JSON.stringify({ value }), headers };
  }

  /**
   * A note on the timeline of the Appium session running as lab session `sessionId`, if any:
   * entries go through that session's own cursor, never a second one.
   */
  noteForSession(orgId: string, sessionId: string, name: string, detail: string | null): void {
    for (const session of this.active.values()) {
      if (session.orgId !== orgId || session.leaseSession.sessionId !== sessionId) continue;
      const now = new Date();
      this.record(session.timeline, {
        kind: 'note',
        name,
        detail,
        startedAt: now,
        durationMs: 0,
        appiumSessionId: session.appiumId,
      });
      return;
    }
  }

  /**
   * `xenon: assertPerformance` (docs/adr/0035): the limits given (`{ appCpu: { max: 80 } }`), else
   * the session's `xenon:performanceThresholds`, against the samples stored so far. Over a limit it
   * answers an error, so the test fails there; no samples to judge by is answered, not an error
   * (batches arrive every 10 s, and an iPhone has no device memory figures).
   */
  private async assertPerformance(
    session: AutomationSession,
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    let given: Thresholds | null = null;
    if (args[0] !== undefined && args[0] !== null) {
      const parsed = parseThresholds(args[0], 'xenon: assertPerformance');
      if (typeof parsed === 'string') return webdriverError(400, 'invalid argument', parsed);
      given = parsed;
    }
    if (!this.performance) {
      return webdriverError(400, 'invalid argument', 'This Hub keeps no performance figures');
    }
    const { sessionId } = session.leaseSession;
    const result = await this.performance.assert(session.orgId, sessionId, given);
    if (!result) {
      return webdriverError(
        400,
        'invalid argument',
        'xenon: assertPerformance takes limits such as { appCpu: { max: 80 } }, or a session with xenon:performanceThresholds',
      );
    }
    const breaches = describeBreaches(result.checks);
    const breached = result.verdict === 'breached';
    const headers = this.record(session.timeline, {
      kind: 'step',
      name: `performance: ${result.verdict}`,
      detail: breaches ? breaches.slice(0, 200) : null,
      // A breach fails the test here, so the entry says what the test was answered.
      status: breached ? 500 : null,
      error: breached ? 'unknown error' : null,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    if (breached) {
      const reply = webdriverError(500, 'unknown error', `Performance over its limit: ${breaches}`);
      return { ...reply, headers: { ...reply.headers, ...headers } };
    }
    return { status: 200, body: JSON.stringify({ value: result }), headers };
  }

  /**
   * The plugin's session-detail commands (docs/adr/0027). As in the plugin, none of them ever
   * fails a test: each answers `{ recorded: true }`, or `{ recorded: false, message }` saying why
   * nothing was saved.
   */
  private async pluginCommand(
    session: AutomationSession,
    kind: Exclude<
      XenonScriptKind,
      | 'step'
      | 'status'
      | 'setNetworkProfile'
      | 'getNetworkProfile'
      | 'setAirplaneMode'
      | 'assertPerformance'
      | 'setAutowaitProperties'
      | 'getAutowaitProperties'
      | 'startTest'
      | 'endTest'
      | CaptureScript
    >,
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    const { sessionId } = session.leaseSession;
    let headers: Record<string, string> = {};
    const answer = (message?: string): WebDriverReply => {
      if (message) log.warn(`Session ${sessionId}: xenon: ${kind} saved nothing (${message})`);
      const value = message ? { recorded: false, message } : { recorded: true };
      return { status: 200, body: JSON.stringify({ value }), headers };
    };
    const entry = (fields: Pick<TimelineEntry, 'kind' | 'name'> & Partial<TimelineEntry>) => {
      headers = this.record(session.timeline, {
        startedAt,
        durationMs: Date.now() - startedAt.getTime(),
        ...correlation,
        ...fields,
      });
    };
    const clip = (value: string | null, max: number) => (value ? value.slice(0, max) : null);

    if (kind === 'setSessionStatus') {
      const verdict = pluginVerdict(args);
      if (!verdict) return answer("status must be 'passed', 'success' or 'failed'");
      const reason = clip(verdict.reason, 200);
      session.declared = { result: verdict.result, reason };
      entry({
        kind: 'status',
        name: verdict.result === 'failed' ? 'failed' : 'passed',
        detail: reason,
        durationMs: 0,
      });
      return answer();
    }
    if (kind === 'debug') {
      // The test's own log: one line, its level (if it names one) in `detail`. Stored text goes
      // through the one cleaner, since a NUL would lose the whole batch of entries with it.
      const raw = pluginText(args, 'message');
      const message = raw ? messageText(raw, 1_000) : null;
      if (!message) return answer('debug takes a message');
      const level = debugLevel(args);
      if (level === undefined) return answer(`level must be one of ${DEBUG_LEVELS.join(', ')}`);
      if (!this.timeline) return answer('this Hub keeps no timeline');
      entry({ kind: 'note', name: 'debug', detail: level, message, durationMs: 0 });
      return answer();
    }
    if (kind === 'captureEvidence') {
      const first: any = args[0];
      const reason = clip(pluginText(args, 'reason'), 200) ?? 'Manual capture';
      const label = typeof first?.label === 'string' ? clip(first.label.trim(), 200) : null;
      const shot = await this.stepScreenshot(session);
      entry({
        kind: 'step',
        name: reason,
        detail: label,
        message: shot.error,
        screenshotArtifactId: shot.artifactId,
      });
      return answer(shot.artifactId ? undefined : (shot.error ?? 'no screenshot was stored'));
    }
    const field = kind === 'setSessionName' ? 'name' : 'tag';
    const value = pluginText(args, field);
    if (!value) return answer(`${kind} takes a ${field}`);
    if (!this.history) return answer('this Hub keeps no record of the session');
    const saved =
      kind === 'setSessionName'
        ? await this.history.rename(session.orgId, sessionId, value)
        : await this.history.addTag(session.orgId, sessionId, value);
    return answer(saved === true ? undefined : saved);
  }

  /**
   * A session's action effect checker. Its reads go down the session's tunnel as the Hub's own
   * (`evidence: false`, never on the timeline), with the checker's timeout and settled callback
   * passed through untouched, since they are what bound a check and pause it behind a read the
   * device has not answered yet. The driver is the one Appium answered, else the one asked for.
   */
  private actionEffectFor(
    tunnel: Tunnel,
    appiumId: string,
    outcome: AllocatedSession,
    caps: Record<string, unknown>,
    requested: Record<string, unknown>,
    appiumAnswer: string,
    settleMs: number,
  ): ActionEffectChecker {
    let answered: Record<string, unknown> | null = null;
    try {
      answered = JSON.parse(appiumAnswer)?.value?.capabilities ?? null;
    } catch {
      answered = null;
    }
    const driver = answered?.automationName ?? caps['appium:automationName'];
    const prefix = `/session/${encodeURIComponent(appiumId)}`;
    const checker = new ActionEffectChecker(
      {
        platform: platformOf(outcome.device.platform),
        automationName: typeof driver === 'string' ? driver : null,
        settleMs,
      },
      (method, path, body, timeoutMs, onSettled) =>
        this.forward(
          tunnel,
          method,
          `${prefix}${path}`,
          method === 'POST' ? (body ?? '{}') : undefined,
          false,
          this.effectTrace.getStore() ?? null,
          timeoutMs,
          onSettled,
        ),
    );
    // A session that starts in a browser or webview is not in the native context (as healing's
    // own record, SelfHealing.ts): its first actions are not checked.
    if (startsInWeb(requested)) {
      checker.noteContext('/context', JSON.stringify({ name: 'WEBVIEW' }), 200);
    }
    return checker;
  }

  /** A session's self-healing state, when this Hub heals and the session did not turn it off. */
  private healingFor(
    orgId: string,
    appiumId: string,
    outcome: AllocatedSession,
    requested: Record<string, unknown>,
    appiumAnswer: string,
    vision: VisionSession,
    /** The organisation's own default (`healing_settings`), null when it has none. */
    orgDefault: boolean | null,
  ): HealingSession | null {
    const platform = platformOf(outcome.device.platform);
    // The session's own choice wins over the organisation's, which wins over the Hub's.
    const wanted =
      selfHealingWanted(requested) ?? orgDefault ?? this.healing?.engine.enabled ?? false;
    if (!this.healing || !platform || !wanted) return null;
    let answered: Record<string, unknown> | null = null;
    try {
      answered = JSON.parse(appiumAnswer)?.value?.capabilities ?? null;
    } catch {
      answered = null;
    }
    return this.healing.engine.session(
      {
        orgId,
        sessionId: outcome.sessionId,
        appiumId,
        platform,
        appId: appIdOf(answered, requested) || libraryAppOf(requested)?.packageId || '',
        deviceUdid: outcome.device.udid,
        enabled: true,
        tiers: sessionTiers(requested),
        aiWithheld: vision.aiWithheld,
        // Tiers 3 and 4 answer virtual elements only when this Hub runs the vision commands
        // that act on them.
        vision: this.vision ? vision : null,
      },
      startsInWeb(requested),
    );
  }

  /**
   * A vision command (docs/adr/0041), answered by the Hub through the session's own tunnel, and
   * put on the timeline as any command is. Its typed text never is.
   */
  private async visionReply(
    session: AutomationSession,
    method: string,
    rest: string,
    body: string | undefined,
    command: VisionCommand,
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
    trace: NodeTraceContext | null = null,
  ): Promise<WebDriverReply> {
    let reply: WebDriverReply;
    if (!this.vision) {
      reply = webdriverError(
        500,
        'unsupported operation',
        "This Hub does not run the plugin's OCR and AI commands",
      );
    } else {
      try {
        const value = await runVision(
          this.vision,
          session.vision,
          this.hubRequest(session, trace),
          command,
        );
        reply = { status: 200, body: JSON.stringify({ value: value ?? null }) };
      } catch (err) {
        reply =
          err instanceof VisionError
            ? webdriverError(err.status, err.error, err.message)
            : webdriverError(500, 'unknown error', (err as Error)?.message ?? String(err));
      }
    }
    // A vision tap acts on the device without the action effect check seeing it.
    if (reply.status < 400) session.actionEffect?.noteUncheckedAction();
    const described = describeCommand(method, rest, body);
    const failure = errorOf(reply.status, reply.body);
    const headers = this.record(session.timeline, {
      kind: 'command',
      method,
      path: rest,
      name: command.kind === 'script' ? `xe:${command.script}` : described.name,
      detail: command.kind === 'script' ? null : described.detail,
      status: reply.status,
      error: failure?.error,
      message: described.typing ? null : failure?.message,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    return { ...reply, headers: { ...reply.headers, ...headers } };
  }

  /**
   * The plugin's `setAutowaitProperties` and `getAutowaitProperties` (catalogue AUT-013), also as
   * `plugin: setWaitPluginProperties` and `getWaitPluginProperties`. Set changes only the fields
   * it names and answers the session's settings, as get does. A field of the wrong type is a
   * WebDriver error and changes nothing. The appium-wait-plugin waits whenever it is loaded, so
   * its `setWaitPluginProperties` turns autowait on unless it says `enabled: false`.
   */
  private autowaitScript(
    session: AutomationSession,
    script: {
      kind: 'setAutowaitProperties' | 'getAutowaitProperties';
      args: unknown[];
      waitPlugin?: boolean;
    },
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): WebDriverReply {
    if (script.kind === 'getAutowaitProperties') {
      return { status: 200, body: JSON.stringify({ value: autowaitAnswer(session.autowait) }) };
    }
    const parsed = parseAutowait(script.args[0] ?? {});
    if ('error' in parsed) {
      const refused = webdriverError(
        400,
        'invalid argument',
        `xenon: setAutowaitProperties: ${parsed.error}`,
      );
      const headers = this.record(session.timeline, {
        kind: 'note',
        name: 'autowait',
        status: 400,
        error: 'invalid argument',
        message: `refused, nothing changed: ${parsed.error}`,
        startedAt,
        durationMs: 0,
        ...correlation,
      });
      return { ...refused, headers };
    }
    const change =
      script.waitPlugin && parsed.props.enabled === undefined
        ? { ...parsed.props, enabled: true }
        : parsed.props;
    session.autowait = mergeAutowait(session.autowait, change);
    const a = session.autowait;
    const headers = this.record(session.timeline, {
      kind: 'note',
      name: 'autowait',
      message: a.enabled
        ? `on: up to ${a.timeoutMs} ms, every ${a.intervalMs} ms` +
          (a.excludeEnabledCheck.length
            ? `; no enabled check before ${a.excludeEnabledCheck.join(', ')}`
            : '')
        : 'off',
      startedAt,
      durationMs: 0,
      ...correlation,
    });
    return { status: 200, body: JSON.stringify({ value: autowaitAnswer(a) }), headers };
  }

  /**
   * A root find under autowait: asked again while it finds nothing (`no such element`, or `[]`
   * for `/elements`) until the timeout. Every attempt but the last is the Hub's own request, so
   * the Node takes no failure screenshot for a miss the test never sees; the last, the one after
   * which no other fits before the deadline (never the first while the timeout is above 0:
   * `findLook`), is the client's and keeps its evidence. Any other
   * answer ends the wait at once. `/elements` that finds nothing answers `[]`, as without
   * autowait; self-healing comes after, on the last answer. A client that hung up stops it.
   */
  private async findWithAutowait(
    session: AutomationSession,
    path: string,
    rest: '/element' | '/elements',
    body: string,
    signal?: AbortSignal,
  ): Promise<{ reply: WebDriverReply; requestId: number | null }> {
    const deadline = Date.now() + session.autowait.timeoutMs;
    const own = this.hubRequest(session);
    const missed = (reply: WebDriverReply) =>
      rest === '/elements' ? isEmptyList(reply) : isNoSuchElement(reply.status, reply.body);
    for (let looked = 0; ; looked++) {
      if (signal?.aborted) return { reply: clientGone(), requestId: null };
      const look = findLook(session.autowait, looked, Date.now(), deadline);
      if (look.last || this.active.get(session.appiumId) !== session) {
        return this.forward(session.tunnel, 'POST', path, body);
      }
      const answer = await own('POST', path, body);
      if (!missed(answer.reply)) {
        // Found, or the device did not answer (asking again would wait as long once more).
        if (answer.reply.status < 400 || unreachable(answer.reply)) return answer;
        // Not a miss: the client's own request gets the real answer, with its evidence. A find
        // changes nothing on the device, so asking once more is safe.
        if (signal?.aborted) return { reply: clientGone(), requestId: null };
        return this.forward(session.tunnel, 'POST', path, body);
      }
      await pause(findLook(session.autowait, looked, Date.now(), deadline).pauseMs, signal);
    }
  }

  /**
   * Before a click, value or clear under autowait: wait while the element says it is disabled.
   * Null when it is enabled, or when Appium answers anything but `false` (an error, or a value
   * it should not give), so the action goes on and Appium answers it; the error the client gets
   * when it stayed disabled until the timeout, when the device stopped answering, or when the
   * client hung up. The polls are the Hub's own.
   */
  private async waitUntilEnabled(
    session: AutomationSession,
    elementId: string,
    signal?: AbortSignal,
  ): Promise<WebDriverReply | null> {
    const { timeoutMs, intervalMs } = session.autowait;
    const deadline = Date.now() + timeoutMs;
    const own = this.hubRequest(session);
    const path =
      `/session/${encodeURIComponent(session.appiumId)}` +
      `/element/${encodeURIComponent(elementId)}/enabled`;
    for (;;) {
      if (signal?.aborted) return clientGone();
      if (this.active.get(session.appiumId) !== session) return null;
      const { reply } = await own('GET', path);
      // The device did not answer: the action would wait as long again.
      if (unreachable(reply)) return reply;
      // A stale or unknown element: Appium's own answer to the action says so better than a wait.
      if (reply.status >= 400) return null;
      let enabled: unknown;
      try {
        enabled = JSON.parse(reply.body)?.value;
      } catch {
        return null;
      }
      if (enabled !== false) return null;
      if (Date.now() >= deadline) break;
      await pause(Math.min(intervalMs, Math.max(0, deadline - Date.now())), signal);
    }
    return webdriverError(
      400,
      'element not interactable',
      enabledTimeoutMessage(timeoutMs, elementId),
    );
  }

  /**
   * An action effect check's outcome, once its command is on the timeline and before the reply
   * goes out: the result words in the headers, the row armed for a later correction (the very
   * object the check answered, or nothing is armed), and an earlier row corrected to `late`.
   * With the timeline full the command has no row, so nothing is armed; the headers still say it.
   */
  private noteEffect(
    session: AutomationSession,
    run: EffectRun,
    headers: Record<string, string>,
  ): void {
    const { effect, correct } = run;
    const commandId = headers['X-Xenon-Command-Id'];
    if (effect) {
      if (commandId) session.actionEffect!.noteRecorded(commandId, effect);
      headers['X-Xenon-Effect'] = effect.result;
      if (effect.typed) headers['X-Xenon-Typed'] = effect.typed;
    }
    // An earlier row's correction stands even when this command failed or has no row of its own.
    if (correct) {
      void this.timeline
        ?.attachEffect(session.timeline, correct, { result: 'unknown', reason: 'late' })
        .catch(() => undefined);
    }
  }

  /**
   * Requests the Hub makes on a session's tunnel for itself: never a failure screenshot. They
   * carry the context of the command span that caused them, so the Node's spans sit under it.
   */
  private hubRequest(
    session: AutomationSession,
    trace: NodeTraceContext | null = null,
  ): HubRequest {
    return (method, path, body) =>
      this.forward(
        session.tunnel,
        method,
        path,
        method === 'POST' ? (body ?? '{}') : undefined,
        false,
        trace,
      );
  }

  /**
   * The running Appium session of v1 session `sessionId`, for the live inspector attached to it
   * (ADR-0042, amended 2026-11-29), or null when none runs on this Hub. Its `request` goes down
   * the session's tunnel with `evidence: false` and a short timeout of its own, and bypasses
   * everything a test's command does: no lease renewal, no timeline entry, no network-profile
   * delay, no healing, no step screenshot. The caller decides who may use it.
   */
  inspectTarget(
    orgId: string,
    sessionId: string,
    timeoutMs: number,
  ): {
    appiumId: string;
    platform: string | null;
    device: { id: string; udid: string };
    request: HubRequest;
    /**
     * Calls `done` once every request sent through `request` has had its reply from the device,
     * including one that came after its timeout (at most `LATE_REPLY_CEILING_MS` later): Appium
     * is still running a read the Hub stopped waiting for.
     */
    whenSettled(done: () => void): void;
  } | null {
    for (const session of this.active.values()) {
      if (session.orgId !== orgId || session.leaseSession.sessionId !== sessionId) continue;
      let outstanding = 0;
      let waiting: (() => void)[] = [];
      const settled = () => {
        outstanding -= 1;
        if (outstanding > 0) return;
        const callbacks = waiting;
        waiting = [];
        for (const done of callbacks) done();
      };
      return {
        appiumId: session.appiumId,
        platform: session.leaseSession.device.platform,
        device: { id: session.leaseSession.device.id, udid: session.leaseSession.device.udid },
        request: (method, path, body) => {
          outstanding += 1;
          return this.forward(
            session.tunnel,
            method,
            path,
            method === 'POST' ? (body ?? '{}') : undefined,
            false,
            null,
            timeoutMs,
            settled,
          );
        },
        whenSettled: (done) => {
          if (outstanding <= 0) done();
          else waiting.push(done);
        },
      };
    }
    return null;
  }

  /** A heal on the timeline, then stored with its webhook, off the reply path. */
  private recordHeal(
    session: AutomationSession,
    healing: HealingSession,
    locator: { strategy: string; selector: string },
    healed: NonNullable<Awaited<ReturnType<SelfHealing['heal']>>>,
    commandId: string | null,
  ): void {
    countHeal(healed.healedStrategy);
    session.span?.addEvent('xenon.heal', {
      [ATTR.HEALED]: true,
      [ATTR.HEALING_STRATEGY]: healed.healedStrategy,
      [ATTR.HEALING_TIER]: healed.tier,
    });
    this.record(session.timeline, {
      kind: 'heal',
      name: 'healed',
      detail: `${healed.healedStrategy} ${healed.healedSelector}`,
      message: `${healed.tier}, confidence ${healed.confidence}, for ${locator.strategy} ${locator.selector}`,
      startedAt: new Date(),
      durationMs: healed.durationMs,
      appiumSessionId: session.appiumId,
      tunnelId: session.tunnel.id,
      tunnelRequestId: healed.requestId,
    });
    void this.healing!.store.recordHeal({
      orgId: session.orgId,
      sessionId: session.leaseSession.sessionId,
      commandId,
      appId: healing.appId,
      platform: healing.platform,
      deviceUdid: healing.deviceUdid,
      command: 'findElement',
      strategy: locator.strategy,
      selector: locator.selector,
      healedStrategy: healed.healedStrategy,
      healedSelector: healed.healedSelector,
      confidence: healed.confidence,
      durationMs: healed.durationMs,
      tier: healed.tier,
    }).catch((err) => log.warn(`Heal not stored: ${(err as Error).message}`));
  }

  /**
   * The plugin's `setNetworkProfile` (`{ profile }` or the bare name) and `getNetworkProfile`
   * (docs/adr/0032). A change the device cannot take is a WebDriver error and changes nothing.
   */
  private async networkScript(
    session: AutomationSession,
    kind: 'setNetworkProfile' | 'getNetworkProfile',
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    if (kind === 'getNetworkProfile') {
      return { status: 200, body: JSON.stringify({ value: session.network }) };
    }
    const first: any = args[0];
    const asked = typeof first === 'string' ? first : first?.profile;
    if (!isNetworkProfile(asked)) {
      return webdriverError(
        400,
        'invalid argument',
        `xenon: setNetworkProfile needs { profile }, one of ${PROFILE_LIST}.`,
      );
    }
    // Packet loss (docs/adr/0049): as given, else the session's own while the profile shapes,
    // and none on Normal or Offline, which shape nothing.
    const given = first !== null && typeof first === 'object' ? first.packetLoss : undefined;
    const lossPpm =
      given === undefined
        ? shapes(asked)
          ? session.packetLossPpm
          : 0
        : lossPpmOf(given, 'packetLoss');
    if (typeof lossPpm === 'object') {
      return webdriverError(400, 'invalid argument', lossPpm.refusal);
    }
    if (lossPpm > 0 && !shapes(asked)) {
      return webdriverError(
        400,
        'invalid argument',
        `xenon: setNetworkProfile cannot add packetLoss to ${asked}: loss is added to 4G, 3G or Edge`,
      );
    }
    if (asked === 'Offline') {
      const why = session.capturing
        ? 'The Offline network profile cannot be used while the session captures its traffic'
        : offlineRefusal(
            session.leaseSession.device.platform,
            session.networkChannelId ?? undefined,
          );
      if (why) return webdriverError(400, 'invalid argument', why);
    }
    // Under airplane mode the session turned on, the Node leaves the radios alone (it refuses
    // these too, `airplane_on`): Offline would change nothing now, and leaving it would answer
    // online while its radios stay off once airplane mode ends (docs/adr/0032). Airplane mode
    // that was on at the grant is the device's own, not `session.airplane`, and the Node puts
    // the radios back under it as usual.
    if (session.airplane && (asked === 'Offline') !== (session.network.profile === 'Offline')) {
      return webdriverError(
        400,
        'invalid argument',
        `xenon: setNetworkProfile cannot ${asked === 'Offline' ? 'enter' : 'leave'} Offline in airplane mode: turn airplane mode off first`,
      );
    }
    try {
      session.network = await this.applyNetwork(session, asked, lossPpm);
      session.packetLossPpm = lossPpm;
    } catch (err) {
      return webdriverError(
        500,
        'unknown error',
        `xenon: setNetworkProfile ${asked} was not applied: ${(err as Error).message}`,
      );
    }
    const headers = this.noteNetwork(session, startedAt, correlation);
    return { status: 200, body: JSON.stringify({ value: session.network }), headers };
  }

  /**
   * `xenon: setAirplaneMode` (`{ enabled }` or a bare boolean, docs/adr/0032), Xenon's own. A
   * change the device cannot take is a WebDriver error and changes nothing; answers `{ enabled }`.
   */
  private async airplaneScript(
    session: AutomationSession,
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    const enabled = airplaneArgument(args);
    if (enabled === null) {
      return webdriverError(
        400,
        'invalid argument',
        'xenon: setAirplaneMode needs { enabled: true | false }',
      );
    }
    if (enabled) {
      const why = session.capturing
        ? 'Airplane mode cannot be used while the session captures its traffic'
        : airplaneRefusal(
            session.leaseSession.device.platform,
            session.networkChannelId ?? undefined,
          );
      if (why) return webdriverError(400, 'invalid argument', why);
    }
    const was = session.airplane;
    let answer: any;
    try {
      answer = await this.applyAirplane(session, enabled);
    } catch (err) {
      // A switch on that failed was switched back by the Node, possibly after its VPN went:
      // ask for the profile again rather than keep saying it is shaped.
      if (enabled && session.network.via === 'vpn') {
        await this.reshape(session, startedAt, correlation);
      }
      return webdriverError(
        500,
        'unknown error',
        `xenon: setAirplaneMode ${enabled} was not applied: ${(err as Error).message}`,
      );
    }
    session.airplane = enabled;
    const headers = this.noteAirplane(session, startedAt, correlation);
    await this.networkAfterAirplane(session, was, answer, startedAt, correlation);
    return { status: 200, body: JSON.stringify({ value: { enabled: session.airplane } }), headers };
  }

  /**
   * Airplane mode on the device, through its Node (`device.network` with `airplane`), under the
   * session's lease. Only the Node's read-back counts: an older Node, which knows profiles only,
   * answers `invalid_params` rather than a value. Returns the Node's answer.
   */
  private async applyAirplane(session: AutomationSession, enabled: boolean): Promise<any> {
    const { device, fencingToken } = session.leaseSession;
    if (this.gateway.supports && !this.gateway.supports(device.nodeId, NETWORK_COMMAND)) {
      throw new NetworkProfileError("the device's Node cannot switch airplane mode");
    }
    let result: any;
    try {
      result = await this.gateway.sendCommand(device.nodeId, {
        commandType: NETWORK_COMMAND,
        deviceUdid: device.udid,
        fencingToken: BigInt(fencingToken),
        // The Node bounds the whole switch, rollback included, at 40 s (AIRPLANE_BUDGET).
        timeoutMs: 60_000,
        params: { airplane: enabled },
      });
    } catch (err) {
      throw new NetworkProfileError((err as Error).message.slice(0, 300));
    }
    if (result?.airplane !== enabled) {
      throw new NetworkProfileError(
        `the device's Node did not report airplane mode ${enabled ? 'on' : 'off'}`,
      );
    }
    return result;
  }

  /**
   * The session's network after its airplane mode switched (docs/adr/0049): on, the Node may
   * have stopped the agent's VPN and says so; off again, nothing shapes by itself, so the
   * profile is asked for again. Either change goes on the timeline.
   */
  private async networkAfterAirplane(
    session: AutomationSession,
    was: boolean,
    answer: any,
    startedAt: Date,
    correlation: Partial<TimelineEntry> = {},
  ): Promise<void> {
    if (session.airplane) {
      const next = afterAirplaneOn(session.network, answer);
      if (next !== session.network) {
        // The loss stopped with the VPN; it is asked again with the profile once airplane mode ends.
        session.network = lossNotApplied(
          next,
          session.packetLossPpm,
          'airplane_on',
          'airplane mode is on: the on-phone VPN that dropped packets was stopped',
        );
        this.noteNetwork(session, startedAt, correlation);
      }
      return;
    }
    if (was) await this.reshape(session, startedAt, correlation);
  }

  /**
   * The session's profile asked of the device again. A failure is recorded as not applied,
   * never a failed session: the test's command delay still holds.
   */
  private async reshape(
    session: AutomationSession,
    startedAt: Date,
    correlation: Partial<TimelineEntry> = {},
  ): Promise<void> {
    const profile = session.network.profile;
    if (!reshapesAfterAirplane(session.network)) return;
    try {
      session.network = await this.applyNetwork(session, profile);
    } catch (err) {
      session.network = delayOnly(
        profile,
        'not_reapplied',
        `the profile was not applied again after airplane mode: ${(err as Error).message.slice(0, 200)}`,
      );
    }
    this.noteNetwork(session, startedAt, correlation);
  }

  /** Airplane mode as the session left it, on the timeline. */
  private noteAirplane(
    session: AutomationSession,
    startedAt: Date,
    correlation: Partial<TimelineEntry> = {},
  ): Record<string, string> {
    return this.record(session.timeline, {
      kind: 'note',
      name: 'airplane mode',
      detail: session.airplane ? 'on' : 'off',
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      appiumSessionId: session.appiumId,
      tunnelId: session.tunnel.id,
      ...correlation,
    });
  }

  /**
   * A capture start, in the audit trail of the session's creator (docs/adr/0034), with whether
   * the Node put its CA in the device's trust store (an older Node says nothing: not installed).
   * An iPhone trusts it through the profile its setup made, never at a start: `ios_profile`, the
   * Hub's own reason, not one a Node answers.
   */
  private auditCapture(
    principal: Principal,
    sessionId: string,
    capture: CaptureParams,
    answer: nodeProtocol.CaptureStartAnswer | undefined,
    platform: string | null | undefined,
  ): void {
    const caInstalled = answer?.ca === 'installed';
    // The schema already limits the reason; the audit trail takes nothing else either way.
    const ca = captureCaOf(answer, platform);
    const caReason = ca === 'installed' || ca === 'unknown' ? undefined : ca;
    // Kept with the session too, for its Network panel; best effort, like all of its history.
    void this.history?.captureStarted(principal.orgId, sessionId, ca);
    void this.audit
      ?.record({
        orgId: principal.orgId,
        action: 'session.network_capture',
        target: { type: 'session', id: sessionId },
        detail: {
          mocks: capture.mocks.length,
          includeHosts: capture.include_hosts.length,
          excludeHosts: capture.exclude_hosts.length,
          captureBodies: capture.capture_bodies,
          caInstalled,
          ...(caReason ? { caReason } : {}),
        },
      })
      .catch(() => undefined);
  }

  /**
   * The plugin's capture scripts (docs/adr/0034), answered by the session's Node. Neither their
   * arguments nor their answers go on the timeline: they hold the app's traffic.
   */
  private async captureScript(
    session: AutomationSession,
    kind: CaptureScript,
    args: unknown[],
    startedAt: Date,
    correlation: Partial<TimelineEntry>,
  ): Promise<WebDriverReply> {
    if (!session.capturing) {
      return webdriverError(
        400,
        'invalid argument',
        `xenon: ${kind} needs a session that captures its traffic (xe:interceptor)`,
      );
    }
    const first: any = args[0];
    const params: Record<string, unknown> = { action: CAPTURE_SCRIPTS[kind] };
    if (kind === 'addMock') {
      const why = ruleRefusal(first);
      if (why) return webdriverError(400, 'invalid argument', `xenon: addMock: ${why}`);
      params.rule = first;
    }
    if (kind === 'removeMock') {
      const id = typeof first === 'string' ? first : first?.id;
      if (typeof id !== 'string' || !id) {
        return webdriverError(400, 'invalid argument', 'xenon: removeMock takes { id }');
      }
      params.id = id;
    }
    const { device, fencingToken } = session.leaseSession;
    let result: any;
    try {
      result = await this.gateway.sendCommand(device.nodeId, {
        commandType: CAPTURE_COMMAND,
        deviceUdid: device.udid,
        fencingToken: BigInt(fencingToken),
        timeoutMs: 30_000,
        params,
      });
    } catch (err) {
      return webdriverError(
        500,
        'unknown error',
        `xenon: ${kind}: ${(err as Error).message.slice(0, 300)}`,
      );
    }
    const headers = this.record(session.timeline, {
      kind: 'note',
      name: `network capture: ${kind}`,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      ...correlation,
    });
    return { status: 200, body: JSON.stringify({ value: result?.value ?? null }), headers };
  }

  /** The profile on the device, through its Node (`device.network`), under the session's lease. */
  private async applyNetwork(
    session: AutomationSession,
    profile: NetworkProfile,
    lossPpm = shapes(profile) ? session.packetLossPpm : 0,
  ): Promise<NetworkState> {
    const { device, fencingToken } = session.leaseSession;
    if (this.gateway.supports && !this.gateway.supports(device.nodeId, NETWORK_COMMAND)) {
      if (profile === 'Offline') {
        throw new NetworkProfileError("the device's Node cannot take a device offline");
      }
      return lossNotApplied(
        delayOnly(profile, 'node', "the device's Node applies no network profiles"),
        lossPpm,
        'node',
        "the device's Node applies no network profiles",
      );
    }
    // An older Node would ignore loss_ppm and answer as if none were asked.
    const nodeTakesLoss =
      !this.gateway.supports || this.gateway.supports(device.nodeId, NETWORK_LOSS);
    const sentLoss = nodeTakesLoss ? lossPpm : 0;
    let result: any;
    try {
      result = await this.gateway.sendCommand(device.nodeId, {
        commandType: NETWORK_COMMAND,
        deviceUdid: device.udid,
        fencingToken: BigInt(fencingToken),
        timeoutMs: NETWORK_TIMEOUT_MS,
        params: { profile, ...(sentLoss > 0 ? { loss_ppm: sentLoss } : {}) },
      });
    } catch (err) {
      throw new NetworkProfileError((err as Error).message.slice(0, 300));
    }
    const state =
      sentLoss === lossPpm
        ? stateOf(profile, result, lossPpm)
        : lossNotApplied(
            stateOf(profile, result),
            lossPpm,
            'node',
            "the device's Node applies no packet loss",
          );
    if (state.notApplied) {
      log.info(
        `Session ${session.leaseSession.sessionId}: network profile ${profile} delays commands only ` +
          `(${state.notApplied.reason})`,
      );
    }
    return state;
  }

  /** The profile in force, on the timeline. */
  private noteNetwork(
    session: AutomationSession,
    startedAt: Date,
    correlation: Partial<TimelineEntry> = {},
  ): Record<string, string> {
    const n = session.network;
    return this.record(session.timeline, {
      kind: 'note',
      name: 'network profile',
      detail: `${n.profile}: app traffic ${n.appTraffic}${viaNote(n)}${lossNote(n)}, commands delayed ${n.commandDelayMs} ms`,
      message: n.notApplied?.message ?? null,
      startedAt,
      durationMs: Date.now() - startedAt.getTime(),
      appiumSessionId: session.appiumId,
      tunnelId: session.tunnel.id,
      ...correlation,
    });
  }

  /**
   * With `xenon:screenshotOnEveryCommand`, a screenshot of what the command left on screen, filed
   * on the command's timeline entry. Taken after the reply has gone, so it never slows the test.
   */
  private stepShotAfter(
    session: AutomationSession,
    method: string,
    rest: string,
    status: number,
    commandId: string | undefined,
  ): void {
    const shots = session.stepShots;
    if (!shots || !commandId || !changesScreen(method, rest, status)) return;
    shots.enqueue(async () => {
      const shot = await this.stepScreenshot(session);
      if (shot.artifactId) {
        await this.timeline?.attachScreenshot(session.timeline, commandId, shot.artifactId);
      }
    });
  }

  /** A step's screenshot through the Node, under the session's lease; never fails the step. */
  private async stepScreenshot(
    session: AutomationSession,
  ): Promise<{ artifactId: string | null; error: string | null }> {
    const { device, fencingToken, sessionId } = session.leaseSession;
    if (this.gateway.supports && !this.gateway.supports(device.nodeId, SCREENSHOT_COMMAND)) {
      return { artifactId: null, error: `the Node does not run ${SCREENSHOT_COMMAND}` };
    }
    try {
      const result = await this.gateway.sendCommand(device.nodeId, {
        commandType: SCREENSHOT_COMMAND,
        deviceUdid: device.udid,
        fencingToken: BigInt(fencingToken),
        timeoutMs: STEP_SCREENSHOT_TIMEOUT_MS,
        params: { session_id: sessionId },
      });
      const artifactId = typeof result?.artifact_id === 'string' ? result.artifact_id : null;
      return artifactId
        ? { artifactId, error: null }
        : { artifactId: null, error: 'the Node stored no screenshot' };
    } catch (err) {
      return { artifactId: null, error: (err as Error).message.slice(0, 300) };
    }
  }

  private async finish(
    session: AutomationSession,
    reason: string,
    result: 'success' | 'failed',
    byClient = false,
  ) {
    if (!this.active.delete(session.appiumId)) return;
    this.commandAddresses.drop(session.appiumId);
    if (session.span) {
      session.span.setAttributes({
        [ATTR.STOP_REASON]: reason.slice(0, 200),
        [ATTR.RESULT]: result,
      });
      if (result === 'failed')
        session.span.setStatus({ code: SpanStatusCode.ERROR, message: reason.slice(0, 200) });
      session.span.end();
    }
    countSessionEnd(
      String(session.leaseSession.device.platform ?? 'unknown').toLowerCase(),
      result,
      'webdriver',
    );
    if (session.networkChannelId)
      this.networkTunnels?.closeChannel(session.networkChannelId, reason);
    if (!byClient) {
      // Why the session ended, when the client did not end it itself.
      this.record(session.timeline, {
        kind: 'status',
        name: 'session ended',
        detail: reason,
        startedAt: new Date(),
        durationMs: 0,
        appiumSessionId: session.appiumId,
        tunnelId: session.tunnel.id,
      });
    }
    this.closeTunnel(session.tunnel, reason);
    await this.stopOnNode(session.leaseSession, session.tunnel);
    await this.sessions
      .end(session.leaseSession.sessionId, session.orgId, reason, result)
      .catch(() => undefined);
    await this.timeline?.flush();
    log.info(`Automation session ${session.appiumId} ended (${reason})`);
  }
  private async stopOnNode(lease: AllocatedSession, tunnel: Tunnel): Promise<void> {
    await this.gateway
      .sendCommand(lease.device.nodeId, {
        commandType: 'automation.stop',
        deviceUdid: lease.device.udid,
        fencingToken: 0n,
        timeoutMs: 15_000,
        params: { tunnel_id: tunnel.id },
      })
      .catch(() => undefined);
  }

  /** End sessions whose lease ran out because the client went quiet or disappeared. */
  private async sweep(): Promise<void> {
    for (const session of [...this.active.values()]) {
      const state = await this.sessions
        .get(session.leaseSession.sessionId, session.orgId)
        .catch(() => null);
      if (state && state.status !== 'ALLOCATED')
        await this.finish(session, 'lease expired', 'failed');
    }
  }

  // ── Tunnels ──────────────────────────────────────────────────────────────

  private openTunnel(nodeId: string): Tunnel {
    let resolveConnected!: () => void;
    let rejectConnected!: (err: Error) => void;
    const connected = new Promise<void>((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    connected.catch(() => undefined);
    const tunnel: Tunnel = {
      id: randomUUID(),
      nodeId,
      socket: null,
      connected,
      resolveConnected,
      rejectConnected,
      nextId: 0,
      pending: new Map(),
      app: null,
    };
    this.tunnels.set(tunnel.id, tunnel);
    return tunnel;
  }

  private closeTunnel(tunnel: Tunnel, reason: string): void {
    if (!this.tunnels.delete(tunnel.id)) return;
    tunnel.rejectConnected(new Error(reason));
    for (const [id, pending] of tunnel.pending) {
      clearTimeout(pending.timer);
      pending.resolve(webdriverError(502, 'unknown error', `Device connection closed: ${reason}`));
      tunnel.pending.delete(id);
    }
    tunnel.socket?.close(1000, 'session ended');
  }

  /** Send one request down the tunnel; `requestId` is its id there (null if never sent). */
  private forward(
    tunnel: Tunnel,
    method: string,
    path: string,
    body?: string,
    /** False for the Hub's own requests: the Node takes no failure screenshot for them. */
    evidence = true,
    /** The command span's trace context, so the Node's span joins it (docs/adr/0040). */
    trace: NodeTraceContext | null = null,
    timeoutMs = this.requestTimeoutMs,
    /**
     * Called once the device has answered, even after the timeout answered the caller (kept
     * waiting up to `LATE_REPLY_CEILING_MS`), or the tunnel closed, or nothing was sent.
     */
    onSettled?: () => void,
  ): Promise<{ reply: WebDriverReply; requestId: number | null }> {
    const socket = tunnel.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      onSettled?.();
      return Promise.resolve({
        reply: webdriverError(502, 'unknown error', 'The device connection is not open'),
        requestId: null,
      });
    }
    const id = tunnel.nextId++;
    const answered = new Promise<WebDriverReply>((resolve) => {
      const timer = setTimeout(() => {
        resolve(webdriverError(504, 'timeout', `No answer from the device within ${timeoutMs} ms`));
        if (!onSettled) {
          tunnel.pending.delete(id);
          return;
        }
        // The device may still be running it: its late reply, or the ceiling, settles it.
        const ceiling = setTimeout(() => {
          tunnel.pending.delete(id);
          onSettled();
        }, LATE_REPLY_CEILING_MS);
        ceiling.unref?.();
        tunnel.pending.set(id, { resolve: () => onSettled(), timer: ceiling });
      }, timeoutMs);
      tunnel.pending.set(id, {
        resolve: (reply) => {
          resolve(reply);
          onSettled?.();
        },
        timer,
      });
      const request: nodeProtocol.TunnelRequest = {
        type: 'http.request',
        id,
        method: method as any,
        path,
      };
      if (body !== undefined) request.body = body;
      if (!evidence) request.evidence = false;
      if (trace) request.trace = trace;
      socket.send(JSON.stringify(request));
    });
    return answered.then((reply) => ({ reply, requestId: id }));
  }

  /**
   * Whether any iPhone of the organisation lists the device capability (`network.capture`,
   * `network.tunnel`: what a set-up iPhone offers), in any state.
   */
  private async anyIphoneOffers(orgId: string, capability: string): Promise<boolean> {
    // Whatever their state: a set-up iPhone that is leased, cleaning or offline is waited for.
    const rows: { reportedCapabilities: string | null }[] = await this.db.device.findMany({
      where: { organizationId: orgId, platform: { equals: 'ios', mode: 'insensitive' } },
      select: { reportedCapabilities: true },
    });
    return rows.some((row) => parseCapabilities(row.reportedCapabilities)?.includes(capability));
  }

  /** Whether the device lists the capability now. */
  private async deviceOffers(deviceId: string, capability: string): Promise<boolean> {
    const row = await this.db.device.findUnique({
      where: { id: deviceId },
      select: { reportedCapabilities: true },
    });
    return parseCapabilities(row?.reportedCapabilities ?? null)?.includes(capability) === true;
  }

  /**
   * Whether Appium may install apps on the device: always, except on a simulator whose Node does
   * not list `app.install` for it (`XENON_SIMULATOR_APP_INSTALL`, docs/adr/0039).
   */
  private async appInstallsAllowed(deviceId: string): Promise<boolean> {
    const row = await this.db.device.findUnique({
      where: { id: deviceId },
      select: { deviceType: true, reportedCapabilities: true },
    });
    if (row?.deviceType !== 'simulator') return true;
    return parseCapabilities(row.reportedCapabilities)?.includes('app.install') === true;
  }

  private refuse(socket: any, status: number, message: string): void {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  }

  private async acceptTunnel(
    req: http.IncomingMessage,
    socket: any,
    head: Buffer,
    tunnelId: string,
    certificateSha256: string | null,
  ) {
    try {
      const nodeId = req.headers['x-xenon-node-id'];
      const credential = req.headers['x-xenon-node-credential'];
      if (typeof nodeId !== 'string' || typeof credential !== 'string')
        return this.refuse(socket, 401, 'Unauthorized');
      const node = await this.db.node.findUnique({ where: { id: nodeId } });
      if (!node?.credentialHash || !safeEqual(hashCredential(credential), node.credentialHash)) {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      // The certificate pinned for the Node this tunnel claims to be, not just any Node's.
      if (!certificateMatchesPin(node, certificateSha256, this.mtls)) {
        return this.refuse(socket, 401, 'Unauthorized');
      }
      const tunnel = this.tunnels.get(tunnelId);
      // A Node may only connect a tunnel the Hub asked it for.
      if (!tunnel || tunnel.nodeId !== nodeId) return this.refuse(socket, 404, 'Unknown tunnel');
      if (tunnel.socket) return this.refuse(socket, 409, 'Tunnel already connected');
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        tunnel.socket = ws;
        ws.on('message', (data) => {
          let reply: nodeProtocol.TunnelResponse;
          try {
            reply = JSON.parse(data.toString());
          } catch {
            return;
          }
          const pending = tunnel.pending.get(reply.id);
          if (reply.type !== 'http.response' || !pending) return;
          clearTimeout(pending.timer);
          tunnel.pending.delete(reply.id);
          pending.resolve({ status: reply.status, body: withoutAppPath(reply.body, tunnel.app) });
        });
        ws.on('close', () => {
          const session = [...this.active.values()].find((s) => s.tunnel === tunnel);
          if (session) void this.finish(session, 'device connection lost', 'failed');
          else this.closeTunnel(tunnel, 'device connection lost');
        });
        ws.on('error', (err) => log.warn(`Tunnel ${tunnel.id}: ${err.message}`));
        tunnel.resolveConnected();
      });
    } catch (err) {
      log.error(`Tunnel ${tunnelId} failed: ${(err as Error).message}`);
      this.refuse(socket, 500, 'Internal error');
    }
  }
}

function sessionIdOf(reply: WebDriverReply): string | null {
  if (reply.status !== 200) return null;
  try {
    const parsed = JSON.parse(reply.body);
    return parsed?.value?.sessionId ?? parsed?.sessionId ?? null;
  } catch {
    return null;
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
