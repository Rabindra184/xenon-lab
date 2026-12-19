import { promises as fsp, statSync } from 'fs';
import path from 'path';
import {
  UsageError,
  parseCapability,
  parseDuration,
  parseInteger,
  type FlagKind,
  type ParsedArgs,
} from './args';
import { ciBuildInfoChecked } from './ciEnv';
import { ApiError, downloadFile, fingerprint, putFile, type HubClient } from './client';
import { UNPRINTABLE, bytes, clean, fields, json, span, table, type Io } from './output';

/** What the process exits with. Scripts branch on these, so they are part of the contract. */
export const EXIT = {
  ok: 0,
  /** The Hub refused, the session failed, or the Hub could not be reached. */
  failed: 1,
  /** Bad arguments or configuration; nothing was sent. */
  usage: 2,
  /** The key was refused (401) or lacks the permission (403). */
  auth: 3,
  /** No device in the time allowed. */
  timeout: 4,
  /** Stopped by Ctrl-C (SIGINT) or SIGTERM: the shell's 128 + signal number. */
  sigint: 130,
  sigterm: 143,
} as const;

/** Thrown when a wait is stopped by a signal; `run` turns it into the matching exit code. */
export class Interrupted extends Error {
  constructor(readonly signal: 'SIGINT' | 'SIGTERM') {
    super(`interrupted by ${signal}`);
    this.name = 'Interrupted';
  }
  get exitCode(): number {
    return this.signal === 'SIGTERM' ? EXIT.sigterm : EXIT.sigint;
  }
}

export interface Context {
  client: HubClient;
  args: ParsedArgs;
  io: Io;
  json: boolean;
  env: Record<string, string | undefined>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Aborted, with the signal's name as its reason, when the process is asked to stop. */
  signal?: AbortSignal;
}

/**
 * How many waits that act on a signal are running. With none, `cli.ts` exits at once on Ctrl-C,
 * as any command did before; with one, it leaves the wait to cancel its request first.
 */
export const signalAware = { waits: 0 };

function interruption(ctx: Context): Interrupted | null {
  if (!ctx.signal?.aborted) return null;
  return new Interrupted(ctx.signal.reason === 'SIGTERM' ? 'SIGTERM' : 'SIGINT');
}

export interface Command {
  /** One or two words, e.g. `sessions start`. */
  name: string;
  /** Positionals and options, as shown in help. */
  synopsis: string;
  summary: string;
  flags: Record<string, FlagKind>;
  run(ctx: Context): Promise<number>;
}

/** How long a session's call may be held open by the Hub (its own limit). */
const MAX_SERVER_WAIT_MS = 120_000;
const POLL_MS = 2_000;
/** Polls in a row that may fail (Hub restarting, a proxy's 502) before a wait gives up. */
const MAX_POLL_FAILURES = 5;

function positional(ctx: Context, index: number, what: string): string {
  const value = ctx.args.positionals[index];
  if (!value) throw new UsageError(`missing ${what}`);
  if (ctx.args.positionals.length > index + 1) {
    throw new UsageError(`unexpected argument ${ctx.args.positionals[index + 1]}`);
  }
  return value;
}

function noPositionals(ctx: Context): void {
  if (ctx.args.positionals.length > 0) {
    throw new UsageError(`unexpected argument ${ctx.args.positionals[0]}`);
  }
}

function emit(ctx: Context, value: unknown, human: () => string): void {
  ctx.io.out(ctx.json ? json(value) : human());
}

// ── identity ────────────────────────────────────────────────────────────────────────────────

const whoami: Command = {
  name: 'whoami',
  synopsis: '',
  summary: 'Show who the key is, its organisation and role',
  flags: {},
  async run(ctx) {
    noPositionals(ctx);
    const { body } = await ctx.client.call('getMe');
    // A cookie session's CSRF token has no business in a terminal; a key never gets one.
    const { csrfToken: _csrfToken, ...me } = body ?? {};
    emit(ctx, me, () =>
      fields([
        ['Actor', `${clean(me.actor?.type)} ${clean(me.actor?.id)}`],
        ['Email', me.email],
        ['Organisation', `${clean(me.organization?.name)} (${clean(me.organization?.id)})`],
        ['Role', me.role],
        ['Permissions', Array.isArray(me.permissions) ? me.permissions.join(', ') : null],
      ]),
    );
    return EXIT.ok;
  },
};

// ── devices and Nodes ───────────────────────────────────────────────────────────────────────

function heldBy(d: any): string {
  if (d.sessionId) return `session ${d.sessionId}`;
  if (d.reservedBy) return `reserved by ${d.reservedBy}`;
  return '-';
}

const devicesList: Command = {
  name: 'devices list',
  synopsis: '[--platform android|ios] [--available]',
  summary: 'List devices and who holds them',
  flags: { platform: 'string', available: 'boolean' },
  async run(ctx) {
    noPositionals(ctx);
    const platform = ctx.args.strings.platform?.toLowerCase();
    if (platform !== undefined && platform !== 'android' && platform !== 'ios') {
      throw new UsageError('--platform must be android or ios');
    }
    const { body } = await ctx.client.call('listDevices');
    let devices: any[] = Array.isArray(body) ? body : [];
    if (platform) devices = devices.filter((d) => String(d.platform).toLowerCase() === platform);
    if (ctx.args.booleans.available) {
      devices = devices.filter(
        (d) => d.connectionState === 'CONNECTED' && d.state === 'AVAILABLE' && !d.identityConflict,
      );
    }
    emit(ctx, devices, () =>
      table(
        ['UDID', 'NAME', 'PLATFORM', 'OS', 'STATE', 'CONNECTION', 'NODE', 'HELD BY'],
        devices.map((d) => [
          d.udid,
          d.name,
          d.platform,
          d.osVersion,
          d.state,
          d.connectionState,
          d.nodeName ?? d.nodeId,
          heldBy(d),
        ]),
        'No devices.',
      ),
    );
    return EXIT.ok;
  },
};

