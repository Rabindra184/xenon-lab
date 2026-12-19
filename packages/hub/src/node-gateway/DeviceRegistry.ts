import { randomUUID } from 'crypto';
import {
  ConnectionEvent,
  ConnectionState,
  DeviceEvent as E,
  DeviceState,
  canTransition,
  connectionTransition,
  createLogger,
  reportedConnectionEvent,
  transition,
} from '@xenon-device-management/core';
import type { nodeProtocol } from '@xenon-device-management/core';
import { DEFAULT_ORG_ID } from '../auth/principal';
import { deviceCauseTx } from '../device/deviceHistory';
import { LeaseService } from '../lease/LeaseService';

const log = createLogger('DeviceRegistry');

export interface RegistryNode {
  id: string;
  name: string;
}

export interface ReconcileSummary {
  reported: number;
  added: number;
  /** Devices that became unreachable with this report (missing from it). */
  disconnected: number;
}

/**
 * Where a device's lifecycle should be after its Node reported it. Only the first reports move
 * it: a newly seen device is registered, and becomes AVAILABLE the first time it is ready. After
 * that, readiness is the connection state's business and the lifecycle is left alone, so a
 * leased, reserved or cleaning device keeps its state across unplugs and Node outages.
 */
export function settleReportedLifecycle(
  current: DeviceState,
  ready: boolean,
): { state: DeviceState; events: E[] } {
  let state = current;
  const events: E[] = [];
  const step = (event: E) => {
    if (!canTransition(state, event)) return;
    state = transition(state, event);
    events.push(event);
  };
  step(E.REGISTER);
  if (ready) step(E.READY);
  return { state, events };
}

/**
 * Persists what Nodes report about their devices. The Node says what is attached and whether it is
 * usable; this class turns that into the connection state, and moves the lifecycle state only for
 * a newly seen device. It never touches leases.
 */
export class DeviceRegistry {
  private readonly leases: LeaseService;

  constructor(private readonly db: any) {
    this.leases = new LeaseService(db);
  }

