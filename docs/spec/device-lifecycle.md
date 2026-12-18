# Device lifecycle

A device has two independent states, both defined in `DeviceStateMachine`
(`packages/core/src/device/DeviceStateMachine.ts`) and changed only through it:

- its **operational (lifecycle) state**, `Device.lifecycle_state`: what it is doing;
- its **connection state**, `Device.connection_state`: whether its Node can reach and use it now
  ([Connection state](#connection-state-xen-101)).

Ownership is separate again: it lives in `device_leases` (`docs/spec/data-model.md`). The lifecycle
says what the device is doing, the connection whether it is reachable, the lease who it belongs to.
A device is handed out only when it is `CONNECTED` **and** `AVAILABLE` (or `RESERVED` for the
reservation owner): `isLeasable(connection, state)`.

## States

| State         | Meaning                                                                   | Leasable           |
| ------------- | ------------------------------------------------------------------------- | ------------------ |
| `DISCOVERED`  | seen for the first time                                                   | no                 |
| `REGISTERED`  | known to the Hub, not usable yet (unauthorized, untrusted, not described) | no                 |
| `AVAILABLE`   | attached, ready, nobody owns it                                           | **yes**            |
| `RESERVED`    | set aside for a reservation owner                                         | only by that owner |
| `LEASED`      | a session owns it                                                         | no                 |
| `EXECUTING`   | a session is actively running work (reserved for richer session tracking) | no                 |
| `CLEANUP`     | the Node is wiping what a session left (ADR-0013)                         | no                 |
| `MAINTENANCE` | taken out of service by an operator ("blocked")                           | no                 |
| `QUARANTINED` | considered faulty                                                         | no                 |

## Events and transitions

| Event               | From → To                                                                                     |
| ------------------- | --------------------------------------------------------------------------------------------- |
| `REGISTER`          | DISCOVERED → REGISTERED                                                                       |
| `READY`             | REGISTERED → AVAILABLE (the first ready report)                                               |
| `RESERVE`           | AVAILABLE → RESERVED                                                                          |
| `LEASE`             | AVAILABLE, RESERVED → LEASED                                                                  |
| `START_EXECUTION`   | LEASED → EXECUTING                                                                            |
| `RELEASE`           | RESERVED → AVAILABLE; LEASED, EXECUTING → CLEANUP                                             |
| `CLEANUP_SUCCEEDED` | CLEANUP → AVAILABLE                                                                           |
| `CLEANUP_FAILED`    | CLEANUP → QUARANTINED                                                                         |
| `CLEANUP_REQUIRED`  | AVAILABLE, RESERVED → CLEANUP (a wipe is owed: after maintenance or quarantine, or a restore) |
| `QUARANTINE`        | REGISTERED, AVAILABLE, CLEANUP → QUARANTINED                                                  |
| `UNQUARANTINE`      | QUARANTINED → AVAILABLE                                                                       |
| `ENTER_MAINTENANCE` | REGISTERED, AVAILABLE, QUARANTINED → MAINTENANCE                                              |
| `EXIT_MAINTENANCE`  | MAINTENANCE → AVAILABLE                                                                       |

Any other combination is refused (`InvalidDeviceTransitionError`); the HTTP surface turns that into
`409`. Every state has at least one way out (tested).

## Who drives which event

| Trigger                                    | Component                               | Events                                                                                                              |
| ------------------------------------------ | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| First inventory report of a device         | `DeviceRegistry`                        | `REGISTER`, and `READY` if it is ready (later reports only change the connection state)                             |
| Grant                                      | `LeaseService.acquire`, `acquireGroup`  | `LEASE` (a group: every member's device in one transaction, or none; ADR-0022)                                      |
| Reservation                                | `LeaseService.reserve`                  | `RESERVE`                                                                                                           |
| Ownership lease ends                       | `LeaseService`                          | `RELEASE`; and at once `CLEANUP_SUCCEEDED` (then `RESERVE` if still reserved) only for a grant the client never got |
| One lease of a group ends                  | `LeaseService`                          | the same for every device of the group, in the same transaction (release) or the next sweep (expiry)                |
| Node answers `device.cleanup`              | `DeviceCleanupService`                  | `CLEANUP_SUCCEEDED` (then `RESERVE` if still reserved), or `CLEANUP_FAILED`                                         |
| Cleanup sweep finds a wipe owed            | `DeviceCleanupService`                  | AVAILABLE or RESERVED with `cleanup_id` set → `CLEANUP_REQUIRED` (a restore marks every device, ADR-0050)           |
| Reservation ends                           | `LeaseService`                          | RESERVED → `RELEASE`; no change if the owner's session is running                                                   |
| Operator                                   | `DeviceAdminService`                    | `ENTER/EXIT_MAINTENANCE`, `QUARANTINE`, `UNQUARANTINE`; then `CLEANUP_REQUIRED` while a wipe is owed                |
| 3 consecutive grants failing on the device | `DeviceAdminService.recordGrantFailure` | `QUARANTINE`                                                                                                        |

Leaving maintenance or quarantine goes to `AVAILABLE`, or to `CLEANUP` while a cleanup is owed. It
is used only once its Node also reports it `CONNECTED`.

## Rules

1. **Writes are compare-and-set.** Registry updates use `WHERE lifecycle_state = <expected>`; lease
   changes lock the device row (`FOR UPDATE`) in the same transaction as the lease.
2. **A missing heartbeat alone never frees a device.** A Node outage makes its devices'
   connection `DISCONNECTED` and leaves their lifecycle alone; leases expire on their own clock.
   When the Node comes back, a device whose lease is still live is still `LEASED` for the same owner.
3. **Unplug during a session** → still `LEASED`, connection `DISCONNECTED`. Releasing the lease
   meanwhile moves it on (`CLEANUP`, or `AVAILABLE` for a Node without cleanup), but it is never
   handed out until a fresh "ready" report makes it `CONNECTED`.
4. **Administrative states stick.** `MAINTENANCE` and `QUARANTINED` survive inventory snapshots and
   Node outages.
5. **Only device faults count toward quarantine.** A grant error the Node reports after trying the
   device (`failed`) counts; an offline, silent, timed-out or refusing Node does not. A successful
   grant resets the count.
6. **Every ended ownership lease is followed by a cleanup** (ADR-0013). `LeaseService` stamps `cleanup_id` and leaves the device
   in `CLEANUP`; `DeviceCleanupService` sends `device.cleanup` and records the answer: `ok` →
   `AVAILABLE` (or `RESERVED`), a reported failure or a timeout → `QUARANTINED`, three refusals or
   unacknowledged sends in a row → `QUARANTINED`. `cleanup_id` stays set until a cleanup succeeds,
   whatever happens to the device meanwhile, and a recovering device with it set goes to `CLEANUP`,
   never straight to `AVAILABLE`; `acquire`/`reserve` skip such devices too. A grant the client
   never received returns the device at once. A device whose Node does not list `device.cleanup`
   in `supported_commands`, or that has no Node, is `QUARANTINED` (`cleanup failed: ...`) with
   its round open, so it comes back only through a cleanup by an upgraded Node. Cleanup
   commands go only to `CONNECTED` devices; a device that comes back `CONNECTED` while in `CLEANUP`
   starts a new round (fresh `cleanup_id`), and a failure answered after the device went away keeps
   the round open rather than quarantining it.
   On an Android phone the Node first stops the agent's shaping VPN, if a record or the agent
   says one is its own, checks it is gone and its VPN consent is back to `default`
   (ADR-0049); a VPN that stays up fails the cleanup, so the device is quarantined. A VPN that is
   not the agent's is never touched.
7. **Every change of either state is recorded** in `device_events` (below).

## Failure scenarios and expected outcomes

| Scenario                                       | Outcome                                                                                       | Test                                             |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Hub restarts with queued requests              | requests survive in `session_requests` and are served                                         | `session-queue.pg.spec.ts`                       |
| Hub dies mid-allocation                        | claim older than 60 s is requeued; its lease is released                                      | `session-queue.pg.spec.ts`                       |
| Node crashes                                   | devices' connection `DISCONNECTED`, lifecycle kept, Node `OFFLINE`, leases kept until expiry  | `node-gateway.pg.spec.ts`, real hardware         |
| Hub dies; a Node does not come back            | swept after 2 min without a heartbeat: Node `OFFLINE`, devices `DISCONNECTED`, leases kept    | `silent-nodes.pg.spec.ts`                        |
| Node returns                                   | devices `CONNECTED` again; leased ones still `LEASED`                                         | `node-gateway.pg.spec.ts`, real hardware         |
| Device unplugged                               | connection `DISCONNECTED`, lifecycle kept; not leasable until reported ready                  | `node-gateway.pg.spec.ts`; real replug Planned   |
| Device attached but not ready                  | connection `NOT_READY`; not leasable                                                          | `node-gateway.pg.spec.ts`                        |
| Two clients want one device                    | exactly one lease (row lock + partial unique index)                                           | `lease-service.pg.spec.ts`                       |
| Stale owner acts after expiry                  | renew/release/fencing check refuse it                                                         | `lease-service.pg.spec.ts`                       |
| Node refuses or ignores a grant                | lease released; request retried up to 3 times                                                 | `session-queue.pg.spec.ts`                       |
| Reservation expires during the owner's session | session continues; device returns to pool afterwards                                          | `reservations.pg.spec.ts`                        |
| Automation client vanishes                     | lease expires; Appium stopped; history `failed`                                               | `automation.pg.spec.ts`                          |
| Session ends / lease expires                   | `CLEANUP`, Node wipes the device, then `AVAILABLE`                                            | `device-cleanup.pg.spec.ts`; real devices (0013) |
| Cleanup fails or times out                     | `QUARANTINED` with the reason; cleaned again on unquarantine                                  | `device-cleanup.pg.spec.ts`                      |
| Unplug or Node crash during cleanup            | stays `CLEANUP`, not sent while away, new round on return; a late failure does not quarantine | `device-cleanup.pg.spec.ts`                      |
| Hub dies mid-cleanup                           | claim runs out; another pass re-sends the same command id                                     | `device-cleanup.pg.spec.ts`                      |

## Connection state (XEN-101)

A device has two independent states. `lifecycle_state` (above) is operational: what it is doing and
who it is set aside for. `connection_state` says whether its Node can reach and use it, driven only
by inventory reports and Node presence (`DeviceRegistry`):

| Connection     | Meaning                                                         |
| -------------- | --------------------------------------------------------------- |
| `CONNECTED`    | reported by its Node, attached and ready                        |
| `NOT_READY`    | reported but unusable (unauthorized, untrusted, locked)         |
| `DISCONNECTED` | missing from its Node's inventory, or the Node is gone / silent |

`DISCONNECTED`, `RECOVERING`, `DISCONNECT`, `RECONNECT` and `RECOVERY_FAILED` left the operational
machine: an unplugged leased device stays `LEASED`; leaving maintenance or quarantine goes straight
to `AVAILABLE` (or `CLEANUP` via `CLEANUP_REQUIRED` when a wipe is owed). Leasable means
`connection = CONNECTED` and operation `AVAILABLE` (or `RESERVED` for its owner); `acquire`,
`reserve` and the cleanup claim all require `CONNECTED`. A device coming back `CONNECTED` while in
`CLEANUP` gets a fresh cleanup round; a cleanup failure reported while it is unreachable keeps the
round open instead of quarantining. `UNSTABLE` (flapping, failing health checks) is planned with
XEN-105.

A Node may say why a device is not ready (`not_ready_reason`: Android's `unauthorized`,
`offline`, `no_permissions`, `recovery`, `starting`). The Hub keeps it with the device and lists
it only while the device is `NOT_READY`; it changes nothing about what is leasable. A usable
Android phone whose details could not be read is tried again after 5 s, doubling to 60 s, without
holding up the reading of `adb track-devices`.

| Connection event     | To             | Driven by                                              |
| -------------------- | -------------- | ------------------------------------------------------ |
| `REPORTED_READY`     | `CONNECTED`    | inventory: present and ready                           |
| `REPORTED_NOT_READY` | `NOT_READY`    | inventory: present, not ready                          |
| `LOST`               | `DISCONNECTED` | missing from an inventory; Node disconnected or silent |

Every event is accepted from every connection state: the Node's latest report is the truth about
reachability. An operator cannot set the connection state.

A Node's close is handled only by the Hub process that held its socket, so a Hub that dies (killed,
crashed, its container host gone) handles none: its Nodes' rows stay `ONLINE` and their devices
`CONNECTED`. Every gateway therefore sweeps, when it starts and every 30 s, the Nodes that are not
connected to it, whose row is `ONLINE` or that still has reachable devices, and that no Hub has
heard from for the lab's offline rule (`NODE_STALE_MS`, 2 minutes, ADR-0033): each such Node goes
`OFFLINE` and its devices `LOST` (cause `node.silent`, actor the Hub), in one transaction that locks
the Node rows, so a Node saying hello meanwhile is skipped. Every Hub writes each heartbeat it
receives, so a Node connected to another Hub is normally never swept; if it is anyway (heartbeat
writes stalled for 2 minutes, or Hub clocks more than 2 minutes apart), the Hub holding it finds the
row `OFFLINE` at the next heartbeat and drops the connection. A Node that comes back says hello and
reports its inventory, which sets its devices back. Leases are left to expire
on their own clock. Without the sweep, a phone moved from such a Node to another one was never
granted, because its stale twin row still looked like a claim (Duplicate identity, below).

## Duplicate identity (XEN-104, DEV-013)

A device row is keyed by `(udid, host)`, so one phone reported by two Nodes is two rows. A real
device is granted (`acquire`, `reserve`) only when no other row of its udid in the same
organisation has a claim on the phone: its Node reports it now (`CONNECTED` or `NOT_READY`), or a
lease or reservation on it is still active. So:

- Two Nodes reporting the phone at once: neither row is granted. Leases already held continue and
  can be renewed and ended. The list shows `identityConflict` on both rows.
- A phone moved from one Node to another mid-session: the new row waits until the old row's lease
  ends.
- A phone moved with no lease left on the old row: a move, not a conflict.

The rule lives in the grant queries (`device/identity.ts`), not in the connection state, which
stays what the Nodes report. Emulators are exempt (`emulator-5554` on two hosts is two devices).
It compares rows within one organisation only, like pool membership; the same phone in two
organisations is not detected (`security.md` gap 19). Not handled: a row whose phone moved away
while it still owed a cleanup keeps that round open until the phone returns to that Node (the new
row is granted meanwhile, uncleaned).

## History (DEV-010)

Every change of either state is a row in `device_events`: `kind` (`lifecycle` or `connection`),
`from_state`, `to_state`, `event` (several applied in one write are joined, e.g.
`REGISTER+READY`), `cause` (`inventory`, `inventory.missing`, `node.disconnected`, `node.silent`,
`lease.acquired`, `lease.released`, `lease.expired`, `reservation.*`, `cleanup.succeeded`,
`cleanup.failed`, `grant.failures`, or the audit action of an operator change), `actor_type` /
`actor_id` (the request's principal, the Node, or `system:hub` for sweeps and cleanup), `ref`
(lease id, Node id or cleanup round) and `reason`. The `device_state_history` trigger on `Device`
writes the rows, so no writer can skip one; writers name the cause with `deviceCauseTx`
(`packages/hub/src/device/deviceHistory.ts`), a transaction-local setting. A write without it is
still recorded, with no cause. `test/device/state-writers.spec.ts` fails when a new source file
touches the state columns without review.

Read it at `GET /xenon/api/v1/devices/:id/history` (`devices:read`), by the device `id` from
`GET /xenon/api/v1/devices` (a udid is unique only per host). Newest first:
`{ events: [{ id, at, kind, from, to, event, cause, actor: { type, id }, ref, reason }], next }`;
`limit` (1–500, default 100), `cursor` (pass `next` back for older events) and `kind`
(`lifecycle` or `connection`). Another organisation's device is `404`, and only rows written while
the device belonged to the caller's organisation are returned. On the dashboard, select one device on the Devices
screen and choose **History**: newest first, filterable by state or connection, with older pages on
demand. Migration `20261122310000_device_connection_state`
backfills: active ownership lease → `LEASED`, else `cleanup_id` → `CLEANUP`, else active
reservation → `RESERVED`, else `AVAILABLE`.