const nodesList: Command = {
  name: 'nodes list',
  synopsis: '',
  summary: 'List Nodes and their status',
  flags: {},
  async run(ctx) {
    noPositionals(ctx);
    const { body } = await ctx.client.call('listNodes');
    const nodes: any[] = Array.isArray(body) ? body : [];
    emit(ctx, nodes, () =>
      table(
        ['NAME', 'STATUS', 'HOST', 'PLATFORM', 'VERSION', 'DEVICES', 'BUSY', 'LAST HEARTBEAT'],
        nodes.map((n) => [
          n.name,
          n.status,
          n.host,
          n.hostPlatform,
          n.agentVersion,
          n.deviceCount,
          n.devicesBusy,
          n.lastHeartbeatAt,
        ]),
        'No Nodes.',
      ),
    );
    return EXIT.ok;
  },
};

// ── reservations ────────────────────────────────────────────────────────────────────────────

const devicesReserve: Command = {
  name: 'devices reserve',
  synopsis: '<udid> --for <2h> [--reason <text>]',
  summary: 'Reserve a device for yourself, or extend your reservation',
  flags: { for: 'string', reason: 'string' },
  async run(ctx) {
    const udid = positional(ctx, 0, 'the device udid');
    if (!ctx.args.strings.for) throw new UsageError('--for <length> is required, e.g. --for 2h');
    const duration = parseDuration(ctx.args.strings.for, '--for');
    const { body } = await ctx.client.call('reserveDevice', {
      path: { udid },
      body: { duration, ...(ctx.args.strings.reason && { reason: ctx.args.strings.reason }) },
    });
    const r = body?.reservation ?? {};
    emit(ctx, r, () => `Reserved ${clean(r.udid ?? udid)} until ${clean(r.expiresAt)}\n`);
    return EXIT.ok;
  },
};

const devicesRelease: Command = {
  name: 'devices release',
  synopsis: '<udid>',
  summary: 'Release a reservation',
  flags: {},
  async run(ctx) {
    const udid = positional(ctx, 0, 'the device udid');
    await ctx.client.call('releaseDevice', { path: { udid } });
    emit(ctx, { udid, released: true }, () => `Released ${clean(udid)}\n`);
    return EXIT.ok;
  },
};

const reservationsList: Command = {
  name: 'reservations list',
  synopsis: '',
  summary: 'List active reservations',
  flags: {},
  async run(ctx) {
    noPositionals(ctx);
    const { body } = await ctx.client.call('listReservations');
    const rows: any[] = Array.isArray(body?.reservations) ? body.reservations : [];
    emit(ctx, rows, () =>
      table(
        ['UDID', 'NAME', 'PLATFORM', 'RESERVED BY', 'LEFT', 'REASON'],
        rows.map((r) => [
          r.udid,
          r.name,
          r.platform,
          r.reservedBy,
          span(Number(r.remainingMs)),
          r.reservationReason,
        ]),
        'No reservations.',
      ),
    );
    return EXIT.ok;
  },
};

// ── sessions ────────────────────────────────────────────────────────────────────────────────

function outcomeText(o: any): string {
  if (o?.status === 'ALLOCATED') {
    const d = o.device ?? {};
    return fields([
      ['Session', o.sessionId],
      ['Status', o.status],
      ['Device', `${clean(d.udid)} (${clean(d.platform)} ${clean(d.sdk)})`],
      ['Lease until', o.expiresAt],
      ...(o.recording
        ? ([['Recording', o.recording.reason ?? o.recording.state]] as [string, unknown][])
        : []),
    ]);
  }
  if (o?.status === 'QUEUED') {
    return fields([
      ['Session', o.sessionId],
      ['Status', o.status],
      ['Ahead of it', o.position],
      ['Gives up at', o.deadlineAt],
    ]);
  }
  return fields([
    ['Session', o?.sessionId],
    ['Status', o?.status],
    ['Reason', o?.reason],
  ]);
}

/** The exit code of a command whose point is to end up holding a device. */
function outcomeExit(o: any, waited: boolean): number {
  if (o?.status === 'ALLOCATED') return EXIT.ok;
  if (o?.status === 'QUEUED') return waited ? EXIT.timeout : EXIT.ok;
  if (o?.status === 'TIMED_OUT') return EXIT.timeout;
  return EXIT.failed;
}

/**
 * Polls a queued session until it is no longer queued or `deadline` passes. A wait lasts
 * minutes, so a poll that fails because the Hub could not be reached or answered 5xx is tried
 * again; anything the Hub actually said (404, 401) ends the wait at once.
 */
async function follow(ctx: Context, sessionId: string, deadline: number): Promise<any> {
  signalAware.waits += 1;
  try {
    return await following(ctx, sessionId, deadline);
  } finally {
    signalAware.waits -= 1;
  }
}

async function following(ctx: Context, sessionId: string, deadline: number): Promise<any> {
  let failures = 0;
  for (;;) {
    const stopped = interruption(ctx);
    if (stopped) throw stopped;
    let body: any;
    try {
      ({ body } = await ctx.client.call('getSession', { path: { sessionId } }));
      failures = 0;
    } catch (err) {
      const transient = err instanceof ApiError && (err.status === 0 || err.status >= 500);
      if (!transient || ++failures >= MAX_POLL_FAILURES) throw err;
      // A retry must not run past the deadline the caller asked for.
      const left = deadline - ctx.now();
      if (left <= 0) throw err;
      await ctx.sleep(Math.min(POLL_MS, left));
      continue;
    }
    if (body?.status !== 'QUEUED') return body;
    const left = deadline - ctx.now();
    if (left <= 0) return body;
    await ctx.sleep(Math.min(POLL_MS, left));
    const afterSleep = interruption(ctx);
    if (afterSleep) throw afterSleep;
  }
}