  /** Apply a full inventory snapshot from one Node. */
  async reconcile(
    node: RegistryNode,
    devices: nodeProtocol.ReportedDevice[],
  ): Promise<ReconcileSummary> {
    return this.db.$transaction(async (tx: any) => {
      // A device belongs to its Node's organisation. Read it every time: moving a Node (a direct
      // update for now) moves its devices on the next inventory.
      const owner = await tx.node.findUnique({
        where: { id: node.id },
        select: { organizationId: true },
      });
      // Without a Node row (callers that report for an id never enrolled) devices keep the
      // organisation they have, and new ones join the default.
      const organization = owner ? { organizationId: owner.organizationId as string } : {};
      if (owner) {
        // The Node moved: its devices move with it, reported or not, and no lease of the old
        // organisation survives on them. Done before reading the devices, whose states it changes.
        await this.leases.endOutsideOrgTx(tx, node.id, owner.organizationId);
        await tx.device.updateMany({
          where: { nodeId: node.id, organizationId: { not: owner.organizationId } },
          data: { organizationId: owner.organizationId },
        });
      }
      const known: any[] = await tx.device.findMany({ where: { nodeId: node.id } });
      const byUdid = new Map(known.map((d) => [d.udid as string, d]));
      const summary: ReconcileSummary = { reported: devices.length, added: 0, disconnected: 0 };

      const actor = { type: 'node', id: node.id };
      for (const reported of devices) {
        const current = byUdid.get(reported.udid);
        const deviceType = reported.device_type ?? 'real';
        const connectionEvent = reportedConnectionEvent(reported.ready);
        const facts = {
          platform: reported.platform,
          sdk: reported.os_version,
          name: reported.name ?? reported.model ?? 'unknown',
          // Null included, like the capabilities: what the Node says now (ADR-0020).
          model: reported.model ?? null,
          manufacturer: reported.manufacturer ?? null,
          deviceType,
          realDevice: deviceType === 'real',
          nodeId: node.id,
          ...organization,
          reportedReady: reported.ready,
          notReadyReason: reported.ready ? null : (reported.not_ready_reason ?? null),
          // Written on every report, null included, so a downgraded Node leaves no stale list.
          reportedCapabilities: reported.capabilities
            ? JSON.stringify(reported.capabilities)
            : null,
        };

        if (!current) {
          const settled = settleReportedLifecycle(DeviceState.DISCOVERED, reported.ready);
          await deviceCauseTx(tx, {
            cause: 'inventory',
            event: settled.events.join('+') || null,
            connectionEvent,
            actor,
            ref: node.id,
          });
          await tx.device.upsert({
            where: { udid_host: { udid: reported.udid, host: node.name } },
            create: {
              udid: reported.udid,
              host: node.name,
              organizationId: DEFAULT_ORG_ID,
              ...facts,
              lifecycleState: settled.state,
              connectionState: connectionTransition(ConnectionState.DISCONNECTED, connectionEvent),
            },
            // A row left over from before this Node had an id: adopt it, lifecycle settles on the
            // next report.
            update: {
              ...facts,
              connectionState: connectionTransition(ConnectionState.DISCONNECTED, connectionEvent),
            },
          });
          // The same phone moved here from another Node with a cleanup still owed there (ADR-0013):
          // its data came with it. Open a round on this row too, so `acquire` skips it and the
          // cleanup sweep cleans it before anyone gets it.
          await tx.$queryRawUnsafe(
            `UPDATE "Device" d SET cleanup_id = gen_random_uuid()::text,
                    cleanup_attempts = 0, cleanup_not_before = NULL
              WHERE d.udid = $1 AND d.host = $2 AND d.cleanup_id IS NULL
                AND EXISTS (SELECT 1 FROM "Device" o WHERE o.udid = $1 AND o.host <> $2
                             AND o.cleanup_id IS NOT NULL)`,
            reported.udid,
            node.name,
          );
          summary.added++;
          continue;
        }

        const before = current.lifecycleState as DeviceState;
        const wasConnected = current.connectionState === ConnectionState.CONNECTED;
        const connection = connectionTransition(
          current.connectionState as ConnectionState,
          connectionEvent,
        );
        await deviceCauseTx(tx, { cause: 'inventory', connectionEvent, actor, ref: node.id });
        await tx.device.update({
          where: { id: current.id },
          data: { ...facts, connectionState: connection },
        });

        if (!wasConnected && connection === ConnectionState.CONNECTED) {
          // Back after an unplug or outage with a cleanup still owed: a new round, with a fresh
          // id, so the Node does not replay an answer it gave before the device went away.
          const rotated = await tx.device.updateMany({
            where: { id: current.id, lifecycleState: DeviceState.CLEANUP },
            data: { cleanupId: randomUUID(), cleanupAttempts: 0, cleanupNotBefore: null },
          });
          if (rotated.count > 0) {
            log.info(`Device ${reported.udid} is back; cleaning it before it is used`);
          }
        }

        const settled = settleReportedLifecycle(before, reported.ready);
        if (settled.state !== before) {
          await deviceCauseTx(tx, {
            cause: 'inventory',
            event: settled.events.join('+'),
            actor,
            ref: node.id,
          });
          // Compare-and-set: a lease granted since we read the row must not be overwritten.
          await tx.device.updateMany({
            where: { id: current.id, lifecycleState: before },
            data: { lifecycleState: settled.state },
          });
        }
      }

      const reportedUdids = new Set(devices.map((d) => d.udid));
      const missing = known.filter((d) => !reportedUdids.has(d.udid)).map((d) => d.id);
      if (missing.length > 0) {
        await deviceCauseTx(tx, {
          cause: 'inventory.missing',
          connectionEvent: ConnectionEvent.LOST,
          actor,
          ref: node.id,
        });
        await tx.device.updateMany({
          where: { id: { in: missing } },
          data: { reportedReady: false },
        });
        // The lifecycle is untouched: a leased device that is unplugged is still leased.
        const result = await tx.device.updateMany({
          where: { id: { in: missing }, connectionState: { not: ConnectionState.DISCONNECTED } },
          data: { connectionState: ConnectionState.DISCONNECTED },
        });
        summary.disconnected = result.count;
      }

      log.info(
        `Node ${node.name}: ${summary.reported} reported, ${summary.added} new, ${summary.disconnected} disconnected`,
      );
      return summary;
    });
  }

