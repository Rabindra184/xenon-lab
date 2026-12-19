import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import {
  ConnectionState,
  DeviceEvent as E,
  DeviceState,
  canTransition,
  createLogger,
  transition,
} from '@xenon-device-management/core';
import { CommandError } from '../node-gateway/NodeGateway';
import type { NodeGateway } from '../node-gateway/NodeGateway';
import { CLEANUP_COMMAND, stateAfterCleanupTx } from '../lease/LeaseService';
import type { LeaseDb, LeaseTx } from '../lease/LeaseService';
import { deviceCauseTx } from './deviceHistory';

const log = createLogger('DeviceCleanupService');
const NOW = `(now() AT TIME ZONE 'utc')`;
/** Added to the command timeout: a claim older than both belongs to a Hub that died. */
const CLAIM_GRACE_MS = 30_000;
/** The Node's code for a device that was not there to clean, or went away while it was cleaned. */
const DEVICE_UNREACHABLE = 'device_unreachable';
/** Cleanup answers are the Hub's doing, even when a request's session end kicked the sweep. */
const CLEANUP_ACTOR = { type: 'system', id: 'hub' };

export interface DeviceCleanupOptions {
  db: LeaseDb;
  gateway: Pick<NodeGateway, 'sendCommand' | 'supports' | 'isConnected'>;
  /** How long a Node may take to clean one device. */
  timeoutMs?: number;
  /** Wait before re-sending after an answer that settles nothing (refused, unacknowledged). */
  retryDelayMs?: number;
  /** Such answers in a row before the device is quarantined. */
  maxInconclusive?: number;
  /** Devices claimed per pass. */
  batchSize?: number;
  /**
   * Tell Nodes they may ask for app-library builds to reinstall (`app.reinstall_request`); set
   * only when this Hub answers that message.
   */
  reinstall?: boolean;
}

/** A device in CLEANUP this process has claimed. */
interface Claimed {
  id: string;
  udid: string;
  nodeId: string | null;
  cleanupId: string;
  /** Newest token of any lease the device has had; what the Node fences on. */
  fencingToken: string | null;
  leaseId: string | null;
  reason: string | null;
}

type Outcome =
  | { kind: 'clean'; detail: string }
  | { kind: 'failed'; reason: string }
  /**
   * Nothing is known: try again later. `counts` toward quarantine when the Node was there.
   * `newRound` when the Node has stored this answer and would repeat it to the same id.
   */
  | { kind: 'retry'; reason: string; counts: boolean; newRound?: boolean };

export interface CleanedEvent {
  deviceId: string;
  udid: string;
  state: DeviceState;
}

/**
 * Finishes the cleanup rounds LeaseService starts when an ownership lease ends (ADR-0013): sends
 * `device.cleanup` to the device's Node and moves the device out of CLEANUP on the answer, to
 * AVAILABLE (or RESERVED) when the Node reports it clean, to QUARANTINED when cleanup failed or
 * did not finish in time. Work is claimed in the database, so several Hub processes share it and
 * a round a dead process had claimed is picked up again. Emits `cleaned` when a device is back.
 */
export class DeviceCleanupService extends EventEmitter {
  private readonly db: LeaseDb;
  private readonly gateway: DeviceCleanupOptions['gateway'];
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly maxInconclusive: number;
  private readonly batchSize: number;
  private readonly reinstall: boolean;
  private running: Promise<void> | null = null;
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<Promise<void>>();

  constructor(options: DeviceCleanupOptions) {
    super();
    this.db = options.db;
    this.gateway = options.gateway;
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.retryDelayMs = options.retryDelayMs ?? 10_000;
    this.maxInconclusive = options.maxInconclusive ?? 3;
    this.batchSize = options.batchSize ?? 20;
    this.reinstall = options.reinstall ?? false;
  }

  /**
   * Claim every device due for cleanup and send its command. Resolves once the commands are
   * sent, not answered; `idle()` waits for the answers. Calls during a pass fold into one more.
   */
  sweep(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.openOwed();
          await this.quarantineOrphaned();
          for (const device of await this.claim()) this.track(this.clean(device));
        } while (this.again);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  /** Start a pass now, e.g. right after a session ended. */
  kick(): void {
    void this.sweep().catch((err) => log.error(`Cleanup sweep failed: ${err}`));
  }

  /** Wait until every command this process sent has been answered and recorded. */
  async idle(): Promise<void> {
    while (this.running || this.inFlight.size > 0) {
      await this.running;
      await Promise.all([...this.inFlight]);
    }
  }