/**
 * Lets a signal end a call the Hub holds open (the first `createSession` with --wait lasts up to
 * two minutes). The request's id is not known yet, so nothing can be cancelled by it.
 */
function stoppable<T>(ctx: Context, call: Promise<T>): Promise<T> {
  const signal = ctx.signal;
  if (!signal) return call;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      ctx.io.err('xenon: stopped before the Hub answered; the request may still be queued\n');
      reject(interruption(ctx));
    };
    if (signal.aborted) return onAbort();
    signalAware.waits += 1;
    signal.addEventListener('abort', onAbort, { once: true });
    call.then(resolve, reject).finally(() => {
      signalAware.waits -= 1;
      signal.removeEventListener('abort', onAbort);
    });
  });
}

/**
 * Ends a request that is still queued so no device is granted to nobody. One granted in the race
 * is ended too (nobody is waiting for it). One that settled meanwhile (timed out, failed) answers
 * 404: its state now is returned, to be reported as the outcome. Null: ended.
 */
async function cancelQueued(ctx: Context, sessionId: string): Promise<any | null> {
  try {
    await ctx.client.call('endSession', { path: { sessionId } });
    return null;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 409)) {
      return (await ctx.client.call('getSession', { path: { sessionId } })).body;
    }
    throw err;
  }
}

/** Ctrl-C or SIGTERM during a wait: cancel the request, say so, and report a grant that won the race. */
async function abandon(ctx: Context, sessionId: string, stopped: Interrupted): Promise<number> {
  try {
    const raced = await cancelQueued(ctx, sessionId);
    if (raced) {
      emit(ctx, raced, () => outcomeText(raced));
      ctx.io.err(`xenon: ${stopped.signal}: the request was already ${raced.status}\n`);
    } else {
      ctx.io.err(`xenon: ${stopped.signal}: the queued request was cancelled\n`);
    }
  } catch (err) {
    ctx.io.err(
      `xenon: ${stopped.signal}: could not cancel the queued request ${sessionId}: ${clean((err as Error).message)}\n`,
    );
  }
  return stopped.exitCode;
}

async function readCapabilities(ctx: Context): Promise<Record<string, unknown>> {
  let capabilities: Record<string, unknown> = {};
  const file = ctx.args.strings.caps;
  if (file) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
    } catch {
      throw new UsageError(`--caps ${file} is not a readable JSON file`);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new UsageError(`--caps ${file} must hold a JSON object of capabilities`);
    }
    capabilities = { ...(parsed as Record<string, unknown>) };
  }
  const { platform, 'os-version': osVersion } = ctx.args.strings;
  if (platform) capabilities.platformName = platform;
  if (osVersion) capabilities['appium:platformVersion'] = osVersion;
  if (ctx.args.lists.udid?.length) capabilities['xenon:udids'] = ctx.args.lists.udid;
  if (ctx.args.booleans.record) capabilities['xenon:record'] = true;
  for (const entry of ctx.args.lists.cap ?? []) {
    const [key, value] = parseCapability(entry);
    capabilities[key] = value;
  }
  return capabilities;
}

const sessionsStart: Command = {
  name: 'sessions start',
  synopsis:
    '[--platform <name>] [--os-version <v>] [--udid <udid>]... [--cap key=value]... ' +
    '[--caps <file.json>] [--record] [--ttl <10m>] [--queue-timeout <5m>] [--priority <n>] ' +
    '[--wait <5m>]',
  summary: 'Ask for a device; with --wait, stay until it is granted',
  flags: {
    platform: 'string',
    'os-version': 'string',
    udid: 'list',
    cap: 'list',
    caps: 'string',
    record: 'boolean',
    ttl: 'string',
    'queue-timeout': 'string',
    priority: 'string',
    wait: 'string',
  },
  async run(ctx) {
    noPositionals(ctx);
    const s = ctx.args.strings;
    const capabilities = await readCapabilities(ctx);
    const waitMs = s.wait === undefined ? undefined : parseDuration(s.wait, '--wait');
    const body: Record<string, unknown> = { capabilities };
    if (s.ttl !== undefined) body.ttlMs = parseDuration(s.ttl, '--ttl');
    if (s['queue-timeout'] !== undefined) {
      body.queueTimeoutMs = parseDuration(s['queue-timeout'], '--queue-timeout');
    }
    if (s.priority !== undefined) {
      body.priority = parseInteger(s.priority, '--priority', Number.MIN_SAFE_INTEGER);
    }
    const started = ctx.now();
    const serverWait = waitMs === undefined ? undefined : Math.min(waitMs, MAX_SERVER_WAIT_MS);
    if (serverWait !== undefined) body.waitMs = serverWait;
    // 408 (gave up in the queue) and 503 (the grant failed) carry an outcome like any other.
    let { body: outcome } = await stoppable(
      ctx,
      ctx.client.call('createSession', {
        body,
        accept: [408, 503],
        timeoutMs: (serverWait ?? 0) + 60_000,
      }),
    );
    if (waitMs !== undefined && outcome?.status === 'QUEUED') {
      const queuedId: string = outcome.sessionId;
      try {
        outcome = await follow(ctx, queuedId, started + waitMs);
      } catch (err) {
        if (err instanceof Interrupted) return abandon(ctx, queuedId, err);
        // Giving up on the wait must not leave a request queued for nobody.
        await ctx.client.call('endSession', { path: { sessionId: queuedId } }).catch(() => {});
        throw err;
      }
      if (outcome?.status === 'QUEUED') {
        // Nobody is waiting for it any more: a device granted later would sit unused until its
        // lease ran out.
        const raced = await cancelQueued(ctx, outcome.sessionId);
        if (raced) {
          // Settled between the last poll and the cancel: that is the outcome.
          emit(ctx, raced, () => outcomeText(raced));
          return outcomeExit(raced, true);
        }
        ctx.io.err(`xenon: no device within ${s.wait}; the queued request was cancelled\n`);
        // What it is now, not the QUEUED it was a moment ago.
        let settled: any;
        try {
          ({ body: settled } = await ctx.client.call('getSession', {
            path: { sessionId: outcome.sessionId },
          }));
        } catch (err) {
          ctx.io.err(
            `xenon: could not read the cancelled request: ${clean((err as Error).message)}\n`,
          );
          return EXIT.timeout;
        }
        emit(ctx, settled, () => outcomeText(settled));
        return EXIT.timeout;
      }
    }
    emit(ctx, outcome, () => outcomeText(outcome));
    return outcomeExit(outcome, false);
  },
};

