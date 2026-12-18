import {
  chargedTeam,
  groupQuota,
  poolAllows,
  TEAM_QUOTA_LOCK,
  teamAmbiguous,
  teamDevicesInUse,
  type Charge,
} from '../teams/access';
import { TeamRequiredError } from '../device/selection';
import { randomUUID } from 'crypto';
import {
  ConnectionState,
  DeviceEvent,
  DeviceState,
  canTransition,
  createLogger,
  transition,
} from '@xenon-device-management/core';
import { deviceCauseTx, type DeviceCause } from '../device/deviceHistory';
import {
  bookedAheadSql,
  bookedAheadStartSql,
  bookedSoonSql,
  QUIET_MS_DEFAULT,
} from '../booking/window';
import { noDuplicateClaim } from '../device/identity';
import { nodeTakesWork } from '../node-gateway/nodeAvailability';

const log = createLogger('LeaseService');

/**
 * Postgres-owned device leases with fencing tokens (docs/adr/0004).
 *
 * A row in `device_leases` is the only statement of who owns a device. Every decision is made
 * inside one transaction against the database clock, so the service is correct with several
 * Hub processes and survives restarts.
 */

/** Stored timestamps are UTC without a zone, matching what Prisma writes. */
const NOW = `(now() AT TIME ZONE 'utc')`;
/** Who is using the device right now: one automation session at a time. */
const OWNERSHIP = 'OWNERSHIP';
/** Who the device is set aside for. Only that owner's sessions may take OWNERSHIP of it. */
const RESERVATION = 'RESERVATION';
export type LeaseKind = typeof OWNERSHIP | typeof RESERVATION;
const TX_OPTIONS = { maxWait: 10_000, timeout: 10_000 };

const LEASE_FIELDS: [column: string, property: string][] = [
  ['id', 'id'],
  ['device_id', 'deviceId'],
  ['kind', 'kind'],
  ['state', 'state'],
  ['fencing_token', 'fencingToken'],
  ['owner_type', 'ownerType'],
  ['owner_id', 'ownerId'],
  ['acquired_at', 'acquiredAt'],
  ['renewed_at', 'renewedAt'],
  ['expires_at', 'expiresAt'],
  ['released_at', 'releasedAt'],
  ['release_reason', 'releaseReason'],
  ['note', 'note'],
  ['group_id', 'groupId'],
  ['team_id', 'teamId'],
];
const leaseColumns = (prefix = ''): string =>
  LEASE_FIELDS.map(([column, property]) => `${prefix}${column} AS "${property}"`).join(', ');
const LEASE_COLUMNS = leaseColumns();
/**
 * A lease of a multi-device grant is live only while every lease of its group is (ADR-0022): the
 * sweep ends the rest, and until it does, readers already treat them as gone.
 */
const groupIntact = (l: string): string => `(${l}.group_id IS NULL OR NOT EXISTS (
  SELECT 1 FROM device_leases g
   WHERE g.group_id = ${l}.group_id AND (g.state <> 'ACTIVE' OR g.expires_at <= ${NOW})))`;
/**
 * SQL condition: the `device_leases` row aliased `l` is a live ownership lease, read exactly as
 * this service reads one (ACTIVE, not overdue, its group intact). For callers that must decide
 * in their own statement whether a session still holds its device.
 */
export const liveOwnershipLeaseSql = (l: string): string =>
  `(${l}.kind = '${OWNERSHIP}' AND ${l}.state = 'ACTIVE' AND ${l}.expires_at > ${NOW}
    AND ${groupIntact(l)})`;
/** Most devices in one multi-device grant (constitution 13). */
export const MAX_GROUP_SIZE = 10;
/**
 * Candidates locked per member of a group. With at least MAX_GROUP_SIZE of them, truncating
 * never hides a full assignment: a member cut short still has more choices than the others can
 * take (ADR-0022).
 */
const GROUP_CANDIDATES = 32;
const DEVICE_JSON = `json_build_object('id', d.id, 'udid', d.udid, 'host', d.host,
  'nodeId', d.node_id, 'platform', d.platform, 'sdk', d.sdk, 'name', d.name,
  'deviceType', d."deviceType")`;

