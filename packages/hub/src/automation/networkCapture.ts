/**
 * Network capture for Appium sessions (docs/adr/0034): `xenon:networkCapture`, which pluginCompat
 * fills from the plugin's `xe:interceptor`, checked here before any device is leased; and the
 * mock rules of the plugin's `xenon: addMock`, checked before they reach a Node.
 */

export const CAPTURE_COMMAND = 'network.capture';
export const CAPTURE_CAPABILITY = 'network.capture';

const MAX_RULES = 100;
const MAX_HOSTS = 100;
const MAX_RULE_BYTES = 256 * 1024;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** What `automation.start` carries to the Node as `capture`. */
export interface CaptureParams {
  capture_bodies: boolean;
  buffer: number;
  include_hosts: string[];
  exclude_hosts: string[];
  mocks: Record<string, unknown>[];
  /**
   * This Hub reads the CA reason `user_ca`. Without it a Node answers `real_device`: an older
   * Hub's strict parse would drop the whole start answer on a reason it does not know.
   */
  user_ca: true;
}

function stringMap(value: unknown, where: string): string | null {
  if (value === undefined) return null;
  if (!isObject(value)) return `${where} must be an object of text values`;
  for (const [k, v] of Object.entries(value)) {
    if (typeof v !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(k)) {
      return `${where} must be header names with text values`;
    }
  }
  return null;
}

/** Why a mock rule is refused, or null when it is the plugin's shape. */
export function ruleRefusal(rule: unknown): string | null {
  if (!isObject(rule)) return 'a mock must be an object';
  if (JSON.stringify(rule).length > MAX_RULE_BYTES) return 'a mock is larger than 256 KiB';
  const match = rule.match;
  if (!isObject(match) || typeof match.url !== 'string' || !match.url || match.url.length > 2048) {
    return 'a mock needs match.url, a URL or a glob (* within a segment, ** across)';
  }
  if (
    match.method !== undefined &&
    (typeof match.method !== 'string' || match.method.length > 16)
  ) {
    return 'match.method must be an HTTP method';
  }
  if (rule.id !== undefined && (typeof rule.id !== 'string' || !rule.id || rule.id.length > 100)) {
    return 'id must be text';
  }
  const { respondWith, rewriteRequest, rewriteResponse } = rule;
  if (respondWith === undefined && rewriteRequest === undefined && rewriteResponse === undefined) {
    return 'a mock needs respondWith, rewriteRequest or rewriteResponse';
  }
  if (respondWith !== undefined) {
    if (!isObject(respondWith)) return 'respondWith must be an object';
    const s = respondWith.status;
    if (s !== undefined && (!Number.isInteger(s) || (s as number) < 100 || (s as number) > 599)) {
      return 'respondWith.status must be an HTTP status';
    }
    const d = respondWith.delayMs;
    if (d !== undefined && (!Number.isInteger(d) || (d as number) < 0 || (d as number) > 60_000)) {
      return 'respondWith.delayMs must be 0 to 60000';
    }
    const h = stringMap(respondWith.headers, 'respondWith.headers');
    if (h) return h;
  }
  if (rewriteRequest !== undefined) {
    if (!isObject(rewriteRequest)) return 'rewriteRequest must be an object';
    if (rewriteRequest.url !== undefined) return 'rewriteRequest.url is not supported';
    const h = stringMap(rewriteRequest.headers, 'rewriteRequest.headers');
    if (h) return h;
  }
  if (rewriteResponse !== undefined) {
    if (!isObject(rewriteResponse)) return 'rewriteResponse must be an object';
    const s = rewriteResponse.status;
    if (s !== undefined && (!Number.isInteger(s) || (s as number) < 100 || (s as number) > 599)) {
      return 'rewriteResponse.status must be an HTTP status';
    }
    const t = rewriteResponse.bodyTransform;
    if (t !== undefined && t !== 'jsonMerge' && t !== 'replace') {
      return 'rewriteResponse.bodyTransform must be jsonMerge or replace';
    }
    const h = stringMap(rewriteResponse.headers, 'rewriteResponse.headers');
    if (h) return h;
  }
  return null;
}