const sessionsWait: Command = {
  name: 'sessions wait',
  synopsis: '<sessionId> [--timeout <10m>]',
  summary: 'Wait for a queued session to get its device',
  flags: { timeout: 'string' },
  async run(ctx) {
    const sessionId = positional(ctx, 0, 'the session id');
    const timeout = parseDuration(ctx.args.strings.timeout ?? '10m', '--timeout');
    let outcome: any;
    try {
      outcome = await follow(ctx, sessionId, ctx.now() + timeout);
    } catch (err) {
      // Stopping the wait gives up the request, as `sessions start --wait` does.
      if (err instanceof Interrupted) return abandon(ctx, sessionId, err);
      throw err;
    }
    emit(ctx, outcome, () => outcomeText(outcome));
    return outcomeExit(outcome, true);
  },
};

const sessionsGet: Command = {
  name: 'sessions get',
  synopsis: '<sessionId>',
  summary: 'Read where a session stands',
  flags: {},
  async run(ctx) {
    const sessionId = positional(ctx, 0, 'the session id');
    const { body } = await ctx.client.call('getSession', { path: { sessionId } });
    emit(ctx, body, () => outcomeText(body));
    return EXIT.ok;
  },
};

const sessionsList: Command = {
  name: 'sessions list',
  synopsis: '[--status passed|failed|running|other] [--build <name>] [--limit <n>]',
  summary: 'List past and running sessions, newest first',
  flags: { status: 'string', build: 'string', limit: 'string' },
  async run(ctx) {
    noPositionals(ctx);
    const s = ctx.args.strings;
    if (s.status && !['passed', 'failed', 'running', 'other'].includes(s.status)) {
      throw new UsageError('--status must be passed, failed, running or other');
    }
    const { body } = await ctx.client.call('listSessions', {
      query: {
        status: s.status,
        build: s.build,
        limit: s.limit === undefined ? undefined : parseInteger(s.limit, '--limit', 1),
      },
    });
    const rows: any[] = Array.isArray(body?.sessions) ? body.sessions : [];
    emit(ctx, body, () =>
      table(
        ['SESSION', 'STATUS', 'STARTED', 'DEVICE', 'BUILD', 'NAME', 'FAILURE'],
        rows.map((r) => [
          r.id,
          r.status,
          r.startedAt,
          r.device?.udid,
          r.build,
          r.name,
          r.failureCategory ?? r.failureReason,
        ]),
        'No sessions.',
      ),
    );
    return EXIT.ok;
  },
};

const sessionsRenew: Command = {
  name: 'sessions renew',
  synopsis: '<sessionId> [--ttl <10m>]',
  summary: "Extend a session's lease",
  flags: { ttl: 'string' },
  async run(ctx) {
    const sessionId = positional(ctx, 0, 'the session id');
    const ttl = ctx.args.strings.ttl;
    const { body } = await ctx.client.call('renewSession', {
      path: { sessionId },
      body: ttl === undefined ? {} : { ttlMs: parseDuration(ttl, '--ttl') },
    });
    emit(ctx, body, () => `Session ${clean(sessionId)} leased until ${clean(body?.expiresAt)}\n`);
    return EXIT.ok;
  },
};

const sessionsEnd: Command = {
  name: 'sessions end',
  synopsis: '<sessionId> [--failed] [--reason <text>]',
  summary: 'End a session or cancel a queued request',
  flags: { failed: 'boolean', reason: 'string' },
  async run(ctx) {
    const sessionId = positional(ctx, 0, 'the session id');
    const failed = ctx.args.booleans.failed === true;
    await ctx.client.call('endSession', {
      path: { sessionId },
      query: { result: failed ? 'failed' : undefined, reason: ctx.args.strings.reason },
    });
    emit(
      ctx,
      { sessionId, ended: true, result: failed ? 'failed' : 'success' },
      () => `Ended ${clean(sessionId)}${failed ? ' as failed' : ''}\n`,
    );
    return EXIT.ok;
  },
};

const isFailedCommand = (c: any) =>
  Boolean(c?.error) || (typeof c?.status === 'number' && c.status >= 400);

const sessionsCommands: Command = {
  name: 'sessions commands',
  synopsis: '<sessionId> [--after <seq>] [--limit <n>] [--all] [--failed]',
  summary: "Read a session's command timeline",
  flags: { after: 'string', limit: 'string', all: 'boolean', failed: 'boolean' },
  async run(ctx) {
    const sessionId = positional(ctx, 0, 'the session id');
    const s = ctx.args.strings;
    let after = s.after === undefined ? undefined : parseInteger(s.after, '--after', -1);
    const limit = s.limit === undefined ? undefined : parseInteger(s.limit, '--limit', 1);
    let items: any[] = [];
    let next: number | null = null;
    for (;;) {
      const { body } = await ctx.client.call('listSessionCommands', {
        path: { sessionId },
        query: { after, limit },
      });
      items = items.concat(Array.isArray(body?.items) ? body.items : []);
      next = typeof body?.next === 'number' ? body.next : null;
      if (!ctx.args.booleans.all || next === null) break;
      after = next;
    }
    if (ctx.args.booleans.failed) items = items.filter(isFailedCommand);
    emit(ctx, { sessionId, items, next }, () => {
      const text = table(
        ['SEQ', 'AT', 'MS', 'KIND', 'STATUS', 'NAME', 'ERROR'],
        items.map((c) => [c.seq, c.at, c.durationMs, c.kind, c.status, c.name, c.error]),
        'No commands.',
      );
      return next === null ? text : `${text}More: pass --after ${next}, or --all\n`;
    });
    return EXIT.ok;
  },
};