export interface LeaseTx {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

export interface LeaseDb extends LeaseTx {
  $transaction<T>(fn: (tx: LeaseTx) => Promise<T>, options?: typeof TX_OPTIONS): Promise<T>;
}

export interface Lease {
  id: string;
  deviceId: string;
  kind: string;
  state: 'ACTIVE' | 'RELEASED' | 'EXPIRED' | 'REVOKED';
  /** Monotonic across all leases. Compare as bigint, never as number. */
  fencingToken: bigint;
  ownerType: string;
  ownerId: string;
  acquiredAt: Date;
  renewedAt: Date;
  expiresAt: Date;
  releasedAt: Date | null;
  releaseReason: string | null;
  /** Free text from whoever took the lease, e.g. why a device is reserved. */
  note: string | null;
  /** Shared by every lease of one multi-device grant (ADR-0022); null otherwise. */
  groupId: string | null;
  /** The team the device is charged to while this lease is live (ADR-0046); null for none. */
  teamId: string | null;
}

export interface LeasedDevice {
  id: string;
  udid: string;
  host: string;
  nodeId: string | null;
  platform: string | null;
  sdk: string | null;
  name: string | null;
  /** `real`, `emulator` or `simulator`, as the Node reported it (docs/adr/0039). */
  deviceType?: string | null;
}

export interface LeaseOwner {
  /** What holds the lease: "session", "execution", "user". */
  type: string;
  id: string;
}

/**
 * A device's OS version as an int array, null unless it is dotted numbers: arrays compare
 * component by component, so 17.10 is newer than 17.9, which text would get wrong.
 */
const SDK_PARTS = `(CASE WHEN d.sdk ~ '^[0-9]{1,6}(\\.[0-9]{1,6}){0,5}$'
                        THEN string_to_array(d.sdk, '.')::int[] END)`;

/** The Apple model names of a device class; no other maker's model says what the device is. */
const MODEL_OF_CLASS = { phone: 'iPhone%', tablet: 'iPad%' } as const;

/** Which devices may serve one request: the selectors and access rules of `acquire`. */
export interface DeviceCriteria {
  platform?: string;
  /** Matches devices whose OS version starts with this, e.g. "17" or "17.4". */
  versionPrefix?: string;
  udid?: string;
  /** Device must carry every tag. */
  tags?: string[];
  /** Model and manufacturer as the Node reported them, compared case-insensitively. */
  model?: string;
  manufacturer?: string;
  /** Name of a device group of the organisation: only its devices. */
  group?: string;
  /** Name of a device pool of the organisation: only its devices. */
  pool?: string;
  /**
   * A team id (ADR-0038): on a pool that lists teams, only this team's membership counts for the
   * creator. Being listed on the pool by name still does.
   */
  team?: string | null;
  /** The device's reported capabilities must contain every name; an unknown list never does. */
  capabilities?: string[];
  /** Any one of these devices. */
  udids?: string[];
  /**
   * OS version bounds as dotted numbers. `maxVersion` bounds only the components it names:
   * "17" admits 17.4, "17.3" does not. A device whose version is not dotted numbers never matches.
   */
  minVersion?: string;
  maxVersion?: string;
  /** Only devices of the Node with this name (any case) or id. */
  node?: string;
  /** Only devices of a Node whose name or address contains this text, in any case. */
  nodeHost?: string;
  /** `phone` or `tablet`, told from an Apple model; a device that does not say matches neither. */
  deviceClass?: 'phone' | 'tablet';
  /** Only these devices, by `Device.id`: a session on an SDK lease takes its member's (ADR-0030). */
  deviceIds?: string[];
  /** No device carrying any of these tags. */
  excludeTags?: string[];
  /** The device's name, compared case-insensitively. */
  deviceName?: string;
  /** `real`, `emulator` or `simulator`, as the Node reported it. */
  deviceType?: string;
  /** The device row's `host`, exactly: two Nodes can report one udid. */
  host?: string;
  /**
   * Who asked (docs/adr/0020). A pooled device goes only to a member of its pool, so without a
   * creator no pooled device is granted.
   */
  creator?: { type: string; id: string } | null;
  /** Only this organisation's devices are considered; the lease is stamped with it. */
  organizationId: string;
  /**
   * Reservation owner the caller acts for. Their reserved devices become eligible and are
   * preferred; without it, reserved devices are never granted.
   */
  reservedBy?: string;
  /**
   * Whose kind of reservation `reservedBy` names: `reservation` (a person's or a service
   * account's, the default) or `sdk_lease` (ADR-0030). A name alone never reaches an SDK lease's
   * devices, whoever writes it.
   */
  reservedByType?: 'reservation' | 'sdk_lease';
  /**
   * Never these devices: the ones earlier waiting groups are holding (ADR-0022), which only a
   * request ahead of them in the queue may take.
   */
  excludeDeviceIds?: string[];
  /**
   * Team capacity waiting groups ahead of the request keep (ADR-0046), per team: counted as if
   * those devices were held, so the request cannot take the room a group ahead is waiting for.
   */
  heldTeams?: Record<string, number>;
}

export interface AcquireRequest extends DeviceCriteria {
  owner: LeaseOwner;
  ttlMs: number;
  /**
   * How long the grant is known to last (XEN-132): 0 for a session, whose end is not known. A
   * device booked by anyone whose quiet window opens within it is not granted.
   */
  holdMs?: number;
}

/** One device of a multi-device grant: who holds it and what it must be. */
export interface GroupMember extends Omit<
  DeviceCriteria,
  'organizationId' | 'excludeDeviceIds' | 'heldTeams'
> {
  owner: LeaseOwner;
}

export interface AcquireGroupRequest {
  organizationId: string;
  ttlMs: number;
  /** How long the grant is known to last: an SDK lease's duration; see AcquireRequest.holdMs. */
  holdMs?: number;
  members: GroupMember[];
  excludeDeviceIds?: string[];
  /** Team capacity waiting groups ahead keep (ADR-0046); see DeviceCriteria.heldTeams. */
  heldTeams?: Record<string, number>;
  /**
   * Reserve the devices for this SDK lease instead of leasing them (ADR-0030): RESERVATION rows
   * owned by `sdk_lease:<id>`, with this id as their group, so only a session naming the lease
   * takes one. Members' `owner` and `reservedBy` are then ignored: only free devices are taken.
   */
  sdkLease?: string;
}

/** The lease owner type of an SDK lease's reservations (ADR-0030). */
export const SDK_LEASE_OWNER = 'sdk_lease';

/**
 * Every member's device, in member order; or none, with the free device each member would have
 * taken (null where none was free) so that a waiting group can hold them (ADR-0022). `feasible`
 * says whether the organisation's devices could serve the group at all, busy or not; when they
 * cannot, nothing is offered to hold.
 */
export type AcquireGroupResult =
  | { granted: AcquireResult[] }
  | {
      granted: null;
      feasible: boolean;
      partial: (string | null)[];
      /**
       * The devices were there, but granting them would take a team over its device limit
       * (ADR-0046). Nothing is offered to hold; `feasible` is false when the group alone needs
       * more of a team's devices than its limit.
       */
      quota?: boolean;
      /**
       * With `quota` and `feasible`: the team each member would be charged to (null for none), for
       * the waiting group to keep that capacity against requests behind it (ADR-0046).
       */
      teams?: (string | null)[];
    };

export interface ReserveRequest {
  /** The device must belong to this organisation; the reservation is stamped with it. */
  organizationId: string;
  /** The device by udid; ignored when `deviceId` is given. One of the two is required. */
  udid?: string;
  /** The device row (`Device.id`): two rows may share a udid (XEN-104). */
  deviceId?: string;
  /** Who the device is held for. */
  reservedBy: string;
  /** The holder's actor type (`user`, `service_account`, `bootstrap`); a pooled device needs it. */
  reservedByType?: string;
  /** Only this team counts on a team pool (a key limited to one, ADR-0038). */
  team?: string | null;
  ttlMs: number;
  note?: string;
  /** This booking does not block the reservation: the sweep reserving for it (XEN-132). */
  ignoreBookingId?: string;
  /** Runs inside the grant's transaction once the reservation is made; a throw undoes it. */
  onReserved?: (tx: LeaseTx, reserved: AcquireResult) => Promise<void>;
}

export interface AcquireResult {
  lease: Lease;
  device: LeasedDevice;
}

/**
 * Granting the device would take its team over the team's device limit (ADR-0046). Nothing was
 * granted; the request may be served once one of the team's devices is given back.
 */
export class TeamQuotaError extends Error {
  readonly code = 'quota_exceeded';
  constructor(
    readonly teamId: string,
    readonly limit: number,
    readonly inUse: number,
  ) {
    super(`The team already holds ${inUse} of its ${limit} devices`);
    this.name = 'TeamQuotaError';
  }
}

/**
 * The device could have been reserved but someone else's booking (XEN-132) opens its quiet
 * window before the reservation would end. Nothing was granted.
 */
export class BookedError extends Error {
  readonly code = 'booked';
  constructor(
    readonly deviceId: string,
    readonly startsAt: Date,
  ) {
    super(`The device is booked from ${startsAt.toISOString()}`);
    this.name = 'BookedError';
  }
}

/** The caller no longer holds the lease: wrong token, released, or expired. */
export class LeaseNotHeldError extends Error {
  constructor(
    readonly leaseId: string,
    readonly fencingToken: bigint,
  ) {
    super(`Lease ${leaseId} is not held with fencing token ${fencingToken}`);
    this.name = 'LeaseNotHeldError';
  }
}

/** Carries an error thrown by a caller's callback past the "lost a race" handling unchanged. */
class CallbackError {
  constructor(readonly cause: unknown) {}
}

function isUniqueViolation(err: unknown): boolean {
  const e = err as { meta?: { code?: unknown }; message?: string };
  return String(e?.meta?.code) === '23505' || /23505|unique constraint/i.test(e?.message ?? '');
}

/** The command a Node must list in `supported_commands` for its devices to be cleaned. */
export const CLEANUP_COMMAND = 'device.cleanup';

/**
 * Where a device in CLEANUP goes once it is clean: AVAILABLE, or RESERVED when a reservation is
 * still live for it, so it goes back to its owner rather than to the general pool. Call with the
 * device row locked. Returns `state` unchanged when it is not CLEANUP.
 */
export async function stateAfterCleanupTx(
  tx: LeaseTx,
  deviceId: string,
  state: DeviceState,
): Promise<DeviceState> {
  if (!canTransition(state, DeviceEvent.CLEANUP_SUCCEEDED)) return state;
  let next = transition(state, DeviceEvent.CLEANUP_SUCCEEDED);
  const reserved = await tx.$queryRawUnsafe<{ id: string }[]>(
    `SELECT id FROM device_leases
      WHERE device_id = $1 AND kind = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}`,
    deviceId,
    RESERVATION,
  );
  if (reserved[0] && canTransition(next, DeviceEvent.RESERVE)) {
    next = transition(next, DeviceEvent.RESERVE);
  }
  return next;
}

type Candidate = LeasedDevice &
  Charge & {
    lifecycleState: string;
    /** Several of the creator's teams could be charged, one with a limit (ADR-0046). */
    ambiguous: boolean;
    /** Granting it alone would take its team over the limit. */
    overQuota: boolean;
  };

const deviceOf = (c: LeasedDevice): LeasedDevice => ({
  id: c.id,
  udid: c.udid,
  host: c.host,
  nodeId: c.nodeId,
  platform: c.platform,
  sdk: c.sdk,
  name: c.name,
});

/** Refuse a lone candidate the creator must name a team for, or that its team has no room for. */
function checkCharge(c: Candidate): void {
  if (c.ambiguous) throw new TeamRequiredError();
  if (c.overQuota) throw new TeamQuotaError(c.chargedTeam!, c.teamLimit!, c.teamInUse);
}

/**
 * Whether a request could never be granted without naming its team: devices could serve it, and
 * every one is in a pool several of the creator's teams admit it to, one with a limit (ADR-0046).
 * `possible` is ordered with unambiguous devices first, as `candidatesTx` returns it.
 */
const onlyAmbiguous = (possible: Candidate[]): boolean =>
  possible.length > 0 && possible.every((c) => c.ambiguous);

/** SQL: granting the candidate `xt`/`tu` describe would take its team over the limit. */
const OVER_QUOTA = `(xt.max_devices IS NOT NULL AND NOT tu.counted
                     AND tu.in_use + 1 > xt.max_devices)`;

/**
 * SQL joins on candidate `d` (pool row `pd`): the team granting it is charged to (ADR-0046) and
 * that team's limit and count. A device reserved for the request (its reservation, or its SDK
 * lease) keeps its reservation's team, so it counts once. Each argument is a placeholder.
 */
function chargeJoins(
  actorType: string,
  actorId: string,
  team: string,
  reservedBy: string,
  reservedByType: string,
  /** A jsonb `{ team: n }` placeholder: capacity waiting groups ahead keep (ADR-0046). */
  heldTeams: string,
): string {
  return `
    LEFT JOIN LATERAL (SELECT true AS mine, r.team_id FROM device_leases r
                        WHERE r.device_id = d.id AND r.kind = '${RESERVATION}'
                          AND r.state = 'ACTIVE' AND ${reservedBy}::text IS NOT NULL
                          AND r.owner_id = ${reservedBy} AND r.owner_type = ${reservedByType}
                        LIMIT 1) own ON true
    LEFT JOIN LATERAL (
      SELECT CASE WHEN own.mine THEN own.team_id
                  ELSE ${chargedTeam('pd.pool_id', actorType, actorId, team)} END AS team_id,
             (own.mine IS NULL AND ${teamAmbiguous('pd.pool_id', actorType, actorId, team)})
               AS ambiguous) ch ON true
    LEFT JOIN teams xt ON xt.id = ch.team_id
    LEFT JOIN LATERAL (
      SELECT ${teamDevicesInUse('ch.team_id')}
               + COALESCE((${heldTeams}::jsonb ->> ch.team_id)::int, 0) AS in_use,
             EXISTS (SELECT 1 FROM device_leases xc
                      WHERE xc.team_id = ch.team_id AND xc.device_id = d.id
                        AND xc.state = 'ACTIVE' AND xc.expires_at > ${NOW}) AS counted) tu ON true`;
}

const CHARGE_COLUMNS = `ch.team_id AS "chargedTeam", COALESCE(ch.ambiguous, false) AS ambiguous,
  xt.max_devices AS "teamLimit", tu.in_use AS "teamInUse", tu.counted,
  ${OVER_QUOTA} AS "overQuota"`;

/**
 * A maximum assignment of members to distinct devices, each member's options in order of
 * preference (augmenting paths; groups are small). `null` where a member got none.
 */
export function assignDevices(options: string[][]): (string | null)[] {
  const holder = new Map<string, number>();
  const assigned: (string | null)[] = options.map(() => null);
  const place = (member: number, seen: Set<string>): boolean => {
    // A free device first, so a member keeps its preferred device unless another member needs it.
    const free = options[member].find((d) => !seen.has(d) && !holder.has(d));
    if (free !== undefined) {
      seen.add(free);
      holder.set(free, member);
      assigned[member] = free;
      return true;
    }
    for (const device of options[member]) {
      if (seen.has(device)) continue;
      seen.add(device);
      if (place(holder.get(device)!, seen)) {
        holder.set(device, member);
        assigned[member] = device;
        return true;
      }
    }
    return false;
  };
  for (let member = 0; member < options.length; member++) place(member, new Set());
  return assigned;
}

export class LeaseService {
  private sweepTimer: NodeJS.Timeout | null = null;
  /** How long before a booked slot the device is held for its booker (XEN-132). */
  private readonly bookingQuietMs: number;