  /**
   * The Node went away: none of its devices can be reached. Only their connection state changes;
   * leases are left to expire on their own clock.
   */
  /**
   * The Node's connection to this Hub closed: mark it OFFLINE and its devices unreachable, in one
   * transaction, but only while its row still holds the heartbeat this Hub last wrote
   * (`beatWritten`). A different one means another Hub has heard from it since (it reconnected
   * there): null, and nothing changes. A row removed meanwhile counts its devices as usual.
   */
  async markNodeClosed(nodeId: string, beatWritten: Date | null): Promise<number | null> {
    return this.db.$transaction(async (tx: any) => {
      const [row]: { heard: Date | null }[] = await tx.$queryRawUnsafe(
        `SELECT last_heartbeat_at AS heard FROM nodes WHERE id = $1 FOR UPDATE`,
        nodeId,
      );
      if (row && (row.heard?.getTime() ?? null) !== (beatWritten?.getTime() ?? null)) return null;
      if (row) await tx.node.update({ where: { id: nodeId }, data: { status: 'OFFLINE' } });
      return disconnectNodeDevicesTx(tx, nodeId, {
        cause: 'node.disconnected',
        actor: { type: 'node', id: nodeId },
      });
    });
  }

  async markNodeDisconnected(nodeId: string): Promise<number> {
    return this.db.$transaction((tx: any) =>
      disconnectNodeDevicesTx(tx, nodeId, {
        cause: 'node.disconnected',
        actor: { type: 'node', id: nodeId },
      }),
    );
  }

  /**
   * Nodes whose row still says ONLINE (or that still have reachable devices) but that no Hub has
   * heard from since `cutoff`, other than
   * those connected to this Hub (`exclude`): marked OFFLINE and their devices DISCONNECTED, as if
   * their close had been handled. A close is never handled when the Hub process dies, so without
   * this a Node that does not come back keeps its devices CONNECTED forever, and a twin row of the
   * same phone on another Node is never granted (XEN-104). Every Hub writes each heartbeat it
   * receives, so a Node connected to another Hub is never swept.
   */
  async disconnectSilentNodes(
    cutoff: Date,
    exclude: string[],
  ): Promise<{ nodeId: string; name: string; devices: number }[]> {
    return this.db.$transaction(async (tx: any) => {
      // FOR UPDATE: a hello racing this sweep either waits for it or, once committed, makes the
      // row fail the re-checked condition and be skipped (READ COMMITTED re-evaluates WHERE).
      const stale: { id: string; name: string }[] = await tx.$queryRawUnsafe(
        `SELECT id, name FROM nodes
          WHERE (status = 'ONLINE'
                 -- A Hub before onClose wrote in one transaction could die between its two writes.
                 OR EXISTS (SELECT 1 FROM "Device" d
                             WHERE d.node_id = nodes.id AND d.connection_state <> $3))
            AND (last_heartbeat_at IS NULL OR last_heartbeat_at < $1)
            AND NOT (id = ANY($2::text[]))
          ORDER BY id
          FOR UPDATE`,
        cutoff,
        exclude,
        ConnectionState.DISCONNECTED,
      );
      const swept: { nodeId: string; name: string; devices: number }[] = [];
      for (const { id, name } of stale) {
        await tx.node.updateMany({ where: { id, status: 'ONLINE' }, data: { status: 'OFFLINE' } });
        const devices = await disconnectNodeDevicesTx(tx, id, { cause: 'node.silent' });
        swept.push({ nodeId: id, name, devices });
      }
      return swept;
    });
  }
}

/** Every device of the Node unreachable, in the caller's transaction; the lifecycle is untouched. */
async function disconnectNodeDevicesTx(
  tx: any,
  nodeId: string,
  cause: { cause: string; actor?: { type: string; id: string } },
): Promise<number> {
  await deviceCauseTx(tx, {
    cause: cause.cause,
    connectionEvent: ConnectionEvent.LOST,
    actor: cause.actor,
    ref: nodeId,
  });
  await tx.device.updateMany({ where: { nodeId }, data: { reportedReady: false } });
  const result = await tx.device.updateMany({
    where: { nodeId, connectionState: { not: ConnectionState.DISCONNECTED } },
    data: { connectionState: ConnectionState.DISCONNECTED },
  });
  return result.count;
}