const sessionsFailure: Command = {
  name: 'sessions failure',
  synopsis: '<sessionId>',
  summary: 'Read why a session failed',
  flags: {},
  async run(ctx) {
    const sessionId = positional(ctx, 0, 'the session id');
    const { body } = await ctx.client.call('getSessionFailure', { path: { sessionId } });
    emit(ctx, body, () =>
      fields([
        ['Session', body?.sessionId],
        ['Status', body?.status],
        ['Reason', body?.reason],
        ['Category', body?.category],
        [
          'Likely cause',
          body?.analysis ?? (body?.diagnosis === 'off' ? 'diagnosis is off on this Hub' : null),
        ],
      ]),
    );
    return EXIT.ok;
  },
};

// ── apps ────────────────────────────────────────────────────────────────────────────────────

const appText = (a: any) =>
  fields([
    ['App', a?.id],
    ['Package', a?.packageId],
    ['Platform', a?.platform],
    ['Target', a?.buildTarget],
    ['Version', a?.buildNumber ? `${clean(a.version)} (${clean(a.buildNumber)})` : a?.version],
    ['File', a?.name],
    ['Size', bytes(a?.sizeBytes)],
  ]);

const appsList: Command = {
  name: 'apps list',
  synopsis: '[--platform android|ios] [--package <id>] [--limit <n>]',
  summary: 'List the app library',
  flags: { platform: 'string', package: 'string', limit: 'string' },
  async run(ctx) {
    noPositionals(ctx);
    const s = ctx.args.strings;
    const { body } = await ctx.client.call('listApps', {
      query: {
        platform: s.platform,
        packageId: s.package,
        limit: s.limit === undefined ? undefined : parseInteger(s.limit, '--limit', 1),
      },
    });
    const items: any[] = Array.isArray(body?.items) ? body.items : [];
    emit(ctx, body, () =>
      table(
        ['APP', 'PLATFORM', 'PACKAGE', 'VERSION', 'SIZE', 'UPLOADED'],
        items.map((a) => [
          a.id,
          a.platform,
          a.packageId,
          a.version,
          bytes(a.sizeBytes),
          a.createdAt,
        ]),
        'No apps.',
      ),
    );
    return EXIT.ok;
  },
};

const appsUpload: Command = {
  name: 'apps upload',
  synopsis: '<file.apk|file.ipa|app.zip>',
  summary: 'Upload an app to the library',
  flags: {},
  async run(ctx) {
    const file = positional(ctx, 0, 'the app file');
    let isFile = false;
    try {
      isFile = statSync(file).isFile();
    } catch {
      isFile = false;
    }
    if (!isFile) throw new UsageError(`${file} is not a readable file`);
    const { sizeBytes, sha256 } = await fingerprint(file);
    const { body: started } = await ctx.client.call('startAppUpload', {
      body: { fileName: path.basename(file), sizeBytes, sha256 },
    });
    let app = started?.app;
    let created = false;
    if (!app) {
      // `started.upload.url` is a bearer secret: it goes to putFile and nowhere else.
      await putFile(started.upload, file, sizeBytes);
      const done = await ctx.client.call('completeAppUpload', {
        path: { uploadId: started.uploadId },
        timeoutMs: 5 * 60_000,
      });
      app = done.body?.app;
      created = done.status === 201;
    }
    emit(
      ctx,
      { app, created },
      () => (created ? 'Uploaded.\n' : 'Already in the library.\n') + appText(app),
    );
    return EXIT.ok;
  },
};

const APP_ACTIONS = {
  install: ['installApp', 'Installed', 16 * 60_000],
  uninstall: ['uninstallApp', 'Uninstalled', 3 * 60_000],
  launch: ['launchApp', 'Launched', 2 * 60_000],
  terminate: ['terminateApp', 'Terminated', 2 * 60_000],
} as const;

const appAction = (action: keyof typeof APP_ACTIONS): Command => ({
  name: `apps ${action}`,
  synopsis: '<appId> --session <sessionId>',
  summary: `${action[0].toUpperCase()}${action.slice(1)} an app on the device a session holds`,
  flags: { session: 'string' },
  async run(ctx) {
    const appId = positional(ctx, 0, 'the app id');
    const sessionId = ctx.args.strings.session;
    if (!sessionId) throw new UsageError('--session <sessionId> is required');
    const [operation, done, timeoutMs] = APP_ACTIONS[action];
    // The Hub waits for the Node (an install can take minutes), so this call does too.
    const { body } = await ctx.client.call(operation, {
      path: { appId },
      body: { sessionId },
      timeoutMs,
    });
    emit(ctx, body, () => `${done} ${clean(body?.packageId ?? appId)} on ${clean(body?.udid)}\n`);
    return EXIT.ok;
  },
});

const appsDelete: Command = {
  name: 'apps delete',
  synopsis: '<appId>',
  summary: 'Remove an app and its file from the library',
  flags: {},
  async run(ctx) {
    const appId = positional(ctx, 0, 'the app id');
    await ctx.client.call('deleteApp', { path: { appId } });
    emit(ctx, { appId, deleted: true }, () => `Deleted ${clean(appId)}\n`);
    return EXIT.ok;
  },
};