function hosts(value: unknown, name: string): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_HOSTS) {
    return `${name} must be a list of at most ${MAX_HOSTS} host patterns`;
  }
  for (const h of value) {
    if (typeof h !== 'string' || !h || h.length > 253 || !/^[A-Za-z0-9*._-]+$/.test(h)) {
      return `${name} must be host patterns (* one label, ** any)`;
    }
  }
  return value.map((h: string) => h.toLowerCase());
}

/**
 * The capture a session asked for: null when none, the Node's params, or why it is refused.
 */
export function requestedCapture(
  caps: Record<string, unknown>,
): CaptureParams | null | { refusal: string } {
  const asked = caps['xenon:networkCapture'];
  if (asked === undefined || asked === null || asked === false) return null;
  const c: Record<string, unknown> = asked === true ? {} : isObject(asked) ? asked : {};
  if (asked !== true && !isObject(asked)) {
    return { refusal: 'xenon:networkCapture must be true or an object' };
  }
  const buffer = c.bufferSize === undefined ? 1000 : Number(c.bufferSize);
  if (!Number.isInteger(buffer) || buffer < 1 || buffer > 5000) {
    return { refusal: 'xenon:networkCapture.bufferSize must be 1 to 5000' };
  }
  if (c.captureBodies !== undefined && typeof c.captureBodies !== 'boolean') {
    return { refusal: 'xenon:networkCapture.captureBodies must be true or false' };
  }
  const include = hosts(c.includeHosts, 'includeHosts');
  if (typeof include === 'string') return { refusal: include };
  const exclude = hosts(c.excludeHosts, 'excludeHosts');
  if (typeof exclude === 'string') return { refusal: exclude };
  const mocks = c.mocks === undefined ? [] : c.mocks;
  if (!Array.isArray(mocks) || mocks.length > MAX_RULES) {
    return { refusal: `xenon:networkCapture.mocks must be a list of at most ${MAX_RULES}` };
  }
  for (const rule of mocks) {
    const why = ruleRefusal(rule);
    if (why) return { refusal: `xenon:networkCapture.mocks: ${why}` };
  }
  return {
    capture_bodies: c.captureBodies !== false,
    buffer,
    include_hosts: include,
    exclude_hosts: exclude,
    mocks: mocks as Record<string, unknown>[],
    user_ca: true,
  };
}

/**
 * Why capture cannot be had with the rest of the session, or null. The platform is not a reason:
 * only a device whose Node lists `network.capture` is matched (an iPhone set up for it, ADR-0034).
 */
export function captureRefusal(caps: Record<string, unknown>): string | null {
  const platform = String(caps.platformName ?? caps['appium:platformName'] ?? '').toLowerCase();
  if (platform === 'ios' && String(caps['xenon:deviceType'] ?? '').toLowerCase() === 'simulator') {
    // No simulator lists network.capture: refused here rather than queued to time out.
    return 'Network capture is not available on iOS simulators, only on iPhones set up for it (docs/adr/0034)';
  }
  const profile = caps['xenon:networkProfile'];
  if (profile === 'Offline') {
    return 'Network capture cannot be used with the Offline network profile: the capture proxy would keep the phone online';
  }
  const airplane = caps['xenon:airplaneMode'];
  if (airplane === true || airplane === 'true') {
    return 'Network capture cannot be used with xenon:airplaneMode: the capture proxy needs the phone online';
  }
  return null;
}

/** The plugin's six capture scripts and the Node action each is. */
export const CAPTURE_SCRIPTS = {
  addMock: 'add_mock',
  removeMock: 'remove_mock',
  clearMocks: 'clear_mocks',
  getMocks: 'get_mocks',
  getRequests: 'get_requests',
  exportHar: 'export_har',
} as const;
export type CaptureScript = keyof typeof CAPTURE_SCRIPTS;

export const isCaptureScript = (kind: string): kind is CaptureScript =>
  Object.prototype.hasOwnProperty.call(CAPTURE_SCRIPTS, kind);
