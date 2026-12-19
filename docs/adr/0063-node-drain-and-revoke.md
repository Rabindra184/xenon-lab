# ADR-0063: Draining and revoking a Node

Status: accepted (2026-12-08). NOD-010 and security gap 7.

## Context

An admin cannot stop new work reaching a machine before maintenance, and cannot cut off a Node that
is no longer trusted. Enrolling the same name again was the only way to replace its credential.

## Decision

Both are Hub-side states on the `nodes` row. The Hub↔Node protocol and the Node do not change.

**Drain** (`drained_at`, an optional reason). No new ownership or reservation is granted on the
Node's devices, by any path. Running sessions, existing reservations, cleanup and live viewing of
what is already held go on. The Node is _drained_ when no device of it has an active lease or is in
cleanup. Undrain gives its devices back.

- A request that only a draining Node could serve waits in the queue; it is not refused.
- A reservation's owner cannot start a new session on their reserved device while it drains.
- A booking that falls due is `delayed` with the reason `draining`, then `missed` at its end. On a
  revoked Node's device the reason is `offline`.

**Revoke** (`revoked_at`). First, in one write that commits at once, the credential, certificate
pin, capture CA certificate and any drain are removed. Then `LeaseService` waits for any grant
already under way on the Node's devices to commit and ends every active lease on them
(`node_revoked`; a multi-device grant ends whole, ADR-0022), and the Hub drops the connection. A
grant that began before the revocation and still lands after that is ended by the lease sweep, which
also finishes a revocation whose second step failed. A revoked name cannot enroll again, with any
token, until it is **restored**; a restored Node needs a new enrollment.

- Their sessions are closed as failed (`lease expired`) by the next sweep, and their tunnels within
  15 seconds.
- A Hub holding the connection other than the one asked drops it at the next heartbeat.
- Revoking does not delete the Node or its history.
- A device whose lease the revoke ended is quarantined by the cleanup sweep, not cleaned: nothing
  can clean it until the Node is restored and reconnects (ADR-0013, 2026-12-18). Unquarantine it
  after that and it is cleaned before anyone else gets it. Such devices are listed under "Needs
  attention" in lab health as quarantined, though the revoked Node itself is not.

**Routes** (`/xenon/api/v1/nodes/:nodeId`): `POST|DELETE drain`, `POST revoke`, `POST restore`.
They need `nodes:enroll`: whoever may add a Node to the organisation may take it out. Each is
audited. Another organisation's Node is 404.

**Alerts.** A draining or revoked Node being offline raises no lab alert, and the Nodes page does
not list it under "Needs attention": it is expected. A revoked Node is also left out of lab health.

## Consequences

- The shared `XENON_NODE_TOKEN` still lets its holder enroll under a **new** name. Revoking a host
  that holds it means also changing that token.
- Upload URLs already signed for a revoked Node stay valid until they expire (15 minutes by
  default).
- A grant that is committing at the same instant as a drain may still land; the Node then shows one
  device busy and is not yet drained.
- Device lists still show a draining Node's free devices as available; the Nodes page says which
  Node is draining.

## Not done

Remote configuration, upgrades and version negotiation (NOD-011, NOD-012, OPS-009, OPS-010).