// ── artifacts ───────────────────────────────────────────────────────────────────────────────

const artifactsList: Command = {
  name: 'artifacts list',
  synopsis: '[--session <id>] [--device <id>] [--kind <kind>] [--limit <n>] [--after <id>]',
  summary: 'List artifacts (screenshots, videos, logs)',
  flags: { session: 'string', device: 'string', kind: 'string', limit: 'string', after: 'string' },
  async run(ctx) {
    noPositionals(ctx);
    const s = ctx.args.strings;
    const { body } = await ctx.client.call('listArtifacts', {
      query: {
        sessionId: s.session,
        deviceId: s.device,
        kind: s.kind,
        limit: s.limit === undefined ? undefined : parseInteger(s.limit, '--limit', 1),
        after: s.after,
      },
    });
    const items: any[] = Array.isArray(body?.items) ? body.items : [];
    emit(ctx, body, () => {
      const text = table(
        ['ARTIFACT', 'KIND', 'NAME', 'SIZE', 'SESSION', 'CREATED'],
        items.map((a) => [a.id, a.kind, a.name, bytes(a.sizeBytes), a.sessionId, a.createdAt]),
        'No artifacts.',
      );
      return body?.next ? `${text}More: pass --after ${clean(body.next)}\n` : text;
    });
    return EXIT.ok;
  },
};

/** A file name from the Hub, made safe to create here: no directories, no dot names. */
export function safeFileName(name: unknown, fallback: string): string {
  const base = typeof name === 'string' ? name.split(/[\\/]/).pop()! : '';
  const cleaned = base.replace(UNPRINTABLE, '').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    return fallback.replace(/[^A-Za-z0-9._-]/g, '_') || 'artifact';
  }
  return cleaned;
}

const artifactsDownload: Command = {
  name: 'artifacts download',
  synopsis: '<artifactId> [--output <path>] [--force]',
  summary: 'Download an artifact to a file',
  flags: { output: 'string', force: 'boolean' },
  async run(ctx) {
    const artifactId = positional(ctx, 0, 'the artifact id');
    const { body: artifact } = await ctx.client.call('getArtifact', { path: { artifactId } });
    const name = safeFileName(artifact?.name, artifactId);
    let dest = ctx.args.strings.output ?? name;
    try {
      if (statSync(dest).isDirectory()) dest = path.join(dest, name);
    } catch {
      // Not there yet: it is the file to create.
    }
    const { body: signed } = await ctx.client.call('getArtifactDownload', {
      path: { artifactId },
    });
    // `signed.url` is a bearer secret: it goes to downloadFile and nowhere else.
    const saved = await downloadFile(
      signed?.url,
      dest,
      { sizeBytes: artifact?.sizeBytes, sha256: artifact?.sha256 },
      ctx.args.booleans.force === true,
    );
    emit(
      ctx,
      { id: artifactId, kind: artifact?.kind ?? null, path: dest, ...saved },
      () => `Saved ${clean(dest)} (${bytes(saved.sizeBytes)})\n`,
    );
    return EXIT.ok;
  },
};

// ── builds: source information, test reports, tests ─────────────────────────────────────────

/** The Hub's own limit on a report; a larger file is not read here at all. */
const MAX_REPORT_BYTES = 10 * 1024 * 1024;
/** A 429's Retry-After is waited at most this long, and a file is retried this many times. */
const MAX_RETRY_WAIT_S = 60;
const MAX_REPORT_RETRIES = 3;
/** A variant in these states is what a CI step looks at first; `--all` adds the rest. */
const OPEN_VERDICTS = new Set(['failed', 'unknown', 'not_run', 'running']);
/** Stops a list whose `next` never ends (a Hub that is not one) from running for ever. */
const MAX_TEST_PAGES = 500;
/** How often a list that changed while it was paged is read again, and the wait before each. */
const MAX_TEST_RESTARTS = 5;
const TEST_RESTART_WAIT_MS = 1_000;
/** What to do about a test with several variants in the build: one upload per platform. */
const VARIANT_HINT =
  'upload one report file per platform with --variant <name> from the start; to finish a partial ' +
  'upload, send a file holding only the listed tests with --variant <name> ' +
  '(re-sending the whole file duplicates tests already stored)';
/** How many ids the Hub names at most in `ambiguous`. */
const AMBIGUOUS_LISTED = 50;

function buildName(ctx: Context): string {
  const name = ctx.args.strings.build ?? ctx.env.XENON_BUILD;
  if (!name || name.trim() === '') {
    throw new UsageError('--build <name> is required (or set XENON_BUILD)');
  }
  return name;
}