  constructor(
    private readonly db: LeaseDb,
    opts: { bookingQuietMs?: number } = {},
  ) {
    this.bookingQuietMs = opts.bookingQuietMs ?? QUIET_MS_DEFAULT;
  }

  /**
   * Grant the least-recently-used matching device, or return null when none is free.
   * Concurrent callers never receive the same device.
   */
  async acquire(request: AcquireRequest): Promise<AcquireResult | null> {
    if (!(request.ttlMs > 0)) throw new Error('ttlMs must be positive');
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.$transaction((tx) => this.acquireTx(tx, request), TX_OPTIONS);
      } catch (err) {
        // The partial unique index is the backstop if two transactions pick one device.
        if (!isUniqueViolation(err) || attempt >= 2) throw err;
      }
    }
  }

  private async acquireTx(tx: LeaseTx, request: AcquireRequest): Promise<AcquireResult | null> {
    // The team locks come first, before any device row is locked (expiring one locks it).
    const locked = await this.lockTeamsTx(tx, request.organizationId, [request]);
    // An overdue lease the sweeper has not reached yet must not block a new grant.
    await this.expireDueTx(tx);
    // A device its team has room for comes first, so this candidate is over the limit only when
    // every one is.
    const [candidate] = await this.candidatesTx(tx, request, 1, false, request.holdMs);
    if (!candidate) {
      // A device of an ambiguous pool is never granted (ADR-0046). When nothing else could ever
      // serve the request, waiting would be in vain: it must name its team. Only a creator in a
      // team with a limit, naming none, can meet such a pool.
      if (locked.length && !request.team) {
        const [any] = await this.candidatesTx(tx, request, 1, true);
        if (any && onlyAmbiguous([any])) throw new TeamRequiredError();
      }
      return null;
    }
    checkCharge(candidate);
    return this.grantTx(tx, candidate, request.owner, request.organizationId, request.ttlMs, null);
  }

  /**
   * Grant every member of a group its own device, or none at all (ADR-0022). One transaction
   * decides: it locks each member's candidates, assigns distinct devices to all members at once
   * (so a broad member never takes the only device a narrow one could use), and inserts every
   * lease or none. Grants of one organisation's groups are serialised by an advisory lock, so two
   * overlapping groups never each lock half of what the other needs and both fail.
   */
  async acquireGroup(request: AcquireGroupRequest): Promise<AcquireGroupResult> {
    if (!(request.ttlMs > 0)) throw new Error('ttlMs must be positive');
    if (request.members.length < 1 || request.members.length > MAX_GROUP_SIZE) {
      throw new Error(`a group has 1 to ${MAX_GROUP_SIZE} members`);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.$transaction(async (tx) => {
          await tx.$queryRawUnsafe(
            `SELECT pg_advisory_xact_lock(hashtext('xenon.lease-group'), hashtext($1))::text`,
            request.organizationId,
          );
          // An SDK lease takes free devices only, never one reserved for anyone.
          const criteria = (member: GroupMember): GroupMember =>
            request.sdkLease ? { ...member, reservedBy: undefined } : member;
          // Lock order: the organisation's group lock, the teams', then device rows (ADR-0046).
          await this.lockTeamsTx(tx, request.organizationId, request.members.map(criteria));
          await this.expireDueTx(tx);
          const candidates: Candidate[][] = [];
          for (const member of request.members) {
            candidates.push(
              await this.candidatesTx(
                tx,
                {
                  ...criteria(member),
                  organizationId: request.organizationId,
                  excludeDeviceIds: request.excludeDeviceIds,
                  heldTeams: request.heldTeams,
                },
                GROUP_CANDIDATES,
                false,
                request.holdMs,
              ),
            );
          }
          const assigned = assignDevices(candidates.map((list) => list.map((d) => d.id)));
          // What each member would be charged: its free device's when every member has one, or
          // else its device in one any-state assignment, once the busy ones come back.
          const charges: Charge[] = request.members.map(
            (_, i) => candidates[i].find((d) => d.id === assigned[i])!,
          );
          let feasible = true;
          if (assigned.some((id) => id === null)) {
            // Hold devices only for a group the organisation's devices could ever serve: one
            // asking for a device that does not exist must not keep the others idle. A device
            // of an ambiguous pool could never serve it either (ADR-0046).
            const possible: Candidate[][] = [];
            for (const member of request.members) {
              const any = await this.candidatesTx(
                tx,
                {
                  ...criteria(member),
                  organizationId: request.organizationId,
                  heldTeams: request.heldTeams,
                },
                GROUP_CANDIDATES,
                true,
              );
              if (onlyAmbiguous(any)) throw new TeamRequiredError();
              possible.push(any.filter((d) => !d.ambiguous));
            }
            // One assignment of distinct devices for every member: charging the free matching's
            // devices and a separate any-state matching's could name one device twice, and the
            // team would count it twice (groupQuota assumes distinct devices). Each member's free
            // device comes first, so the charge follows what it would be granted where it can.
            const ideal = assignDevices(
              possible.map((list, i) => {
                const ids = list.map((d) => d.id);
                const free = assigned[i];
                return free !== null && ids.includes(free)
                  ? [free, ...ids.filter((id) => id !== free)]
                  : ids;
              }),
            );
            feasible = ideal.every((id) => id !== null);
            if (!feasible) return { granted: null, feasible, partial: assigned.map(() => null) };
            for (const [i, id] of ideal.entries()) {
              charges[i] = possible[i].find((d) => d.id === id)!;
            }
          }
          // All or none, within every charged team's limit, the whole group at once. A group over
          // it holds no device; one that could fit keeps its teams' capacity instead.
          const quota = groupQuota(charges);
          if (!quota.within) {
            return {
              granted: null,
              feasible: quota.fits,
              partial: assigned.map(() => null),
              quota: true,
              ...(quota.fits && {
                teams: charges.map((c) =>
                  c.chargedTeam !== null && c.teamLimit !== null && !c.counted
                    ? c.chargedTeam
                    : null,
                ),
              }),
            };
          }
          if (assigned.some((id) => id === null)) {
            return { granted: null, feasible, partial: assigned };
          }
          const chosen = charges as Candidate[];
          // Fresh for every grant: an earlier, failed grant of the same request is a different group.
          // An SDK lease is granted once, so its id is the group's.
          const groupId = request.sdkLease ?? randomUUID();
          const granted: AcquireResult[] = [];
          for (const [i, member] of request.members.entries()) {
            const device = chosen[i];
            granted.push(
              request.sdkLease
                ? await this.reserveForSdkLeaseTx(
                    tx,
                    device,
                    request.sdkLease,
                    request.organizationId,
                    request.ttlMs,
                  )
                : await this.grantTx(
                    tx,
                    device,
                    member.owner,
                    request.organizationId,
                    request.ttlMs,
                    groupId,
                  ),
            );
          }
          return { granted };
        }, TX_OPTIONS);
      } catch (err) {
        if (!isUniqueViolation(err) || attempt >= 2) throw err;
      }
    }
  }

  /**
   * Free devices that may serve `criteria`, best first, locked for this transaction. Rows another
   * transaction holds are skipped, never waited for. With `anyState`, every device of the
   * organisation that matches and that the requester may use, free or not, unlocked.
   * `holdMs` is how long the grant is known to last (XEN-132): a free device someone's booking
   * holds within it is not a candidate.
   */
  private async candidatesTx(
    tx: LeaseTx,
    request: DeviceCriteria,
    limit: number,
    anyState = false,
    holdMs = 0,
  ): Promise<Candidate[]> {
    const tags = request.tags?.length ? JSON.stringify(request.tags) : null;
    const capabilities = request.capabilities?.length ? JSON.stringify(request.capabilities) : null;
    return tx.$queryRawUnsafe<Candidate[]>(
      `SELECT d.id, d.udid, d.host, d.node_id AS "nodeId", d.platform, d.sdk, d.name,
              d."deviceType", d.lifecycle_state AS "lifecycleState", ${CHARGE_COLUMNS}
         FROM "Device" d
         -- Pool membership is by udid within the organisation (docs/adr/0020).
         LEFT JOIN device_pool_devices pd
                ON pd.organization_id = d.organization_id AND pd.udid = d.udid
         ${chargeJoins('$13', '$14', '$31', '$8', '$30', '$32')}
        -- Whether it is free now; with $18 (could it ever serve?) only what it is counts.
        WHERE ($18::boolean OR (
              ((d.lifecycle_state = $1
                AND NOT EXISTS (SELECT 1 FROM device_leases r
                                 WHERE r.device_id = d.id AND r.kind = '${RESERVATION}'
                                   AND r.state = 'ACTIVE'
                                   AND ($8::text IS NULL OR r.owner_id <> $8
                                        OR r.owner_type <> $30))
                -- A booking's quiet window (XEN-132), the booker's own included: only the sweep
                -- takes the device then. A device reserved for the requester (below) stays theirs.
                AND NOT ${bookedAheadSql({ device: 'd.id', horizonMs: '$33', quietMs: '$34' })})
            OR ($8::text IS NOT NULL AND d.lifecycle_state = '${DeviceState.RESERVED}'
                AND EXISTS (SELECT 1 FROM device_leases r
                             WHERE r.device_id = d.id AND r.kind = '${RESERVATION}'
                               AND r.state = 'ACTIVE' AND r.owner_id = $8
                               AND r.owner_type = $30)))
          -- Unplugged, not ready, or its Node is gone: never handed out, whatever its lifecycle.
          AND d.connection_state = '${ConnectionState.CONNECTED}'
          -- Still holds an earlier session's data (ADR-0013): never handed out.
          AND d.cleanup_id IS NULL
          -- Its Node is draining or revoked (ADR-0063): nothing new is granted on it.
          AND ${nodeTakesWork('d')}
          -- Another row of the same phone has a claim on it (XEN-104): never handed out.
          AND ${noDuplicateClaim('d')}
          AND NOT EXISTS (SELECT 1 FROM device_leases l
                           WHERE l.device_id = d.id AND l.kind = $7 AND l.state = 'ACTIVE')
          AND NOT (d.id = ANY($16::text[]))
          -- Several of the creator's teams could be charged, one with a limit (ADR-0046): never
          -- granted, so the request waits for another device; refused only when no other exists.
          AND NOT COALESCE(ch.ambiguous, false)))
          AND ($2::text IS NULL OR lower(d.platform) = lower($2))
          AND ($3::text IS NULL OR starts_with(d.sdk, $3))
          AND ($4::text IS NULL OR d.udid = $4)
          AND d.organization_id = $5
          AND ($6::text IS NULL OR CASE WHEN pg_input_is_valid(d.tags, 'jsonb')
                                        THEN d.tags::jsonb @> $6::jsonb ELSE false END)
          AND ($9::text IS NULL OR lower(d.model) = lower($9))
          AND ($10::text IS NULL OR lower(d.manufacturer) = lower($10))
          AND ($11::text IS NULL OR EXISTS (
                SELECT 1 FROM device_group_devices gd
                  JOIN device_groups g ON g.id = gd.group_id
                 WHERE g.organization_id = $5 AND g.name = $11
                   AND gd.organization_id = d.organization_id AND gd.udid = d.udid))
          AND ($12::text IS NULL OR pd.pool_id = (SELECT p.id FROM device_pools p
                                                   WHERE p.organization_id = $5 AND p.name = $12))
          -- A pooled device only ever goes to a member of its pool, whatever else was asked.
          -- Listed on it, or in a team it lists (only the request's team, when it names one).
          AND (pd.pool_id IS NULL OR ${poolAllows('pd.pool_id', '$13', '$14', '$31')})
          -- Unknown capabilities (an older Node) never match a request that names some.
          AND ($15::text IS NULL OR CASE WHEN pg_input_is_valid(d.reported_capabilities, 'jsonb')
                                         THEN d.reported_capabilities::jsonb @> $15::jsonb
                                         ELSE false END)
          AND ($19::text[] IS NULL OR d.udid = ANY($19::text[]))
          AND ($20::text IS NULL OR ${SDK_PARTS} >= string_to_array($20, '.')::int[])
          AND ($21::text IS NULL OR (${SDK_PARTS})[1:cardinality(string_to_array($21, '.'))]
                                      <= string_to_array($21, '.')::int[])
          AND ($22::text IS NULL OR EXISTS (
                SELECT 1 FROM nodes n
                 WHERE n.id = d.node_id AND (n.id = $22 OR lower(n.name) = lower($22))))
          AND ($23::text IS NULL OR EXISTS (
                SELECT 1 FROM nodes n
                 WHERE n.id = d.node_id
                   AND position(lower($23) in lower(concat_ws(' ', n.name, n.host, d.host))) > 0))
          AND ($24::text IS NULL OR COALESCE(d.model ILIKE $24, false))
          AND ($25::text[] IS NULL OR d.id = ANY($25::text[]))
          -- Malformed tags carry no tag, so they exclude nothing.
          AND ($26::text[] IS NULL OR NOT CASE WHEN pg_input_is_valid(d.tags, 'jsonb')
                                                 AND jsonb_typeof(d.tags::jsonb) = 'array'
                                               THEN d.tags::jsonb ?| $26::text[] ELSE false END)
          AND ($27::text IS NULL OR lower(d.name) = lower($27))
          AND ($28::text IS NULL OR lower(d."deviceType") = lower($28))
          AND ($29::text IS NULL OR d.host = $29)
        -- Unambiguous before ambiguous, then one its team has room for before one it has not
        -- (ADR-0046).
        ORDER BY COALESCE(ch.ambiguous, false) ASC, ${OVER_QUOTA} ASC,
                 (d.lifecycle_state = '${DeviceState.RESERVED}') DESC,
                 -- A device booked soon goes last, so the queue keeps flowing (XEN-132); the
                 -- requester's own reserved device still comes first.
                 ${bookedSoonSql('d.id')} ASC,
                 -- Members get their pool's devices only once the shared ones are taken.
                 (pd.pool_id IS NULL) DESC,
                 d.last_leased_at ASC NULLS FIRST, d.udid ASC
        LIMIT $17
        ${anyState ? '' : 'FOR UPDATE OF d SKIP LOCKED'}`,
      DeviceState.AVAILABLE,
      request.platform ?? null,
      request.versionPrefix ?? null,
      request.udid ?? null,
      request.organizationId,
      tags,
      OWNERSHIP,
      request.reservedBy ?? null,
      request.model ?? null,
      request.manufacturer ?? null,
      request.group ?? null,
      request.pool ?? null,
      request.creator?.type ?? null,
      request.creator?.id ?? null,
      capabilities,
      request.excludeDeviceIds ?? [],
      limit,
      anyState,
      request.udids?.length ? request.udids : null,
      request.minVersion ?? null,
      request.maxVersion ?? null,
      request.node ?? null,
      request.nodeHost ?? null,
      request.deviceClass ? MODEL_OF_CLASS[request.deviceClass] : null,
      request.deviceIds ?? null,
      request.excludeTags?.length ? request.excludeTags : null,
      request.deviceName ?? null,
      request.deviceType ?? null,
      request.host ?? null,
      request.reservedByType ?? 'reservation',
      request.team ?? null,
      request.heldTeams ? JSON.stringify(request.heldTeams) : null,
      Math.max(0, Math.ceil(holdMs)),
      this.bookingQuietMs,
    );
  }

  /**
   * Reserve a locked, free candidate for an SDK lease (ADR-0030) and move it to RESERVED. The
   * owner and group are the lease's id, so the members renew and end together, and a session
   * takes the device only when it names the lease (`reservedBy` = the lease id).
   */
  private async reserveForSdkLeaseTx(
    tx: LeaseTx,
    candidate: Candidate,
    sdkLeaseId: string,
    organizationId: string,
    ttlMs: number,
  ): Promise<AcquireResult> {
    const device = deviceOf(candidate);
    const [lease] = await tx.$queryRawUnsafe<Lease[]>(
      `INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                                  organization_id, expires_at, group_id, team_id)
       VALUES (gen_random_uuid()::text, $1, $2, 'ACTIVE', $3, $4, $5,
               ${NOW} + ($6::double precision * interval '1 millisecond'), $4, $7)
       RETURNING ${LEASE_COLUMNS}`,
      device.id,
      RESERVATION,
      SDK_LEASE_OWNER,
      sdkLeaseId,
      organizationId,
      ttlMs,
      candidate.chargedTeam,
    );
    await deviceCauseTx(tx, {
      cause: 'reservation.created',
      event: DeviceEvent.RESERVE,
      ref: lease.id,
      reason: `${SDK_LEASE_OWNER}:${sdkLeaseId}`,
    });
    await tx.$queryRawUnsafe(
      `UPDATE "Device" SET lifecycle_state = $2, "updatedAt" = ${NOW} WHERE id = $1`,
      device.id,
      transition(candidate.lifecycleState as DeviceState, DeviceEvent.RESERVE),
    );
    log.info(`Reserved device ${device.udid} for SDK lease ${sdkLeaseId}`);
    return { lease, device };
  }

  /** Insert the ownership lease for a locked candidate and move the device to its leased state. */
  private async grantTx(
    tx: LeaseTx,
    candidate: Candidate,
    owner: LeaseOwner,
    organizationId: string,
    ttlMs: number,
    groupId: string | null,
  ): Promise<AcquireResult> {
    const device = deviceOf(candidate);
    const [lease] = await tx.$queryRawUnsafe<Lease[]>(
      `INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id,
                                  organization_id, expires_at, group_id, team_id)
       VALUES (gen_random_uuid()::text, $1, $2, 'ACTIVE', $3, $4, $5,
               ${NOW} + ($6::double precision * interval '1 millisecond'), $7, $8)
       RETURNING ${LEASE_COLUMNS}`,
      device.id,
      OWNERSHIP,
      owner.type,
      owner.id,
      organizationId,
      ttlMs,
      groupId,
      candidate.chargedTeam,
    );
    await deviceCauseTx(tx, {
      cause: 'lease.acquired',
      event: DeviceEvent.LEASE,
      ref: lease.id,
      reason: `${owner.type}:${owner.id}`,
    });
    // Updating the device row in the same transaction is what makes a concurrent acquire,
    // which locked this row after we committed, re-check its state and skip it.
    await tx.$queryRawUnsafe(
      `UPDATE "Device" SET lifecycle_state = $2, last_leased_at = ${NOW}, "updatedAt" = ${NOW}
        WHERE id = $1`,
      device.id,
      transition(candidate.lifecycleState as DeviceState, DeviceEvent.LEASE),
    );
    log.info(
      `Leased device ${device.udid} to ${owner.type}:${owner.id} (token ${lease.fencingToken})`,
    );
    return { lease, device };
  }

  /**
   * Set one device aside for an owner. Returns null when the device is unknown, in use, or
   * already reserved. The device stays RESERVED between that owner's sessions until the
   * reservation is released or runs out. Throws TeamQuotaError when the device would take the
   * team it is charged to over its limit, counting the capacity waiting groups keep, and
   * TeamRequiredError when the team must be named (ADR-0046). Throws BookedError when the device
   * was otherwise free to reserve but someone else's booking opens its quiet window before the
   * reservation would end (XEN-132).
   */
  async reserve(request: ReserveRequest): Promise<AcquireResult | null> {
    if (!(request.ttlMs > 0)) throw new Error('ttlMs must be positive');
    if (request.deviceId === undefined && request.udid === undefined) {
      throw new Error('a device id or udid is required');
    }
    const creator = request.reservedByType
      ? { type: request.reservedByType, id: request.reservedBy }
      : null;
    try {
      return await this.db.$transaction(async (tx) => {
        await this.lockTeamsTx(tx, request.organizationId, [{ creator, team: request.team }]);
        await this.expireDueTx(tx);
        // A reservation waits in no line, so it comes after every waiting group: the team
        // capacity they keep counts as held, as for an SDK lease asked now (ADR-0046). Read
        // under the team locks, by SessionQueue.heldTeamsInOrg's rule.
        const [held] = await tx.$queryRawUnsafe<{ teams: Record<string, number> | null }[]>(
          `SELECT jsonb_object_agg(team_id, n) AS teams
             FROM (SELECT held_team_id AS team_id, count(*)::int AS n FROM session_requests
                    WHERE organization_id = $1 AND held_team_id IS NOT NULL
                      AND state IN ('QUEUED', 'DISPATCHING') AND deadline_at > ${NOW}
                    GROUP BY held_team_id) h`,
          request.organizationId,
        );
        const candidates = await tx.$queryRawUnsafe<Candidate[]>(
          `SELECT d.id, d.udid, d.host, d.node_id AS "nodeId", d.platform, d.sdk, d.name,
                  d."deviceType", d.lifecycle_state AS "lifecycleState", ${CHARGE_COLUMNS}
             FROM "Device" d
             LEFT JOIN device_pool_devices pd
                    ON pd.organization_id = d.organization_id AND pd.udid = d.udid
             -- The device has no live lease, so nothing is reserved for anyone on it yet.
             ${chargeJoins('$4', '$5', '$6', 'NULL', 'NULL', '$7')}
            WHERE (CASE WHEN $8::text IS NOT NULL THEN d.id = $8 ELSE d.udid = $1 END)
              AND d.lifecycle_state = $2 AND d.organization_id = $3
              AND d.connection_state = '${ConnectionState.CONNECTED}'
              AND d.cleanup_id IS NULL
              AND ${nodeTakesWork('d')}
              -- The duplicate-identity rule of acquire (XEN-104).
              AND ${noDuplicateClaim('d')}
              -- The pool rule of acquire: a pooled device is reserved only for a member.
              AND NOT EXISTS (
                    SELECT 1 FROM device_pool_devices pd
                     WHERE pd.organization_id = d.organization_id AND pd.udid = d.udid
                       AND NOT ${poolAllows('pd.pool_id', '$4', '$5', '$6')})
              AND NOT EXISTS (SELECT 1 FROM device_leases l
                               WHERE l.device_id = d.id AND l.state = 'ACTIVE')
            LIMIT 1
              FOR UPDATE OF d`,
          // Wait for the row rather than SKIP LOCKED: this names one device, so skipping it while
          // a reconcile briefly holds the row would report a free device as busy.
          request.udid ?? null,
          DeviceState.AVAILABLE,
          request.organizationId,
          request.reservedByType ?? null,
          request.reservedBy,
          request.team ?? null,
          held?.teams ? JSON.stringify(held.teams) : null,
          request.deviceId ?? null,
        );
        if (!candidates[0]) return null;
        checkCharge(candidates[0]);
        // Someone else's booking whose quiet window the reservation would reach (XEN-132). Read
        // in a statement of its own, after the row lock is held: BookingService inserts under
        // the same lock, and a statement that waited for it still reads its pre-wait snapshot.
        const [bk] = await tx.$queryRawUnsafe<{ startsAt: Date | null }[]>(
          `SELECT ${bookedAheadStartSql({
            device: '$1',
            horizonMs: '$2',
            quietMs: '$3',
            exceptOwnerType: '$4',
            exceptOwnerId: '$5',
            exceptBookingId: '$6',
          })} AS "startsAt"`,
          candidates[0].id,
          Math.max(0, Math.ceil(request.ttlMs)),
          this.bookingQuietMs,
          // Never NULL: a NULL type would let the owner id alone match a booker.
          request.reservedByType ?? '',
          request.reservedBy,
          request.ignoreBookingId ?? null,
        );
        if (bk?.startsAt) throw new BookedError(candidates[0].id, bk.startsAt);
        const device = deviceOf(candidates[0]);
        const [lease] = await tx.$queryRawUnsafe<Lease[]>(
          `INSERT INTO device_leases (id, device_id, kind, state, owner_type, owner_id, note,
                                      organization_id, expires_at, team_id)
           VALUES (gen_random_uuid()::text, $1, $2, 'ACTIVE', 'reservation', $3, $4, $6,
                   ${NOW} + ($5::double precision * interval '1 millisecond'), $7)
           RETURNING ${LEASE_COLUMNS}`,
          device.id,
          RESERVATION,
          request.reservedBy,
          request.note ?? null,
          request.ttlMs,
          request.organizationId,
          candidates[0].chargedTeam,
        );
        await deviceCauseTx(tx, {
          cause: 'reservation.created',
          event: DeviceEvent.RESERVE,
          ref: lease.id,
          reason: request.note ?? null,
        });
        await tx.$queryRawUnsafe(
          `UPDATE "Device" SET lifecycle_state = $2, "updatedAt" = ${NOW} WHERE id = $1`,
          device.id,
          transition(DeviceState.AVAILABLE, DeviceEvent.RESERVE),
        );
        log.info(`Reserved device ${device.udid} for ${request.reservedBy}`);
        const reserved = { lease, device };
        try {
          await request.onReserved?.(tx, reserved);
        } catch (err) {
          // Not a lost race, whatever it says: the caller's own error, passed through as it is.
          throw new CallbackError(err);
        }
        return reserved;
      }, TX_OPTIONS);
    } catch (err) {
      if (err instanceof CallbackError) throw err.cause;
      // Lost a race for the same device: it is reserved, just not by this caller.
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  /**
   * The start of the first booking of the device whose quiet window opens within `untilMs` from
   * now, or null (XEN-132): anyone's but `owner`'s, or anyone's at all when `owner` is null. The
   * extend paths ask it before carrying a reservation or SDK lease forward: nothing whose end is
   * known may reach into a slot the sweep cannot take it over for.
   */
  async bookingBlocks(
    orgId: string,
    deviceId: string,
    untilMs: number,
    owner: { type: string; id: string } | null,
  ): Promise<Date | null> {
    const [row] = await this.db.$queryRawUnsafe<{ startsAt: Date | null }[]>(
      `SELECT ${bookedAheadStartSql({
        device: 'd.id',
        horizonMs: '$3',
        quietMs: '$4',
        ...(owner && { exceptOwnerType: '$5', exceptOwnerId: '$6' }),
      })} AS "startsAt"
         FROM "Device" d WHERE d.id = $2 AND d.organization_id = $1`,
      orgId,
      deviceId,
      Math.max(0, Math.ceil(untilMs)),
      this.bookingQuietMs,
      ...(owner ? [owner.type, owner.id] : []),
    );
    return row?.startsAt ?? null;
  }

  /**
   * Take the count lock of every team with a device limit that a grant to these requests could
   * be charged to (ADR-0046), in id order so two grants never wait on each other crosswise. It
   * must come before any device row is locked (expiring a lease locks one): a grant holds its
   * teams' locks while it locks rows. A limit set after this read is not locked by this grant.
   */
  private async lockTeamsTx(
    tx: LeaseTx,
    organizationId: string,
    requests: { creator?: { type: string; id: string } | null; team?: string | null }[],
  ): Promise<string[]> {
    const teams = new Set<string>();
    const asked = new Set<string>();
    for (const r of requests) {
      const key = JSON.stringify([r.creator?.type, r.creator?.id, r.team ?? null]);
      if (asked.has(key)) continue;
      asked.add(key);
      const rows = await tx.$queryRawUnsafe<{ id: string }[]>(
        `SELECT t.id FROM teams t
          WHERE t.organization_id = $1 AND t.max_devices IS NOT NULL
            AND CASE WHEN $4::text IS NOT NULL THEN t.id = $4
                     ELSE EXISTS (SELECT 1 FROM team_members m
                                   WHERE m.team_id = t.id
                                     AND m.actor_type = $2 AND m.actor_id = $3) END`,
        organizationId,
        r.creator?.type ?? null,
        r.creator?.id ?? null,
        r.team ?? null,
      );
      for (const row of rows) teams.add(row.id);
    }
    if (!teams.size) return [];
    // Locked by key, in key order and each key once: two teams whose ids hash alike share a lock,
    // and taking it twice, or in another order than a concurrent grant, would deadlock.
    const keys = await tx.$queryRawUnsafe<{ key: number }[]>(
      `SELECT DISTINCT hashtext(id) AS key FROM unnest($1::text[]) AS id ORDER BY key`,
      [...teams],
    );
    for (const { key } of keys) await tx.$queryRawUnsafe(TEAM_QUOTA_LOCK, key);
    return [...teams];
  }

  /**
   * Whether a request by `creator` that names no team, for the pool named `pool` or the device
   * `udid`, must name one: a pool it could be served from would charge one of several of the
   * creator's teams, at least one with a device limit (ADR-0046). Read before a request is
   * queued; the grant decides again.
   */
  async teamRequired(
    organizationId: string,
    creator: { type: string; id: string },
    where: { pool?: string; udid?: string },
  ): Promise<boolean> {
    const [row] = await this.db.$queryRawUnsafe<{ required: boolean }[]>(
      `SELECT EXISTS (
         SELECT 1 FROM device_pools p
          WHERE p.organization_id = $1
            AND ($4::text IS NULL OR p.name = $4)
            AND ($5::text IS NULL OR EXISTS (
                  SELECT 1 FROM device_pool_devices pd
                   WHERE pd.pool_id = p.id AND pd.organization_id = $1 AND pd.udid = $5))
            AND ${teamAmbiguous('p.id', '$2', '$3', 'NULL')})
         -- The creator's own reservation of the device decides its team (ADR-0046, rule 1).
         AND NOT ($5::text IS NOT NULL AND EXISTS (
               SELECT 1 FROM "Device" d JOIN device_leases r ON r.device_id = d.id
                WHERE d.organization_id = $1 AND d.udid = $5
                  AND r.kind = '${RESERVATION}' AND r.state = 'ACTIVE' AND r.expires_at > ${NOW}
                  AND r.owner_type = 'reservation' AND r.owner_id = $3)) AS required`,
      organizationId,
      creator.type,
      creator.id,
      where.pool ?? null,
      where.udid ?? null,
    );
    return row?.required === true;
  }

  /** The device limits of these teams of the organisation; a team without one is left out. */
  async teamLimits(organizationId: string, teamIds: string[]): Promise<Map<string, number>> {
    if (!teamIds.length) return new Map();
    const rows = await this.db.$queryRawUnsafe<{ id: string; limit: number }[]>(
      `SELECT id, max_devices AS "limit" FROM teams
        WHERE organization_id = $1 AND id = ANY($2::text[]) AND max_devices IS NOT NULL`,
      organizationId,
      teamIds,
    );
    return new Map(rows.map((r) => [r.id, r.limit]));
  }

  /**
   * Extend a lease the caller still holds. Throws LeaseNotHeldError otherwise. A lease of a
   * multi-device grant extends the whole group or nothing: once one member has run out, none can
   * be renewed (ADR-0022).
   */
  async renew(leaseId: string, fencingToken: bigint, ttlMs: number): Promise<Lease> {
    if (!(ttlMs > 0)) throw new Error('ttlMs must be positive');
    return this.db.$transaction(async (tx) => {
      const [own] = await tx.$queryRawUnsafe<{ groupId: string | null }[]>(
        `SELECT group_id AS "groupId" FROM device_leases WHERE id = $1 AND fencing_token = $2`,
        leaseId,
        fencingToken,
      );
      if (!own) throw new LeaseNotHeldError(leaseId, fencingToken);
      if (own.groupId) {
        const members = await this.lockGroupTx(tx, own.groupId);
        if (members.some((m) => !m.live)) throw new LeaseNotHeldError(leaseId, fencingToken);
      }
      const rows = await tx.$queryRawUnsafe<Lease[]>(
        `UPDATE device_leases
            SET renewed_at = ${NOW},
                expires_at = ${NOW} + ($3::double precision * interval '1 millisecond')
          WHERE ((id = $1 AND fencing_token = $2) OR group_id = $4)
            AND state = 'ACTIVE' AND expires_at > ${NOW}
          RETURNING ${LEASE_COLUMNS}`,
        leaseId,
        fencingToken,
        ttlMs,
        own.groupId,
      );
      const renewed = rows.find((l) => l.id === leaseId);
      if (!renewed) throw new LeaseNotHeldError(leaseId, fencingToken);
      return renewed;
    }, TX_OPTIONS);
  }

  /**
   * Lock every lease of a group, in id order so that two transactions on one group never wait
   * on each other crosswise. Says which are still live.
   */
  private async lockGroupTx(
    tx: LeaseTx,
    groupId: string,
  ): Promise<{ id: string; live: boolean }[]> {
    return tx.$queryRawUnsafe<{ id: string; live: boolean }[]>(
      `SELECT id, (state = 'ACTIVE' AND expires_at > ${NOW}) AS live
         FROM device_leases WHERE group_id = $1 ORDER BY id FOR UPDATE`,
      groupId,
    );
  }

  /**
   * Give the device back. Returns false when this exact lease was already ended (safe to
   * retry); throws LeaseNotHeldError when the token does not match the lease.
   *
   * An ownership lease's device then goes through cleanup (ADR-0013) unless `cleanup` is false,
   * which is only for a lease whose holder never received it (a failed or abandoned grant).
   */
  async release(
    leaseId: string,
    fencingToken: bigint,
    reason = 'released',
    options: { cleanup?: boolean } = {},
  ): Promise<boolean> {
    return this.db.$transaction(async (tx) => {
      const [own] = await tx.$queryRawUnsafe<{ groupId: string | null }[]>(
        `SELECT group_id AS "groupId" FROM device_leases WHERE id = $1 AND fencing_token = $2`,
        leaseId,
        fencingToken,
      );
      if (!own) throw new LeaseNotHeldError(leaseId, fencingToken);
      // Ending one lease of a multi-device grant ends all of them (ADR-0022).
      if (own.groupId) await this.lockGroupTx(tx, own.groupId);
      const ended = await tx.$queryRawUnsafe<{ id: string; deviceId: string; kind: LeaseKind }[]>(
        `UPDATE device_leases
            SET state = 'RELEASED', released_at = ${NOW}, release_reason = $3
          WHERE ((id = $1 AND fencing_token = $2) OR group_id = $4) AND state = 'ACTIVE'
          RETURNING id, device_id AS "deviceId", kind`,
        leaseId,
        fencingToken,
        reason,
        own.groupId,
      );
      if (!ended.some((l) => l.id === leaseId)) {
        // Already ended; its group (if any) ended with it, but finish any member left behind.
        await this.freeAllTx(tx, ended, reason, 'released', options.cleanup ?? true);
        return false;
      }
      await this.freeAllTx(tx, ended, reason, 'released', options.cleanup ?? true);
      return true;
    }, TX_OPTIONS);
  }

  /** Free the devices of leases just ended, in device order (the lock order of every path). */
  private async freeAllTx(
    tx: LeaseTx,
    ended: { id: string; deviceId: string; kind: LeaseKind }[],
    reason: string,
    how: 'released' | 'ended',
    cleanup = true,
  ): Promise<void> {
    for (const lease of [...ended].sort((a, b) => a.deviceId.localeCompare(b.deviceId))) {
      await this.freeDeviceTx(tx, lease.deviceId, lease.kind, {
        cause: `${lease.kind === RESERVATION ? 'reservation' : 'lease'}.${how}`,
        ref: lease.id,
        reason,
        cleanup,
      });
    }
  }

  /** True while `fencingToken` is the live owner of the device. The check Nodes rely on. */
  async isCurrent(deviceId: string, fencingToken: bigint): Promise<boolean> {
    const rows = await this.db.$queryRawUnsafe<{ id: string }[]>(
      `SELECT id FROM device_leases l
        WHERE device_id = $1 AND fencing_token = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}
          AND ${groupIntact('l')}`,
      deviceId,
      fencingToken,
    );
    return rows.length > 0;
  }

  async getActiveLease(deviceId: string, kind: LeaseKind = OWNERSHIP): Promise<Lease | null> {
    const rows = await this.db.$queryRawUnsafe<Lease[]>(
      `SELECT ${LEASE_COLUMNS} FROM device_leases l
        WHERE device_id = $1 AND kind = $2 AND state = 'ACTIVE' AND expires_at > ${NOW}
          AND ${groupIntact('l')}`,
      deviceId,
      kind,
    );
    return rows[0] ?? null;
  }

  /** Every live lease of a kind in an organisation, with its device, soonest to expire first. */
  async listActive(
    orgId: string,
    kind: LeaseKind,
    udid?: string,
    /** Only leases of this owner type: reservations are `reservation`, SDK leases `sdk_lease`. */
    ownerType?: string,
  ): Promise<AcquireResult[]> {
    const rows = await this.db.$queryRawUnsafe<(Lease & { device: LeasedDevice })[]>(
      `SELECT ${leaseColumns('l.')}, ${DEVICE_JSON} AS device
         FROM device_leases l JOIN "Device" d ON d.id = l.device_id
        WHERE l.kind = $1 AND l.state = 'ACTIVE' AND l.expires_at > ${NOW}
          AND ${groupIntact('l')}
          AND ($2::text IS NULL OR d.udid = $2) AND l.organization_id = $3
          AND ($4::text IS NULL OR l.owner_type = $4)
        ORDER BY l.expires_at ASC`,
      kind,
      udid ?? null,
      orgId,
      ownerType ?? null,
    );
    return rows.map(({ device, ...lease }) => ({ lease, device }));
  }

  /**
   * The live leases of one group in an organisation, with their devices; none once any member
   * has ended (ADR-0022), since the group ends whole.
   */
  async listGroup(orgId: string, groupId: string): Promise<AcquireResult[]> {
    const rows = await this.db.$queryRawUnsafe<(Lease & { device: LeasedDevice })[]>(
      `SELECT ${leaseColumns('l.')}, ${DEVICE_JSON} AS device
         FROM device_leases l JOIN "Device" d ON d.id = l.device_id
        WHERE l.group_id = $1 AND l.organization_id = $2
          AND l.state = 'ACTIVE' AND l.expires_at > ${NOW} AND ${groupIntact('l')}`,
      groupId,
      orgId,
    );
    return rows.map(({ device, ...lease }) => ({ lease, device }));
  }

  /** Replace the note on a lease the caller holds. */
  async annotate(leaseId: string, fencingToken: bigint, note: string | null): Promise<void> {
    await this.db.$queryRawUnsafe(
      `UPDATE device_leases SET note = $3
        WHERE id = $1 AND fencing_token = $2 AND state = 'ACTIVE'`,
      leaseId,
      fencingToken,
      note,
    );
  }

  /**
   * The live lease an owner holds in an organisation, with its device. Survives Hub restarts:
   * read from the DB.
   */
  async findActiveByOwner(orgId: string, owner: LeaseOwner): Promise<AcquireResult | null> {
    const rows = await this.db.$queryRawUnsafe<(Lease & { device: LeasedDevice })[]>(
      `SELECT ${leaseColumns('l.')}, ${DEVICE_JSON} AS device
         FROM device_leases l JOIN "Device" d ON d.id = l.device_id
        WHERE l.owner_type = $1 AND l.owner_id = $2 AND l.kind = $3
          AND l.state = 'ACTIVE' AND l.expires_at > ${NOW} AND l.organization_id = $4
          AND ${groupIntact('l')}
        ORDER BY l.fencing_token DESC
        LIMIT 1`,
      owner.type,
      owner.id,
      OWNERSHIP,
      orgId,
    );
    if (!rows[0]) return null;
    const { device, ...lease } = rows[0];
    return { lease, device };
  }

  /** End every overdue lease and free its device. Returns how many were expired. */
  async expireDue(): Promise<number> {
    const expired = await this.db.$transaction((tx) => this.expireDueTx(tx), TX_OPTIONS);
    return expired + (await this.endLeasesOnRevokedNodes());
  }

  /**
   * A grant that began before its Node was revoked can land after the revocation ended the Node's
   * leases (ADR-0063): the sweep ends what is left.
   */
  private async endLeasesOnRevokedNodes(): Promise<number> {
    return this.db.$transaction(async (tx) => {
      const nodes = await tx.$queryRawUnsafe<{ id: string }[]>(
        `SELECT DISTINCT d.node_id AS id
           FROM device_leases l
           JOIN "Device" d ON d.id = l.device_id
           JOIN nodes n ON n.id = d.node_id
          WHERE l.state = 'ACTIVE' AND n.revoked_at IS NOT NULL
          ORDER BY id`,
      );
      let ended = 0;
      for (const { id } of nodes) {
        ended += await this.endNodeLeasesTx(tx, id, 'node_revoked', null);
      }
      return ended;
    }, TX_OPTIONS);
  }

  /**
   * End every active lease on a Node's devices that belongs to an organisation other than
   * `orgId`, inside the caller's transaction, freeing each device through the state machine.
   * Used when a Node (and so its devices) moves organisation: a lease must never belong to a
   * different organisation than its device. Returns how many ended.
   */
  async endOutsideOrgTx(
    tx: LeaseTx,
    nodeId: string,
    orgId: string,
    reason = 'organization_changed',
  ): Promise<number> {
    return this.endNodeLeasesTx(tx, nodeId, reason, orgId);
  }

  /**
   * End every lease on a Node's devices: the Node has been revoked (ADR-0063). Call it only once
   * the revocation is committed, so that no grant starting from now on takes one of its devices.
   * What began before and lands later is ended by `expireDue`.
   */
  async endForRevokedNode(nodeId: string): Promise<number> {
    // A grant already under way holds its device's row lock until it commits, and its lease is
    // invisible until then: wait for every one of them first. On its own, so the locks are given
    // straight back and the order of the transaction below stays lease before device.
    await this.db.$transaction(
      (tx) =>
        tx.$queryRawUnsafe(
          `SELECT id FROM "Device" WHERE node_id = $1 ORDER BY id FOR UPDATE`,
          nodeId,
        ),
      TX_OPTIONS,
    );
    return this.db.$transaction(
      (tx) => this.endNodeLeasesTx(tx, nodeId, 'node_revoked', null),
      TX_OPTIONS,
    );
  }

  /** The Node's active leases, or only those of organisations other than `keepOrgId`. */
  private async endNodeLeasesTx(
    tx: LeaseTx,
    nodeId: string,
    reason: string,
    keepOrgId: string | null,
  ): Promise<number> {
    const ended = await tx.$queryRawUnsafe<{ id: string; deviceId: string; kind: LeaseKind }[]>(
      `WITH node_leases AS (
         SELECT l.id FROM device_leases l JOIN "Device" d ON d.id = l.device_id
          WHERE d.node_id = $1 AND l.state = 'ACTIVE'
            AND ($2::text IS NULL OR l.organization_id <> $2)
            FOR UPDATE OF l)
       UPDATE device_leases l
          SET state = 'RELEASED', released_at = ${NOW}, release_reason = $3
         FROM node_leases f
        WHERE l.id = f.id
        RETURNING l.id, l.device_id AS "deviceId", l.kind`,
      nodeId,
      keepOrgId,
      reason,
    );
    // A multi-device grant ends whole (ADR-0022): its members on other Nodes end too.
    const siblings = ended.length
      ? await tx.$queryRawUnsafe<{ id: string; deviceId: string; kind: LeaseKind }[]>(
          `UPDATE device_leases
              SET state = 'RELEASED', released_at = ${NOW}, release_reason = $2
            WHERE state = 'ACTIVE' AND group_id IN (SELECT group_id FROM device_leases
                                                     WHERE id = ANY($1::text[])
                                                       AND group_id IS NOT NULL)
            RETURNING id, device_id AS "deviceId", kind`,
          ended.map((l) => l.id),
          reason,
        )
      : [];
    await this.freeAllTx(tx, [...ended, ...siblings], reason, 'ended');
    for (const lease of [...ended, ...siblings]) {
      log.warn(`${lease.kind} lease ${lease.id} on device ${lease.deviceId} ended: ${reason}`);
    }
    return ended.length + siblings.length;
  }

  private async expireDueTx(tx: LeaseTx): Promise<number> {
    // SKIP LOCKED lets several Hub processes sweep at once without waiting on each other.
    // A live member of a multi-device grant whose group has lost a member is due as well
    // (ADR-0022): the group ends whole. Members share one expiry, so normally all are due at once.
    const expired = await tx.$queryRawUnsafe<
      { id: string; deviceId: string; kind: LeaseKind; reason: string }[]
    >(
      `WITH due AS (
         SELECT a.id FROM device_leases a
          WHERE a.state = 'ACTIVE'
            AND (a.expires_at <= ${NOW}
                 OR (a.group_id IS NOT NULL AND NOT ${groupIntact('a')}))
            FOR UPDATE SKIP LOCKED)
       UPDATE device_leases l
          SET state = 'EXPIRED', released_at = ${NOW},
              release_reason = CASE WHEN l.expires_at <= ${NOW} THEN 'expired'
                                    ELSE 'group_member_ended' END
         FROM due
        WHERE l.id = due.id
        RETURNING l.id, l.device_id AS "deviceId", l.kind, l.release_reason AS reason`,
    );
    for (const lease of [...expired].sort((a, b) => a.deviceId.localeCompare(b.deviceId))) {
      await this.freeDeviceTx(tx, lease.deviceId, lease.kind, {
        cause: lease.kind === RESERVATION ? 'reservation.expired' : 'lease.expired',
        // Nobody asked: the lease ran out on the database clock.
        actor: { type: 'system', id: 'hub' },
        ref: lease.id,
        reason: lease.reason,
      });
      log.warn(`${lease.kind} lease ${lease.id} on device ${lease.deviceId} expired`);
    }
    return expired.length;
  }

  /**
   * Update a device's lifecycle state after one of its leases ended.
   *
   * Every ended ownership lease starts a cleanup round (ADR-0013): `cleanup_id` is stamped and
   * the device stays in CLEANUP until DeviceCleanupService has the Node's answer, which waits for
   * the device to be connected if it was unplugged meanwhile. Whether the Node can clean at all is
   * that service's to decide, in one place: a device is never returned unwiped from here.
   */
  private async freeDeviceTx(
    tx: LeaseTx,
    deviceId: string,
    kind: LeaseKind,
    why: Omit<DeviceCause, 'event'> & { cleanup?: boolean },
  ): Promise<void> {
    const { cleanup = true, ...cause } = why;
    const rows = await tx.$queryRawUnsafe<{ lifecycleState: string }[]>(
      `SELECT lifecycle_state AS "lifecycleState" FROM "Device" WHERE id = $1 FOR UPDATE`,
      deviceId,
    );
    const before = rows[0]?.lifecycleState as DeviceState | undefined;
    if (!before) return;
    let state = before;
    let wipe = false;

    if (kind === RESERVATION) {
      // A reservation that ends while its owner's session is running changes nothing yet:
      // the session keeps the device, which then returns to the pool when the session ends.
      if (state !== DeviceState.RESERVED) return;
      state = transition(state, DeviceEvent.RELEASE);
    } else {
      wipe = cleanup;
      // A device in any other state (an operator took it meanwhile) keeps it.
      if (state !== DeviceState.RESERVED && canTransition(state, DeviceEvent.RELEASE)) {
        state = transition(state, DeviceEvent.RELEASE);
        if (!wipe) state = await stateAfterCleanupTx(tx, deviceId, state);
      } else if (wipe && canTransition(state, DeviceEvent.CLEANUP_REQUIRED)) {
        // Never AVAILABLE with a round open: nothing would ever finish it.
        state = transition(state, DeviceEvent.CLEANUP_REQUIRED);
      }
    }
    let event: string = DeviceEvent.RELEASE;
    if (state === DeviceState.AVAILABLE && kind === OWNERSHIP) {
      event = `${DeviceEvent.RELEASE}+${DeviceEvent.CLEANUP_SUCCEEDED}`;
    } else if (state === DeviceState.RESERVED && kind === OWNERSHIP) {
      event = `${DeviceEvent.RELEASE}+${DeviceEvent.CLEANUP_SUCCEEDED}+${DeviceEvent.RESERVE}`;
    }
    await deviceCauseTx(tx, { ...cause, event });
    await tx.$queryRawUnsafe(
      `UPDATE "Device"
          SET lifecycle_state = $2,
              cleanup_id = CASE WHEN $3::boolean THEN gen_random_uuid()::text ELSE cleanup_id END,
              cleanup_attempts = CASE WHEN $3::boolean THEN 0 ELSE cleanup_attempts END,
              cleanup_not_before = CASE WHEN $3::boolean THEN NULL ELSE cleanup_not_before END,
              "updatedAt" = ${NOW}
        WHERE id = $1`,
      deviceId,
      state,
      wipe,
    );
  }

  startSweep(intervalMs = 5_000): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.expireDue().catch((err) => log.error(`Lease sweep failed: ${err}`));
    }, intervalMs);
    this.sweepTimer.unref();
  }

  stopSweep(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