  start(intervalMs = 2_000): void {
    if (this.timer) return;
    // The timer is the safety net: it also finishes rounds started by lease expiry.
    this.timer = setInterval(() => this.kick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private track(work: Promise<void>): void {
    const done = work
      .catch((err) => log.error(`Cleanup failed unexpectedly: ${err?.stack ?? err}`))
      .finally(() => this.inFlight.delete(done));
    this.inFlight.add(done);
  }

  /**
   * A device free or reserved with a round open owes a cleanup nobody would start: no lease is
   * granted on it (`cleanup_id` is set) and only CLEANUP devices are claimed. A restore leaves
   * every device so (docs/adr/0050); move such devices into CLEANUP through the state machine.
   */
  private async openOwed(): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const owed = await tx.$queryRawUnsafe<
        { id: string; state: DeviceState; cleanupId: string }[]
      >(
        `SELECT id, lifecycle_state AS state, cleanup_id AS "cleanupId" FROM "Device"
          WHERE cleanup_id IS NOT NULL AND lifecycle_state IN ($1, $2)
          ORDER BY "updatedAt" ASC
          LIMIT $3
            FOR UPDATE SKIP LOCKED`,
        DeviceState.AVAILABLE,
        DeviceState.RESERVED,
        this.batchSize,
      );
      for (const device of owed) {
        if (!canTransition(device.state, E.CLEANUP_REQUIRED)) continue;
        await deviceCauseTx(tx, {
          cause: 'cleanup.owed',
          event: E.CLEANUP_REQUIRED,
          actor: CLEANUP_ACTOR,
          ref: device.cleanupId,
        });
        await this.update(tx, device.id, transition(device.state, E.CLEANUP_REQUIRED), {
          attempts: 0,
          notBefore: null,
        });
        log.info(`Device ${device.id} owes a cleanup; ${device.state} -> ${DeviceState.CLEANUP}`);
      }
    });
  }

  /**
   * A device in CLEANUP whose Node is revoked, has no row or is unset has nobody left to clean
   * it: its connection is DISCONNECTED, so it is never claimed, and it would stay in CLEANUP with
   * no word of why. Quarantine it, whatever its connection, with the round left open and a reason
   * that says what to do. A Node that is only offline is waited for: it cleans on its return. A
   * command already in flight may still answer `ok` later, which closes the round (`finish`).
   */
  private async quarantineOrphaned(): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const orphaned = await tx.$queryRawUnsafe<
        { id: string; udid: string; cleanupId: string; reason: string }[]
      >(
        `WITH orphaned AS (
           SELECT d.id,
                  CASE WHEN d.node_id IS NULL THEN 'no Node owns the device to clean it'
                       WHEN n.id IS NULL THEN 'its Node no longer exists'
                       ELSE 'its Node ' || n.name || ' was revoked; restore it and let it '
                            || 'reconnect, then unquarantine'
                  END AS reason
             FROM "Device" d LEFT JOIN nodes n ON n.id = d.node_id
            WHERE d.lifecycle_state = $1
              AND (d.node_id IS NULL OR n.id IS NULL OR n.revoked_at IS NOT NULL)
            ORDER BY d."updatedAt" ASC
            LIMIT $2
              FOR UPDATE OF d SKIP LOCKED)
         UPDATE "Device" d
            -- Kept open (or opened) so an unquarantine cleans it before anyone uses it.
            SET cleanup_id = COALESCE(d.cleanup_id, gen_random_uuid()::text)
           FROM orphaned o
          WHERE d.id = o.id
          RETURNING d.id, d.udid, d.cleanup_id AS "cleanupId", o.reason`,
        DeviceState.CLEANUP,
        this.batchSize,
      );
      for (const device of orphaned) {
        await deviceCauseTx(tx, {
          cause: 'cleanup.failed',
          event: E.CLEANUP_FAILED,
          actor: CLEANUP_ACTOR,
          ref: device.cleanupId,
          reason: device.reason,
        });
        await this.update(tx, device.id, transition(DeviceState.CLEANUP, E.CLEANUP_FAILED), {
          attempts: 0,
          notBefore: null,
          reason: `cleanup failed: ${device.reason}`,
        });
        log.warn(`Device ${device.udid}: nothing can clean it (${device.reason}); quarantined`);
      }
    });
  }

  private async claim(): Promise<Claimed[]> {
    return this.db.$queryRawUnsafe<Claimed[]>(
      `WITH due AS (
         SELECT id FROM "Device"
          WHERE lifecycle_state = $1
            -- An unplugged or not-ready device waits; its Node reporting it back starts a new round.
            AND connection_state = '${ConnectionState.CONNECTED}'
            AND (cleanup_not_before IS NULL OR cleanup_not_before <= ${NOW})
          ORDER BY "updatedAt" ASC
          LIMIT $2
            FOR UPDATE SKIP LOCKED)
       UPDATE "Device" d
          SET cleanup_not_before = ${NOW} + ($3::double precision * interval '1 millisecond'),
              cleanup_id = COALESCE(d.cleanup_id, gen_random_uuid()::text)
         FROM due
        WHERE d.id = due.id
        RETURNING d.id, d.udid, d.node_id AS "nodeId", d.cleanup_id AS "cleanupId",
          (SELECT max(l.fencing_token)::text FROM device_leases l
            WHERE l.device_id = d.id) AS "fencingToken",
          (SELECT l.id FROM device_leases l WHERE l.device_id = d.id AND l.kind = 'OWNERSHIP'
            ORDER BY l.fencing_token DESC LIMIT 1) AS "leaseId",
          (SELECT l.release_reason FROM device_leases l
            WHERE l.device_id = d.id AND l.kind = 'OWNERSHIP'
            ORDER BY l.fencing_token DESC LIMIT 1) AS reason`,
      DeviceState.CLEANUP,
      this.batchSize,
      this.timeoutMs + CLAIM_GRACE_MS,
    );
  }

  private async clean(device: Claimed): Promise<void> {
    await this.finish(device, await this.ask(device));
  }

  private async ask(device: Claimed): Promise<Outcome> {
    const { nodeId } = device;
    // Cleanup is never skipped (ADR-0013, amended): a device nothing can wipe is quarantined, with
    // its round left open, so it is cleaned before anyone uses it again.
    if (!nodeId) return { kind: 'failed', reason: 'no Node owns the device to clean it' };
    if (!this.gateway.isConnected(nodeId)) {
      return { kind: 'retry', reason: 'Node not connected', counts: false };
    }
    if (!this.gateway.supports(nodeId, CLEANUP_COMMAND)) {
      log.warn(`Device ${device.udid}: its Node does not run ${CLEANUP_COMMAND}; quarantined`);
      return {
        kind: 'failed',
        reason: `its Node does not run ${CLEANUP_COMMAND}; upgrade the Node, then unquarantine`,
      };
    }
    try {
      const result = await this.gateway.sendCommand(nodeId, {
        commandType: CLEANUP_COMMAND,
        deviceUdid: device.udid,
        fencingToken: BigInt(device.fencingToken ?? '0'),
        timeoutMs: this.timeoutMs,
        // One id per round: a re-sent command is answered from the Node's stored result.
        commandId: `cleanup:${device.cleanupId}`,
        params: {
          lease_id: device.leaseId,
          reason: device.reason ?? 'released',
          // Absent for a Hub that does not answer the request: an older one would drop the Node.
          ...(this.reinstall ? { reinstall: true } : {}),
        },
      });
      return { kind: 'clean', detail: summarize(result) };
    } catch (err) {
      if (!(err instanceof CommandError)) {
        return { kind: 'retry', reason: String((err as Error)?.message ?? err), counts: false };
      }
      switch (err.code) {
        case 'failed':
          // The cable was pulled, or an iPhone re-enumerated: seconds may pass before the Node
          // reports it missing, so the connection state cannot be relied on to say so.
          if (err.nodeCode === DEVICE_UNREACHABLE) {
            return { kind: 'retry', reason: err.message, counts: true, newRound: true };
          }
          return { kind: 'failed', reason: err.message };
        case 'timeout':
          return { kind: 'failed', reason: err.message };
        case 'rejected':
        case 'not_acknowledged':
          return { kind: 'retry', reason: `${err.code}: ${err.message}`, counts: true };
        default:
          // The Node went away; its devices are disconnected and are cleaned once reported back.
          return { kind: 'retry', reason: `${err.code}: ${err.message}`, counts: false };
      }
    }
  }

  private async finish(device: Claimed, outcome: Outcome): Promise<void> {
    const cleaned = await this.db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<
        { state: DeviceState; cleanupId: string | null; attempts: number; connection: string }[]
      >(
        `SELECT lifecycle_state AS state, cleanup_id AS "cleanupId", cleanup_attempts AS attempts,
                connection_state AS connection
           FROM "Device" WHERE id = $1 FOR UPDATE`,
        device.id,
      );
      const row = rows[0];
      // A later round (or none) has taken over: this answer is about data no longer there.
      if (!row || row.cleanupId !== device.cleanupId) return null;

      if (outcome.kind === 'clean') {
        const state = await stateAfterCleanupTx(tx, device.id, row.state);
        await deviceCauseTx(tx, {
          cause: 'cleanup.succeeded',
          event:
            state === DeviceState.RESERVED
              ? `${E.CLEANUP_SUCCEEDED}+${E.RESERVE}`
              : E.CLEANUP_SUCCEEDED,
          actor: CLEANUP_ACTOR,
          ref: device.cleanupId,
          reason: outcome.detail,
        });
        await this.update(tx, device.id, state, { cleanupId: null, attempts: 0, notBefore: null });
        log.info(`Device ${device.udid} cleaned (${outcome.detail}); ${row.state} -> ${state}`);
        return state;
      }

      let failure = outcome.kind === 'failed' ? outcome.reason : null;
      if (outcome.kind === 'retry') {
        const attempts = row.attempts + (outcome.counts ? 1 : 0);
        if (attempts < this.maxInconclusive) {
          await this.update(tx, device.id, row.state, {
            ...(outcome.newRound ? { cleanupId: randomUUID() } : {}),
            attempts,
            notBefore: this.retryDelayMs,
          });
          log.warn(`Device ${device.udid}: cleanup not confirmed (${outcome.reason}); will retry`);
          return null;
        }
        failure = `not confirmed after ${attempts} attempts (${outcome.reason})`;
      }
      if (row.connection !== ConnectionState.CONNECTED) {
        // The device went away while the Node was cleaning it, so the failure may be the unplug.
        // The round stays open and starts again, with a fresh id, when it is reported back.
        await this.update(tx, device.id, row.state, { attempts: 0, notBefore: null });
        log.warn(`Device ${device.udid}: cleanup interrupted (${failure}); waiting for it`);
        return null;
      }
      // Failed: the data may still be there. The round stays open (cleanup_id kept), so the
      // device is cleaned again before it is ever used, e.g. after an operator unquarantines it.
      const quarantine = canTransition(row.state, E.CLEANUP_FAILED);
      const state = quarantine ? transition(row.state, E.CLEANUP_FAILED) : row.state;
      await deviceCauseTx(tx, {
        cause: 'cleanup.failed',
        event: E.CLEANUP_FAILED,
        actor: CLEANUP_ACTOR,
        ref: device.cleanupId,
        reason: failure,
      });
      await this.update(tx, device.id, state, {
        attempts: 0,
        notBefore: null,
        reason: quarantine ? `cleanup failed: ${failure}` : undefined,
      });
      log.warn(`Device ${device.udid}: cleanup failed (${failure}); ${row.state} -> ${state}`);
      return null;
    });
    if (cleaned) this.emit('cleaned', { deviceId: device.id, udid: device.udid, state: cleaned });
  }

  private async update(
    tx: LeaseTx,
    deviceId: string,
    state: DeviceState,
    change: {
      /** null closes the round; a string opens another in its place; absent leaves it. */
      cleanupId?: string | null;
      attempts: number;
      /** null clears it; a number is a delay from now. */
      notBefore: number | null;
      reason?: string;
    },
  ): Promise<void> {
    await tx.$queryRawUnsafe(
      `UPDATE "Device"
          SET lifecycle_state = $2,
              cleanup_id = CASE WHEN $3::boolean THEN $7::text ELSE cleanup_id END,
              cleanup_attempts = $4,
              cleanup_not_before = CASE WHEN $5::double precision IS NULL THEN NULL
                ELSE ${NOW} + ($5::double precision * interval '1 millisecond') END,
              state_reason = COALESCE($6::text, state_reason),
              "updatedAt" = ${NOW}
        WHERE id = $1`,
      deviceId,
      state,
      change.cleanupId !== undefined,
      change.attempts,
      change.notBefore,
      change.reason ?? null,
      change.cleanupId ?? null,
    );
  }
}

/** One line about what the Node removed, for the log. */
function summarize(result: Record<string, unknown>): string {
  const count = (key: string) =>
    Array.isArray(result[key]) ? (result[key] as unknown[]).length : 0;
  return `${count('uninstalled')} app(s) removed, ${count('cleared')} cleared`;
}