const buildsInfo: Command = {
  name: 'builds info',
  synopsis:
    '--build <name> [--from-ci] [--commit <sha>] [--branch <b>] [--pr <n>] [--repository <owner/name>] [--run-url <https url>] [--provider <p>]',
  summary: 'Tell the Hub where a build came from (commit, branch, pull request, CI run)',
  flags: {
    build: 'string',
    'from-ci': 'boolean',
    commit: 'string',
    branch: 'string',
    pr: 'string',
    repository: 'string',
    'run-url': 'string',
    provider: 'string',
  },
  async run(ctx) {
    noPositionals(ctx);
    const s = ctx.args.strings;
    const name = buildName(ctx);
    const ci = ctx.args.booleans['from-ci'] ? ciBuildInfoChecked(ctx.env) : null;
    const info: Record<string, unknown> = { ...ci?.info };
    for (const field of ci?.dropped ?? []) {
      ctx.io.err(`xenon: --from-ci: leaving out ${field}, which the Hub would not accept\n`);
    }
    // A flag replaces what the CI environment said, field by field.
    if (s.commit !== undefined) info.commit = s.commit;
    if (s.branch !== undefined) info.branch = s.branch;
    if (s.pr !== undefined) info.pullRequest = parseInteger(s.pr, '--pr', 1);
    if (s.repository !== undefined) info.repository = s.repository;
    if (s['run-url'] !== undefined) info.runUrl = s['run-url'];
    if (s.provider !== undefined) info.provider = s.provider;
    if (Object.keys(info).length === 0) {
      throw new UsageError(
        ctx.args.booleans['from-ci']
          ? 'no CI environment was recognised and no field was given; nothing to send'
          : 'nothing to send: give --from-ci or one of --commit, --branch, --pr, --repository, --run-url, --provider',
      );
    }
    const { body } = await ctx.client.call('setBuildInfo', { query: { name }, body: info });
    const stored = body?.info ?? {};
    emit(ctx, body, () =>
      fields([
        ['Build', body?.name ?? name],
        ['Commit', stored.commit],
        ['Branch', stored.branch],
        ['Pull request', stored.pullRequest],
        ['Repository', stored.repository],
        ['Run', stored.runUrl],
        ['Provider', stored.provider],
      ]),
    );
    return EXIT.ok;
  },
};

type ReportOutcome =
  | { file: string; ok: true; result: any }
  /** `fatal`: the Hub could not be reached at all, so the remaining files are not tried. */
  | { file: string; ok: false; error: string; fatal: boolean };

async function sendReport(
  ctx: Context,
  name: string,
  variant: string | undefined,
  file: string,
): Promise<ReportOutcome> {
  let data: Buffer;
  try {
    const handle = await fsp.open(file, 'r');
    try {
      if (!(await handle.stat()).isFile()) {
        return { file, ok: false, error: 'not a regular file', fatal: false };
      }
      // One byte over the limit tells a too-large file without reading the rest of it.
      const buf = Buffer.alloc(MAX_REPORT_BYTES + 1);
      let n = 0;
      for (;;) {
        const { bytesRead } = await handle.read(buf, n, buf.length - n, null);
        if (bytesRead === 0) break;
        n += bytesRead;
        if (n > MAX_REPORT_BYTES) {
          return { file, ok: false, error: 'larger than the 10 MiB a report may be', fatal: false };
        }
      }
      data = buf.subarray(0, n);
    } finally {
      await handle.close();
    }
  } catch (err: any) {
    return { file, ok: false, error: `cannot read it (${err?.code ?? 'error'})`, fatal: false };
  }
  const contentType = /\.json$/i.test(file) ? 'application/json' : 'application/xml';
  for (let attempt = 0; ; attempt++) {
    try {
      const { body } = await ctx.client.call('uploadBuildTestResults', {
        query: { name, variant },
        raw: { contentType, data },
        timeoutMs: 120_000,
      });
      return { file, ok: true, result: body };
    } catch (err) {
      if (!(err instanceof ApiError) || err.status === 401 || err.status === 403) throw err;
      if (err.code === 'ambiguous_variant') {
        // A Hub before partial reports refused the whole file; its own hint names the query.
        const named = (err.body as { testCase?: unknown } | null)?.testCase;
        const test = typeof named === 'string' ? `${clean(named)} ` : '';
        return {
          file,
          ok: false,
          error: `test ${test}has several variants in this build: nothing stored; ${VARIANT_HINT}`,
          fatal: false,
        };
      }
      if (err.status === 429 && attempt < MAX_REPORT_RETRIES) {
        const wait = Math.min(Math.max(err.retryAfterSeconds ?? 1, 0), MAX_RETRY_WAIT_S);
        await ctx.sleep(wait * 1000);
        const stopped = interruption(ctx);
        if (stopped) throw stopped;
        continue;
      }
      return { file, ok: false, error: err.message, fatal: err.status === 0 };
    }
  }
}

const buildsReport: Command = {
  name: 'builds report',
  synopsis: '<file>... --build <name> [--variant <v>]',
  summary: "Upload test reports (JUnit XML, or the Hub's JSON form) for a build",
  flags: { build: 'string', variant: 'string' },
  async run(ctx) {
    const files = ctx.args.positionals;
    if (files.length === 0) throw new UsageError('missing a report file');
    const name = buildName(ctx);
    const variant = ctx.args.strings.variant;
    const outcomes: ReportOutcome[] = [];
    const printed = () => {
      if (ctx.json) {
        ctx.io.out(
          json(
            outcomes.map((o) =>
              o.ok ? { file: o.file, ...o.result } : { file: o.file, error: o.error },
            ),
          ),
        );
        return;
      }
      for (const o of outcomes) {
        if (!o.ok) continue;
        const r = o.result ?? {};
        const notes = [
          ambiguousOf(r).length > 0 ? ambiguousNote(r) : null,
          r.repeated ? 'repeated: stored before' : null,
          r.warning ? `warning: ${r.warning}` : null,
        ];
        ctx.io.out(
          `${clean(o.file)}: matched ${clean(r.matched)}, created ${clean(r.created)}` +
            `${notes
              .filter(Boolean)
              .map((n) => `, ${n}`)
              .join('')}\n`,
        );
      }
    };
    let notTried: string[] = [];
    for (let i = 0; i < files.length; i++) {
      let outcome: ReportOutcome;
      try {
        outcome = await sendReport(ctx, name, variant, files[i]);
      } catch (err) {
        // A refused key or a stop: what the earlier files stored is still worth knowing.
        printed();
        throw err;
      }
      outcomes.push(outcome);
      if (!outcome.ok && outcome.fatal) {
        notTried = files.slice(i + 1);
        break;
      }
    }
    printed();
    for (const o of outcomes) if (!o.ok) ctx.io.err(`xenon: ${clean(o.file)}: ${clean(o.error)}\n`);
    // Stored, all but these: each has several variants in the build and the upload named none.
    const ambiguous = outcomes.filter((o) => o.ok && ambiguousOf(o.result).length > 0);
    for (const o of ambiguous) {
      if (!o.ok) continue;
      ctx.io.err(
        `xenon: ${clean(o.file)}: not stored, several variants in this build: ` +
          `${ambiguousOf(o.result).map(clean).join(', ')}\n`,
      );
    }
    if (ambiguous.length > 0) ctx.io.err(`xenon: ${VARIANT_HINT}\n`);
    if (notTried.length > 0) {
      ctx.io.err(`xenon: not tried: ${notTried.map(clean).join(', ')}\n`);
    }
    return outcomes.some((o) => !o.ok) || ambiguous.length > 0 ? EXIT.failed : EXIT.ok;
  },
};

