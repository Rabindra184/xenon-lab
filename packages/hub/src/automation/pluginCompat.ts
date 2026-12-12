/**
 * Capabilities and execute commands of the original Xenon Appium plugin, read at `/wd/hub` so a
 * suite written for the plugin runs against the Hub unchanged (docs/adr/0027). The plugin's
 * spellings are translated to the Hub's own once, here; nothing else in the Hub knows them.
 *
 * Three outcomes for a plugin capability: translated to the Hub's own capability, ignored because
 * it changes nothing a test can observe, or refused because the Hub cannot do it yet and running
 * without it would give a result the test did not ask for (an offline test on a live network).
 */

import { coerceHealingTiers } from '../healing/tierList';

/** Secrets the plugin takes in `xe:options`. The Hub authenticates by header; these are dropped. */
const OPTION_SECRETS = ['accessKey', 'token', 'sessionToken', 'leaseToken'];
const OPTION_KEYS = ['xe:options', 'xenon:options'];

export interface PluginTranslation {
  /** The capabilities the rest of the Hub reads: secrets removed, the Hub's own names added. */
  capabilities: Record<string, unknown>;
  /** Why the session cannot run as asked; the first one answers the client. */
  refusals: string[];
  /** Plugin capabilities that were read and change nothing here, for the log. */
  ignored: string[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The plugin's switches are on for `true` and `"true"` and off for anything else. */
const switchOf = (value: unknown): boolean => value === true || value === 'true';

const camel = (snake: string) => snake.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

/**
 * A session setting in the plugin's order of preference: `xe:`, `appium:`, no prefix, then inside
 * `xe:options`; each as snake_case first, then camelCase. Undefined when the client sent none.
 */
/** The plugin's `extractTeamCap`: options first, then the flat names in its order. */
function pluginTeam(
  caps: Record<string, unknown>,
  options: Record<string, unknown>,
): string | undefined {
  const named = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const fromOptions = named(options.team) ?? named(options.teamId);
  if (fromOptions) return fromOptions;
  for (const prefix of ['xenon:', 'xe:', 'appium:', '']) {
    for (const name of ['teamId', 'team_id', 'team']) {
      const v = named(caps[`${prefix}${name}`]);
      if (v) return v;
    }
  }
  return undefined;
}

function setting(
  caps: Record<string, unknown>,
  options: Record<string, unknown>,
  names: string[],
): unknown {
  const spellings = names.flatMap((name) => [...new Set([name, camel(name)])]);
  for (const prefix of ['xe:', 'appium:', '']) {
    for (const name of spellings) {
      if (caps[`${prefix}${name}`] !== undefined) return caps[`${prefix}${name}`];
    }
  }
  for (const name of spellings) {
    if (options[name] !== undefined) return options[name];
  }
  return undefined;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;

/** A comma-separated list as the plugin writes it, or an array of strings. */
function listOf(value: unknown): string[] | null {
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : null;
  if (!items) return null;
  const out = items
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v !== '');
  return out.length ? [...new Set(out)] : null;
}

/**
 * Translate a session request's merged capabilities. Pure: the same input always reads the same.
 * A capability the Hub already has under its own name wins over the plugin's spelling of it.
 */
export function translatePluginCapabilities(requested: Record<string, unknown>): PluginTranslation {
  const caps: Record<string, unknown> = { ...requested };
  const refusals: string[] = [];
  const ignored: string[] = [];

  // `xe:options` wins over its `xenon:options` alias, field by field.
  const options: Record<string, unknown> = {};
  for (const key of [...OPTION_KEYS].reverse()) {
    if (!isObject(caps[key])) continue;
    // A field left null or undefined says nothing, so it never hides the alias's value (as the
    // plugin's xenonOptionsIn).
    for (const [field, value] of Object.entries(caps[key] as Record<string, unknown>)) {
      if (value !== undefined && value !== null) options[field] = value;
    }
  }
  // Secrets leave before anything stores, forwards or logs the capabilities.
  for (const key of OPTION_KEYS) {
    if (!isObject(caps[key])) continue;
    const kept = { ...(caps[key] as Record<string, unknown>) };
    for (const secret of OPTION_SECRETS) delete kept[secret];
    caps[key] = kept;
  }
  const add = (name: string, value: unknown) => {
    if (caps[name] === undefined && value !== undefined && value !== null) caps[name] = value;
  };

  add('xenon:build', text(setting(caps, options, ['build', 'build_name'])));
  add('xenon:name', text(setting(caps, options, ['name', 'session_name'])));

  // The plugin records unless told not to; the Hub records only when asked (ADR-0018). A client
  // that says nothing keeps the Hub's default, so only an explicit switch is translated.
  const record = setting(caps, options, ['record_video']);
  if (record !== undefined) add('xenon:record', switchOf(record));
  const failureShots = setting(caps, options, ['screenshot_on_failure']);
  if (failureShots !== undefined) add('xenon:failureScreenshots', switchOf(failureShots));
  const deviceLogs = setting(caps, options, ['save_device_logs']);
  if (deviceLogs !== undefined) add('xenon:deviceLogs', switchOf(deviceLogs));

  const debugLog = setting(caps, options, ['debug_log', 'save_debug_logs']);
  if (debugLog !== undefined) add('xenon:debugLog', switchOf(debugLog));
  const everyCommand = setting(caps, options, ['screenshot_on_every_command']);
  if (everyCommand !== undefined) add('xenon:screenshotOnEveryCommand', switchOf(everyCommand));
  // The timeline never keeps what a session types (CommandTimeline), asked or not.
  if (
    options.maskInput !== undefined ||
    caps['xe:maskInput'] !== undefined ||
    caps['xe:mask'] !== undefined
  ) {
    ignored.push('xe:maskInput (typing is never kept)');
  }
  // Self-healing (docs/adr/0031, 0047): the plugin's tiers, 1 and 2 (learnt fingerprints), 3 OCR,
  // 4 Visual AI, 5 LLM. Read as the plugin's coerceHealingTiersCap: a list of tier numbers is
  // exactly those, `[]` turns healing and learning off, and anything else that cannot be read is
  // the local tiers [1,2,3], so a list meant to keep the screen from the AI provider never sends it.
  // An options namespace that is not an object cannot say which tiers it meant: local only, as
  // the plugin's healingTiersFromCaps.
  const unreadableOptions = OPTION_KEYS.some(
    (key) => caps[key] !== undefined && caps[key] !== null && !isObject(caps[key]),
  );
  const tiers = unreadableOptions
    ? coerceHealingTiers('unreadable')
    : coerceHealingTiers(options.healingTiers);
  if (tiers) {
    add('xenon:selfHealing', tiers.length > 0);
    add('xenon:healingTiers', tiers);
  }
  // The plugin's team (`xe:options.team`, `teamId`, or the flat spellings older clients send)
  // is the Hub's `xenon:team` (docs/adr/0038): only that team counts on team pools, and a team
  // the caller is not in is refused. An options field wins, as in the plugin.
  add('xenon:team', pluginTeam(caps, options));
  if (caps['xe:isolation_profile'] !== undefined) ignored.push('xe:isolation_profile');
  if (caps['appium:deviceRetryInterval'] !== undefined) {
    ignored.push('appium:deviceRetryInterval (the queue serves a freed device at once)');
  }

  // Network profiles (docs/adr/0032): checked against the five names by the Hub's own reader,
  // which refuses any other value, as the plugin's code does.
  const profile = setting(caps, options, ['network_profile']);
  if (profile !== undefined && profile !== null) add('xenon:networkProfile', profile);
  // Network capture (docs/adr/0034): the object form, or the flat `interceptor_*` keys, which
  // carry no mocks. On unless `enabled` is false; the Hub's own reader checks every field.
  const interceptor = setting(caps, options, ['interceptor']);
  if (isObject(interceptor)) {
    if (interceptor.enabled !== false && interceptor.enabled !== 'false') {
      const capture: Record<string, unknown> = {};
      for (const [theirs, ours] of [
        ['captureBodies', 'captureBodies'],
        ['bufferSize', 'bufferSize'],
        ['mocks', 'mocks'],
        ['includeHosts', 'includeHosts'],
        ['excludeHosts', 'excludeHosts'],
      ]) {
        if (interceptor[theirs] !== undefined) capture[ours] = interceptor[theirs];
      }
      if (capture.captureBodies === 'true' || capture.captureBodies === 'false') {
        capture.captureBodies = capture.captureBodies === 'true';
      }
      add('xenon:networkCapture', capture);
    }
  } else if (switchOf(interceptor) || switchOf(setting(caps, options, ['interceptor_enabled']))) {
    const capture: Record<string, unknown> = {};
    const buffer = setting(caps, options, ['interceptor_buffer_size']);
    if (buffer !== undefined) capture.bufferSize = Number(buffer);
    const include = listOf(setting(caps, options, ['interceptor_include_hosts']));
    if (include) capture.includeHosts = include;
    const exclude = listOf(setting(caps, options, ['interceptor_exclude_hosts']));
    if (exclude) capture.excludeHosts = exclude;
    add('xenon:networkCapture', capture);
  }
  // A session on an SDK lease (ADR-0030). The token was dropped above with the other secrets: the
  // lease's creator is who may run sessions on it, so the Hub checks the caller, not the token.
  const leaseId = text(options.leaseId);
  if (options.leaseId !== undefined && !leaseId)
    refusals.push('xe:options.leaseId must be a lease id');
  add('xenon:lease', leaseId);
  const member = options.leaseMember;
  if (member !== undefined && member !== null) add('xenon:leaseMember', member);

  // Device choice, in the Hub's selectors (device/selection.ts, docs/adr/0020).
  const tags = listOf(caps['appium:tags']);
  if (tags) add('xenon:tags', tags);
  const udids = listOf(caps['appium:udids']);
  if (udids) add('xenon:udids', udids);
  // Checked for shape by device/selection.ts, which refuses what is not a version.
  for (const [theirs, ours] of [
    ['appium:minSDK', 'xenon:minVersion'],
    ['appium:maxSDK', 'xenon:maxVersion'],
  ]) {
    const value = caps[theirs];
    if (typeof value === 'string' || typeof value === 'number') add(ours, String(value).trim());
  }
  add('xenon:nodeHost', text(caps['appium:filterByHost']));
  // As in the plugin, the iPad wins when a session sets both.
  if (switchOf(caps['appium:iPadOnly'])) add('xenon:deviceClass', 'tablet');
  else if (switchOf(caps['appium:iPhoneOnly'])) add('xenon:deviceClass', 'phone');
  // As in the plugin, an iOS app named by a simulator build (`.app`, or `.zip` of one) asks for a
  // simulator and an `.ipa` for a real iPhone (docs/adr/0039). Android apps say nothing: an APK
  // runs on emulators and phones alike.
  const app = text(caps['appium:app']);
  if (app && String(caps.platformName ?? '').toLowerCase() === 'ios') {
    const path = app.split(/[?#]/)[0].toLowerCase();
    if (path.endsWith('.app') || path.endsWith('.zip')) add('xenon:deviceType', 'simulator');
    else if (path.endsWith('.ipa')) add('xenon:deviceType', 'real');
  }
  const wait = Number(caps['appium:deviceAvailabilityTimeout']);
  if (Number.isFinite(wait) && wait > 0) add('xenon:queueTimeoutMs', Math.trunc(wait));

  return { capabilities: caps, refusals, ignored };
}

/**
 * Whether the session's capabilities make Appium install an app at its start: `app` or
 * `otherApps` (docs/adr/0039: refused on a simulator whose Node did not opt in). Every spelling
 * Appium reads counts: with or without the `appium:` prefix (Appium adds it to a bare
 * non-standard name), at the top level or inside `appium:options` (which Appium lifts to the top
 * level), so none of them reaches Appium unchecked.
 */
export function asksAppInstall(caps: Record<string, unknown>): boolean {
  const names = ['app', 'otherApps', 'appium:app', 'appium:otherApps'];
  const asks = (source: unknown): boolean =>
    !!source &&
    typeof source === 'object' &&
    !Array.isArray(source) &&
    names.some((key) => {
      const value = (source as Record<string, unknown>)[key];
      return value !== undefined && value !== null && value !== '' && value !== false;
    });
  return asks(caps) || asks(caps['appium:options']) || asks(caps['options']);
}

/**
 * Appium's `mobile:` scripts that only an Android emulator answers (ADR-0055): they go through
 * the emulator's console (`adb emu`) or its virtual camera. On a real phone Appium answers them
 * with "The emulator ... was unexpectedly disconnected", which reads like a lab fault, so the Hub
 * refuses them first. Names as appium-uiautomator2-driver 6.4.1 lists them. iOS needs no list:
 * XCUITest refuses its simulator-only scripts on an iPhone with a message that says so.
 */
const EMULATOR_ONLY_SCRIPTS = new Set(
  [
    'fingerprint',
    'injectEmulatorCameraImage',
    'sendSms',
    'gsmCall',
    'gsmSignal',
    'gsmVoice',
    'powerAc',
    'powerCapacity',
    'networkSpeed',
    'sensorSet',
    'execEmuConsoleCommand',
  ].map((name) => name.toLowerCase()),
);

/**
 * The `mobile:` script a command runs, if it is one that only an Android emulator answers and
 * the device is a real Android phone; else null.
 */
export function emulatorOnlyScript(
  device: { platform?: string | null; deviceType?: string | null },
  method: string,
  rest: string,
  body: string | undefined,
): string | null {
  if ((device.platform ?? '').toLowerCase() !== 'android') return null;
  if ((device.deviceType ?? 'real') !== 'real') return null;
  if (method !== 'POST' || (rest !== '/execute/sync' && rest !== '/execute/async')) return null;
  let script: unknown;
  try {
    script = JSON.parse(body ?? '{}')?.script;
  } catch {
    return null;
  }
  if (typeof script !== 'string') return null;
  const name = /^\s*mobile\s*:\s*([A-Za-z]+)\s*$/.exec(script)?.[1];
  return name && EMULATOR_ONLY_SCRIPTS.has(name.toLowerCase()) ? `mobile: ${name}` : null;
}

/**
 * Whether a WebDriver command installs an app: the `mobile: installApp` script (sync or async)
 * or Appium's own install route.
 */
export function installsApp(method: string, rest: string, body: string | undefined): boolean {
  if (method !== 'POST') return false;
  if (rest === '/appium/device/install_app') return true;
  if (rest !== '/execute/sync' && rest !== '/execute/async') return false;
  try {
    const script = JSON.parse(body ?? '{}')?.script;
    return typeof script === 'string' && /^\s*mobile\s*:\s*installapp\s*$/i.test(script);
  } catch {
    return false;
  }
}

/**
 * Every execute command the Hub answers itself, under `xenon:` or `xe:`. One list: `/wd/hub`
 * and the MCP tool (`mcp/tools.ts`) both read it, so neither answers a name the other does not.
 */
export const XENON_SCRIPT_KINDS = [
  'step',
  'bookmark',
  'status',
  'setSessionStatus',
  'setSessionName',
  'addTag',
  'debug',
  'captureEvidence',
  'setNetworkProfile',
  'getNetworkProfile',
  // Xenon's own: airplane mode on an Android device (docs/adr/0032).
  'setAirplaneMode',
  'addMock',
  'removeMock',
  'clearMocks',
  'getMocks',
  'getRequests',
  'exportHar',
  // The plugin's OCR and AI vision commands (ADR-0041).
  'smartTap',
  'omniClick',
  'visualTap',
  'uiInventory',
  'uiScanExport',
  'analyzeScreen',
  'omniScan',
  'assertVisualState',
  // Xenon's own: record from now, or stop (docs/adr/0048). The plugin had no scripts for it.
  'startRecording',
  'stopRecording',
  // Xenon's own: CPU and memory limits checked while the test runs (docs/adr/0035).
  'assertPerformance',
  // The plugin's implicit wait (catalogue AUT-013, automation/autowait.ts).
  'setAutowaitProperties',
  'getAutowaitProperties',
  // Xenon's own: a test's start and end inside a session, so one session can serve many tests
  // (docs/superpowers/specs/2026-12-06-test-case-results-design.md). The plugin names no test or
  // suite: only the session (`setSessionName`).
  'startTest',
  'endTest',
] as const;

export type XenonScriptKind = (typeof XENON_SCRIPT_KINDS)[number];

const SCRIPT = new RegExp(`^\\s*(?:xenon|xe):\\s*(${XENON_SCRIPT_KINDS.join('|')})\\s*$`);

/**
 * The appium-wait-plugin's names for the autowait commands, which the Xenon plugin also answered.
 * Only these two: any other `plugin:` script is not the Hub's and goes to Appium as before.
 */
const WAIT_PLUGIN_SCRIPT = /^\s*plugin\s*:\s*(setWaitPluginProperties|getWaitPluginProperties)\s*$/;
const WAIT_PLUGIN_KINDS: Record<string, XenonScriptKind> = {
  setWaitPluginProperties: 'setAutowaitProperties',
  getWaitPluginProperties: 'getAutowaitProperties',
};

/** The Hub's own command a script string names, alone after its prefix; null for any other. */
export function xenonScriptKind(script: unknown): XenonScriptKind | null {
  const match = typeof script === 'string' ? SCRIPT.exec(script) : null;
  return match ? (match[1] as XenonScriptKind) : null;
}

/** The plugin's vision scripts (ADR-0041), answered by `vision/VisionCommands.ts`. */
export const VISION_SCRIPT_KINDS = [
  'smartTap',
  'omniClick',
  'visualTap',
  'uiInventory',
  'uiScanExport',
  'analyzeScreen',
  'omniScan',
  'assertVisualState',
] as const satisfies readonly XenonScriptKind[];
export type VisionScriptKind = (typeof VISION_SCRIPT_KINDS)[number];

export function isVisionScript(kind: XenonScriptKind): kind is VisionScriptKind {
  return (VISION_SCRIPT_KINDS as readonly string[]).includes(kind);
}

export type VisionRoute = VisionScriptKind | 'testLocator' | 'verifyLocator';

/**
 * The plugin's own session routes for the vision commands, by session-relative path. The
 * plugin's versions never receive their body (ADR-0041); here they run the scripts' handlers.
 */
const VISION_ROUTES: Record<string, { method: 'GET' | 'POST'; kind: VisionRoute }> = {
  '/xenon/smart-tap': { method: 'POST', kind: 'smartTap' },
  '/xenon/omni-click': { method: 'POST', kind: 'omniClick' },
  '/xenon/ui-inventory': { method: 'POST', kind: 'uiInventory' },
  '/xenon/ui-scan-export': { method: 'POST', kind: 'uiScanExport' },
  '/plugin/ai-appium-lens/aiClick': { method: 'POST', kind: 'smartTap' },
  '/plugin/ai-appium-lens/fetchUIElementsMetadataJson': { method: 'POST', kind: 'uiInventory' },
  '/xenon/analyze': { method: 'POST', kind: 'analyzeScreen' },
  '/xenon/assert': { method: 'POST', kind: 'assertVisualState' },
  '/xenon/omni-scan': { method: 'GET', kind: 'omniScan' },
  '/xenon/test-locator': { method: 'POST', kind: 'testLocator' },
  '/xenon/verify-locator': { method: 'POST', kind: 'verifyLocator' },
};

/** The vision handler a plugin route names, or null. */
export function visionRoute(method: string, rest: string): VisionRoute | null {
  const route = VISION_ROUTES[rest];
  return route && route.method === method ? route.kind : null;
}

/**
 * An execute-script the Hub answers itself: its own `xenon: step` and `xenon: status`, the
 * plugin's session-detail commands, and the appium-wait-plugin's two `plugin:` autowait names.
 * Null for anything else, which goes to Appium.
 */
export function xenonScript(
  body: string | undefined,
): { kind: XenonScriptKind; args: unknown[]; waitPlugin?: true } | null {
  if (!body) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  const alias = typeof parsed?.script === 'string' ? WAIT_PLUGIN_SCRIPT.exec(parsed.script) : null;
  const kind = alias ? WAIT_PLUGIN_KINDS[alias[1]] : xenonScriptKind(parsed?.script);
  if (!kind) return null;
  const args = Array.isArray(parsed.args) ? parsed.args : [];
  // The appium-wait-plugin waits whenever it is loaded: its set turns autowait on (AutomationService).
  return alias ? { kind, args, waitPlugin: true } : { kind, args };
}

/**
 * The verdict of the plugin's `setSessionStatus`: `{ status, reason }` or the two as separate
 * arguments; `passed`, `success` or `failed` in any case. Null for any other status.
 */
export function pluginVerdict(
  args: unknown[],
): { result: 'success' | 'failed'; reason: string | null } | null {
  const first = args[0];
  const status = isObject(first) ? first.status : first;
  const reason = isObject(first) ? first.reason : args[1];
  const word = typeof status === 'string' ? status.trim().toLowerCase() : '';
  if (word !== 'passed' && word !== 'success' && word !== 'failed') return null;
  return { result: word === 'failed' ? 'failed' : 'success', reason: text(reason) };
}

/** The levels a test's own log line (`xenon: debug`) may carry, quietest first. */
export const DEBUG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
export type DebugLevel = (typeof DEBUG_LEVELS)[number];

/**
 * The level of a `xenon: debug` line: `{ message, level }`. None given is null (a line from
 * before levels, or a test that names none); `warning` is `warn`; any other word is refused
 * (`undefined`), never guessed.
 */
export function debugLevel(args: unknown[]): DebugLevel | null | undefined {
  const first = args[0];
  const raw = isObject(first) ? first.level : undefined;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return undefined;
  const word = raw.trim().toLowerCase();
  if (word === '') return null;
  if (word === 'warning') return 'warn';
  return (DEBUG_LEVELS as readonly string[]).includes(word) ? (word as DebugLevel) : undefined;
}

/** A command's one string, given bare or as `{ <field> }`. */
export function pluginText(args: unknown[], field: string): string | null {
  const first = args[0];
  return text(isObject(first) ? first[field] : first);
}