/** `ambiguous <n>`, with the Hub's own total when it gives one and a note when the list is cut. */
function ambiguousNote(result: any): string {
  const listed = ambiguousOf(result).length;
  const total = Number.isSafeInteger(result?.ambiguousCount)
    ? Math.max(result.ambiguousCount, listed)
    : listed;
  return `ambiguous ${total}${listed >= AMBIGUOUS_LISTED ? ` (first ${AMBIGUOUS_LISTED} listed)` : ''}`;
}

/** The test ids a stored report left out as ambiguous; none from a Hub that does not say. */
function ambiguousOf(result: any): string[] {
  const list = result?.ambiguous;
  return Array.isArray(list) ? list.filter((t): t is string => typeof t === 'string') : [];
}

interface TestRow {
  testCase: string;
  variant: string;
  status: string;
  flaky: boolean;
  attempts: number;
  devices: string;
}

function testRows(tests: any[]): TestRow[] {
  const rows: TestRow[] = [];
  for (const t of tests) {
    for (const v of Array.isArray(t?.variants) ? t.variants : []) {
      const attempts: any[] = Array.isArray(v?.attempts) ? v.attempts : [];
      const newest = attempts[attempts.length - 1];
      const names = new Set<string>();
      for (const s of Array.isArray(newest?.sessions) ? newest.sessions : []) {
        if (typeof s?.device?.name === 'string' && s.device.name !== '') names.add(s.device.name);
      }
      rows.push({
        testCase: t.testCase,
        variant: v.variant,
        status: v.status,
        flaky: v.flaky === true,
        attempts: attempts.length,
        devices: [...names].join(', '),
      });
    }
  }
  return rows;
}

/**
 * Every test of a build. A test whose verdict changes while the pages are read moves in the list,
 * and could be on none of them: the Hub then answers 409 and the list is read from the start. One
 * that keeps changing is an error, never a list with a test missing.
 */
async function allTests(ctx: Context, name: string, status: string | undefined): Promise<any[]> {
  for (let restart = 0; ; restart++) {
    try {
      const tests: any[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TEST_PAGES; page++) {
        const { body } = await ctx.client.call('listBuildTestCases', {
          query: { name, status, limit: 200, cursor },
        });
        tests.push(...(Array.isArray(body?.tests) ? body.tests : []));
        if (typeof body?.next !== 'string' || body.next === '') break;
        cursor = body.next;
      }
      return tests;
    } catch (err) {
      if (!(err instanceof ApiError) || err.code !== 'tests_changed') throw err;
      if (restart >= MAX_TEST_RESTARTS) throw err;
      await ctx.sleep(TEST_RESTART_WAIT_MS);
    }
  }
}

const buildsTests: Command = {
  name: 'builds tests',
  synopsis: '--build <name> [--status <verdict>] [--all]',
  summary: "List a build's tests; exits 1 when any variant's newest attempt failed",
  flags: { build: 'string', status: 'string', all: 'boolean' },
  async run(ctx) {
    noPositionals(ctx);
    const name = buildName(ctx);
    const status = ctx.args.strings.status;
    const tests = await allTests(ctx, name, status);
    const rows = testRows(tests);
    // The gate looks at everything fetched, whatever is shown: `--status passed` still fetches
    // a test with a passed and a failed variant, so the gate can fire on its failed one.
    const failed = rows.some((r) => r.status === 'failed');
    const shown = rows.filter((r) =>
      status !== undefined
        ? r.status === status
        : ctx.args.booleans.all || OPEN_VERDICTS.has(r.status),
    );
    if (ctx.json) {
      ctx.io.out(json(tests));
    } else {
      ctx.io.out(
        table(
          ['TEST', 'VARIANT', 'VERDICT', 'ATTEMPTS', 'DEVICES'],
          shown.map((r) => [
            r.testCase,
            r.variant,
            r.flaky ? `${clean(r.status)} flaky` : r.status,
            r.attempts,
            r.devices,
          ]),
          ctx.args.booleans.all || status !== undefined
            ? 'No tests.'
            : 'No failed or unfinished tests (--all shows the rest).',
        ),
      );
    }
    return failed ? EXIT.failed : EXIT.ok;
  },
};

export const COMMANDS: Command[] = [
  whoami,
  devicesList,
  devicesReserve,
  devicesRelease,
  reservationsList,
  nodesList,
  sessionsStart,
  sessionsWait,
  sessionsGet,
  sessionsList,
  sessionsRenew,
  sessionsEnd,
  sessionsCommands,
  sessionsFailure,
  appsList,
  appsUpload,
  appAction('install'),
  appAction('uninstall'),
  appAction('launch'),
  appAction('terminate'),
  appsDelete,
  artifactsList,
  artifactsDownload,
  buildsInfo,
  buildsReport,
  buildsTests,
];

/** The exit code for a failure talking to the Hub. */
export function exitFor(err: ApiError): number {
  return err.status === 401 || err.status === 403 ? EXIT.auth : EXIT.failed;
}
