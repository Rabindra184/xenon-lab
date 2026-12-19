# API contracts

External APIs of the Hub. Hub↔Node messages are in `docs/spec/node-protocol.md`.

The machine-readable form of everything under `/xenon/api/v1` (and the reservation routes) is
`packages/cli/openapi/xenon-v1.yaml` (OpenAPI 3.1). A test compares it with the Hub's real routes,
so where this page and that document disagree, the document is the one that was checked.

## Authentication

Every request resolves to a **principal** (organisation, actor, role, scopes) through one
`PrincipalResolver` (ADR-0011). A request is authenticated by **one** credential. An explicit
credential wins over the ambient session cookie, in this order, on every surface (REST, `/wd/hub`,
stream viewers, the live event stream):

| Credential       | Where                                                                                                                                                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| API key (header) | `X-Xenon-API-Key: <key>`, then `Authorization: Bearer <key>`                                                                                                                                                                                                    |
| API key (basic)  | the basic-auth password, username ignored (`http://xenon:<key>@hub/wd/hub`)                                                                                                                                                                                     |
| Stream token     | `?token=<xst1…>`, only on `GET` of the media path a browser loads without headers, `/xenon/api/v1/devices/:udid/screen` (WebSocket), and only for the device it was minted for (ADR-0015). View only. Ignored anywhere else. No API key is ever read from a URL |
| Session cookie   | `xenon_session` (browsers, after `POST /xenon/api/v1/auth/login`); sent to every path (`Path=/`). Used only when the request carries none of the above                                                                                                          |
| Node channels    | see `node-protocol.md`                                                                                                                                                                                                                                          |

When an explicit credential is present the cookie is not consulted: a key that fails is `401`, never
the cookie's user. So is one present but malformed: an empty `X-Xenon-API-Key`, `Bearer a b`, Basic
with no password or no colon, or any other `Authorization` scheme. A cookie that fails, with no explicit credential, is `401` (never the open dev
mode below).

Keys are `xk_<prefix>_<secret>` and belong to one organisation. `XENON_API_KEY`, when set, is the
bootstrap credential: a platform admin of the default organisation (`org_default`). With no
`XENON_API_KEY` outside production (`NODE_ENV` not `production`) every caller is that principal, but
only until a usable admin key or admin user exists; from then on anonymous callers get `401` for the
life of the process. In production the Hub refuses to start unless an org-admin key or user exists.
Set `NODE_ENV=production` whenever `XENON_API_KEY` is unset.

Rules on every surface:

- **CSRF:** a cookie-authenticated `POST`/`PUT`/`PATCH`/`DELETE` (REST and `/wd/hub`) needs
  `X-Xenon-CSRF: <csrfToken>` (from the sign-in response or `GET /me`); otherwise `403`. A request
  authenticated by a key is exempt, even with a cookie beside it (the key, not the cookie, is then
  its credential).
- **Origin:** a cookie-authenticated WebSocket upgrade needs the Hub's own origin or one
  in `XENON_ALLOWED_ORIGINS`; otherwise `403`.
- **Errors:** `401` no or unknown credential; `403` missing permission in your own organisation
  (`{ error, permission }`), or acting on what someone else of your organisation owns beyond your
  rights (a session they created, a member, service account or key holding more than you); `404`
  anything of another organisation, answered exactly as if it did not exist; `503` when credentials
  cannot be checked (database down).
- **Legacy routes** (`/xenon/api/devices|nodes|session|builds|dashboard|apps|control|webhooks`) and
  Socket.io are gone (XEN-070). Any `/xenon/api` path outside `/v1`, `/reservation`, `/sdk` and
  `/healing` needs `legacy:access` (platform admins and the bootstrap key only), which leaves an
  unknown path `404` for them and `403` for everyone else. A WebSocket upgrade no channel serves is
  refused with `404`. `/xenon/health` and the dashboard bundle under `/xenon/` are open.

Permissions per role are in `security.md` (Roles). Each route below names the permission it needs.

## Sign-in and one-time links — `/xenon/api/v1/auth` (Built)

| Request                                            | Auth         | Result                                                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------------- |
| `POST /login` `{ email, password }`                | none         | `200 { user: { id, email, name }, organizations: [{ id, name, role }], csrfToken }` and the cookie; `400` missing fields; `401 { error: "Invalid email or password" }` for any wrong email, password or disabled user; `403` no organisation; `429` with `Retry-After` |
| `POST /logout`                                     | any (+CSRF)  | `204`; ends this browser session and clears the cookie                                                                                                                                                                                                                 |
| `POST /password` `{ current, next }`               | user (+CSRF) | `204`, ends the user's other sessions; `400` policy (≥ 12 characters, not a common password); `403` wrong current password or not a user; `429`                                                                                                                        |
| `POST /token` `{ token }`                          | none         | `200 { purpose: "invite"\                                                                                                                                                                                                                                              | "password_reset", email, organization: { id, name }\  | null }`; `404`unknown, used or expired;`429` |
| `POST /accept-invite` `{ token, password, name? }` | none         | sets the password of a new account, or verifies the existing account's password; adds the membership; signs in (same body as `/login`). `400` policy; `401` wrong password; `404` bad link; `429`                                                                      |
| `POST /reset-password` `{ token, password }`       | none         | sets the password and ends the user's browser sessions (keys keep working); `200 { ok: true }`; `400` policy; `404` bad link; `429`                                                                                                                                    |

Tokens are never put in a URL path; links carry them after `#`. Invite links last 7 days, reset
links 1 hour; both work once.

## Identity management — `/xenon/api/v1` (Built)

| Request                                                | Needs                                          | Result                                                                                                                                                                                    |
| ------------------------------------------------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me`                                              | any principal                                  | `{ actor: { type, id }, email?, organization: { id, name, slug }, organizations: [{ id, name, role }], role, permissions, csrfToken? }` (`csrfToken` for cookie sessions)                 |
| `POST /session/organization` `{ orgId }`               | cookie (+CSRF)                                 | `200`, the new `/me` body; `400` with a key; `404` not a member (or no such organisation)                                                                                                 |
| `GET /api-keys`                                        | `keys:manage_own`                              | `{ keys: [{ id, orgId, owner: { type, id }, name, prefix, scopes, expiresAt, revokedAt, lastUsedAt, createdAt }] }`: all of the organisation's with `keys:manage`, else the caller's own  |
| `POST /api-keys` `{ name, scopes: "all"\               | [permission], expiresAt?, serviceAccountId? }` | `keys:manage_own` (`keys:manage` for a service account)                                                                                                                                   | `201 { key, record }`; `key` is shown only here. `400` bad input; `403` scopes beyond the caller's own; `404` service account not in the organisation |
| `DELETE /api-keys/:id`                                 | `keys:manage_own`                              | `204`; `404` unknown, another organisation's, or (without `keys:manage`) not the caller's; `403` someone else's key whose owner holds more than the caller (the caller's own keys always) |
| `GET /members`                                         | `members:manage`                               | `{ members: [{ id, email, name, role, status, lastLoginAt }] }`                                                                                                                           |
| `POST /members/invite` `{ email, role }`               | `members:manage`                               | `200 { url, expiresAt }` (a one-time link to pass on; no email is sent); `400`; `403` role beyond the caller's own; `409` already a member                                                |
| `PATCH /members/:userId` `{ role }`                    | `members:manage`                               | `200 { member }`; `403` role beyond the caller's; `404` not a member; `409` would leave no org admin                                                                                      |
| `DELETE /members/:userId`                              | `members:manage`                               | `204`; `404`; `409` last org admin                                                                                                                                                        |
| `POST /members/:userId/reset-link`                     | `members:manage`                               | `200 { url, expiresAt }`; `404` not a member; `403` the user has rights elsewhere (platform admin needed)                                                                                 |
| `GET /service-accounts`                                | `members:manage`                               | `{ serviceAccounts: [{ id, organizationId, name, role, createdBy, disabledAt }] }`                                                                                                        |
| `POST /service-accounts` `{ name, role }`              | `members:manage`                               | `201 { serviceAccount }`; `400`; `403` role beyond the caller's                                                                                                                           |
| `PATCH /service-accounts/:id` `{ role?, disabled? }`   | `members:manage`                               | `200 { serviceAccount }`; `400`; `403` new role beyond the caller's, or the account's current role holds more than the caller; `404`                                                      |
| `GET /organizations`, `POST /organizations` `{ name }` | `orgs:manage` (platform admin)                 | list; `201 { organization }` with a unique slug                                                                                                                                           |

Roles are `org_admin`, `engineer`, `viewer`; `platform_admin` is a user flag set with the CLI. An
organisation id in a request body is ignored: the caller's organisation is used.

## Audit log — `/xenon/api/v1/audit` (Built)

The dashboard's Config → Audit log page reads both. Both need `audit:read` (org admins; platform admins) and read the caller's organisation only, so
another organisation's records never appear. There is no route that changes or deletes a record
(ADR-0014).

| Route                                                                                 | Answer                                                                                                                                                                                                |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /audit?action=&actorId=&targetType=&targetId=&outcome=&from=&to=&limit=&cursor=` | `{ events: [record], next }`, newest first; `limit` 1–500 (100); `next` is the `cursor` of the following page or null; `400` for an unknown action, a bad time or cursor                              |
| `GET /audit/export` (same filters; `limit` up to 100 000)                             | `application/x-ndjson`, one record per line, newest first; when `limit` records were sent a last line `{ "next": "<cursor>" }` says where to continue. The export is itself recorded (`audit.export`) |

A record: `{ id, orgId, occurredAt, actor: { type, id, keyId }, action, target: { type, id } | null,
outcome: "success" | "failure", reason, ip, detail }`. `actor.type` is `user`, `service_account`,
`bootstrap`, `system` (`hub`, or `cli` for the admin CLI), `anonymous` (a failed sign-in or Node
enrollment) or `node` (a Node acting on its own channel, by id).
Actions: `auth.sign_in`, `auth.sign_out`, `auth.password_change`, `auth.password_reset`,
`auth.reset_link`,
`api_key.create`, `api_key.revoke`, `service_account.create`, `service_account.update`,
`member.invite`, `member.join`, `member.role_change`, `member.remove`, `session.create`,
`session.end`, `device.maintenance_enter`, `device.maintenance_exit`, `device.quarantine`,
`device.unquarantine`, `reservation.create`, `reservation.extend`, `reservation.release`,
`control.take`, `control.release`, `stream.share`, `node_enrollment_token.create`,
`node_enrollment_token.revoke`, `node.enroll`, `node.certificate_pin`, `node.certificate_mismatch`,
`app.upload`, `app.delete`, `app.install`, `app.uninstall`, `app.launch`, `app.terminate`,
`session.screenshot`, `pool.create`, `pool.update`, `pool.delete`, `group.create`, `group.update`,
`group.delete`, `device.metadata_update`, `network_tunnel.create`, `network_tunnel.close`,
`network_tunnel.connect`, `network_tunnel.disconnect`, `network_tunnel.use`, `legacy.access`,
`permission.denied`, `audit.export`.

## v1 sessions — `/xenon/api/v1/sessions` (Built)

A session is a lease on one device for one owner.

Creating, renewing and ending need `sessions:create`; reading needs any member of the session's
organisation. Another organisation's session id answers `404`.

### `GET /`

The organisation's sessions that got a device, newest first; any member may list.
`?limit=` (1–200, default 50); `?before=<nextBefore>&beforeId=<nextBeforeId>` for the next page
(`before` alone still works, but can skip sessions that started at the same moment).

Filters (EXE-012, EXE-019), also taken by `/summary` and `/export`: `status` (`passed`, `failed`,
`running`, `other`), `build` (a name, exactly), `tag` (one tag, exactly), `q` (text in the name,
id, failure reason, device or build name; never the capabilities; at most 200 characters), `since`
and `until` (on the start time). `400` for a value that is not one. Statuses are bucketed the same
way everywhere: `passed` is `success`, `passed` or `ended`; `failed` is `failed`, `error` or
`timeout` (rows written by the retired legacy path carry these); `other` is anything else, such as `unmarked`.

`origin` (ADR-0059): `test` (the default) lists test runs, `manual` kept manual sessions (the
dashboard's take control), `all` both; anything else, or a repeated `origin`, is `400`. An unkept
manual session is never listed or counted here, for anyone, its creator included (see
`GET /recent-manual`). A manual session has no verdict: it is always `other` in the buckets, the
`status` filter and the totals, whatever its stored `status` (usually `failed`, `lease expired`).
Each session carries `origin`. `GET /sessions/performance-trends` takes the same `origin`.

```json
{
  "sessions": [
    {
      "id": "…",
      "name": "login",
      "status": "running | success | failed",
      "build": "nightly-42",
      "startedAt": "…",
      "endedAt": null,
      "failureReason": null,
      "device": { "udid": "…", "name": "Pixel 9 Pro XL", "platform": "android", "version": "17" },
      "recording": true,
      "tags": ["smoke"],
      "origin": "test"
    }
  ],
  "nextBefore": null,
  "nextBeforeId": null
}
```

### `GET /summary`

Totals for the filters, counted over everything they match:
`{ current: { total, passed, failed, running, other, medianDurationMs }, previous, runningNow }`.
`medianDurationMs` is over ended sessions (`null` without one). With `since` and no `build`,
`previous` holds the same counts for the same length of time just before `since`; otherwise
`null`. `runningNow` counts running sessions whatever the time range (within the build, with
`build`). Any member.

### `GET /export[?format=csv|json]`

The filtered sessions as a file, newest first, at most 5000: CSV (default) with the columns `id,
build, name, status, result, failure_reason, device_platform, device_version, device_name,
device_udid, started_at, ended_at, duration_ms, tags, origin` (`result` is `other` for a manual
session), or JSON `{ sessions, truncated }` with the
listing's fields. `X-Xenon-Truncated: true` when there were more. Never the capabilities a session
was started with. A CSV cell that a spreadsheet would run as a formula (starting `=`, `+`, `-`,
`@`, tab or CR) gets a leading `'`. The file name is built from the build name's safe characters
only. Any member.

### `POST /`

```json
{
  "capabilities": {
    "platformName": "Android",
    "appium:platformVersion": "17",
    "appium:udid": "optional",
    "xenon:tags": ["smoke"],
    "xenon:model": "Pixel 9 Pro XL",
    "xenon:manufacturer": "Google",
    "xenon:group": "smoke-phones",
    "xenon:pool": "payments",
    "xenon:capabilities": ["device.screenshot"],
    "xenon:reservedBy": "<your actor id>",
    "xenon:build": "nightly-42",
    "xenon:name": "login"
  },
  "ttlMs": 300000,
  "queueTimeoutMs": 300000,
  "priority": 0,
  "waitMs": 0
}
```

Matching: `platformName` (case-insensitive), `appium:platformVersion` (prefix), `appium:udid`,
`xenon:tags` (all), only among the caller's organisation's devices. The caller's own reserved devices
are eligible and preferred, with or without `xenon:reservedBy`. For a user or service-account key,
`xenon:reservedBy`, if given, must be the caller's own actor id (else `403`). The bootstrap key
(`XENON_API_KEY`) keeps the pre-identity contract: it may name any owner, free text included (for
example `"xenon:reservedBy": "ci-bot"`), and is allocated that owner's reservation.
`waitMs` (≤ 120 000) holds the request open until served.

`"manual": true` (ADR-0059) makes it a manual session: hidden from history and the lab's counts,
silent to webhooks, and purged `XENON_MANUAL_SESSION_GRACE_HOURS` (24) after it ends unless its
creator keeps it (`POST /:sessionId/keep`). Only a `user` signed in by cookie or by their own key
may ask, for a lease-only session on one device: anything else (a service account, the bootstrap
key, a request naming `xenon:lease`) is `400 { error: "manual_not_allowed", message }`
before anything is queued. With `"xenon:record": true` it starts kept (`keptReason`
`recording`). The dashboard's take control sends it for a person.

Selection (ADR-0020): `xenon:model` and `xenon:manufacturer` match the Node's report
case-insensitively; `xenon:group` and `xenon:pool` take a group or pool name; `xenon:capabilities`
needs every name in the device's reported list (a device whose Node reports none never matches).
`xenon:udids` takes any one of a list; `xenon:minVersion` / `xenon:maxVersion` bound the OS version
number by number (`maxVersion: "17"` admits 17.4); `xenon:node` is a Node's name or id,
`xenon:nodeHost` a part of its name or address; `xenon:deviceClass` is `phone` or `tablet` and
matches Apple devices only. A
pooled device goes only to a session whose creator is a member of its pool, whatever else the
request says; a member gets pooled devices after the free unpooled ones, or only them with
`xenon:pool`. Refused before anything is queued: a malformed `xenon:` selector (`400 { error:
"invalid_selector", message }`; `xenon:tags` must be an array), an unknown group or pool (`400`),
and a pool the caller is not a member of (`403`). `/wd/hub` answers the same as WebDriver errors.

`"xenon:record": true` (a boolean) asks for the session to be recorded (ADR-0018). The answer of
an allocated session then carries `recording`: `{ "state": "on" }`, or
`{ "state": "unavailable", "reason": "storage_not_configured" | "node_unsupported" | "device_unsupported" }`; the session
starts either way. The recording arrives after the session ends as one or more artifacts of kind
`video` (`GET /xenon/api/v1/artifacts?sessionId=…&kind=video`).

Tracing (ADR-0040): a W3C `traceparent` header, read with OpenTelemetry's
propagator, puts the request's `xenon.session.create` span (intake to grant, or to its failure or
timeout) and the session's `xenon.session` span (written when it ends) in the caller's trace; the
trace id is kept as `Session.trace_id`. The normalised `traceparent` is stored with the request, so
it holds through the queue and a Hub restart; `tracestate` is ignored. An unreadable header is no
context, never a refusal: the spans then start a trace of their own.

| Status | Body                                                                                                                             |
| ------ | -------------------------------------------------------------------------------------------------------------------------------- |
| `201`  | `{ status: "ALLOCATED", sessionId, leaseId, fencingToken: "<decimal>", expiresAt, device: { id, udid, nodeId, platform, sdk } }` |
| `202`  | `{ status: "QUEUED", sessionId, position, deadlineAt }`                                                                          |
| `503`  | `{ status: "FAILED", sessionId, reason }`                                                                                        |
| `408`  | `{ status: "TIMED_OUT", sessionId, reason }`                                                                                     |

`fencingToken` is a string: it is 64-bit and must not pass through a JSON number.

### `GET /recent-manual`

The caller's own unkept manual sessions (ADR-0059), running or ended within the grace, newest
first, at most 100: `{ sessions: [{ ...listed session, purgeAt }], graceHours }`. `purgeAt` is
when it will be purged (`null` while it runs); `graceHours` is `XENON_MANUAL_SESSION_GRACE_HOURS`.
Nobody else's, whatever the caller's role. Any member; `Cache-Control: no-store`.

### `POST /:sessionId/keep` (ADR-0059)

Keeps a manual session as history; its creator only, while it runs or after it ends, until it is
purged. `200 { kept: true, keptReason, keptAt }` with the stored reason (`keep`, `recording`,
`screenshot`, `mark`, `bookmark`, `backfill`) and time, the same on a repeat. `403 { error:
"not_session_creator", message }` for anyone else, an org admin with `devices:maintain` included; `404`
unknown, hidden or another organisation's (also once the purge has claimed it); `409 { error:
"not_manual" }` for the creator's test session. Needs `sessions:create`; audited `session.keep`.

A screenshot, a recording start, a mark or a bookmark on an unkept manual session keeps it when
its creator asks (after the route's own checks), with that reason; from anyone else it is `409 {
error: "manual_not_kept", message: "the tester has not kept this session" }`, storing nothing.

### `GET /:sessionId`

The current outcome (same shapes, plus `CANCELLED`, `ENDED`, `EXPIRED`). `404` if unknown.

### `POST /:sessionId/renew` — `{ "ttlMs": 300000 }`

`200 { sessionId, expiresAt }`, or `409` when the lease is no longer held. `404` unknown or another
organisation's; `403 { error: "session belongs to another user" }` when someone else of the
organisation created it and the caller is not an org admin or platform admin (the bootstrap key
included) holding `devices:maintain` in its scopes; a narrowed admin key acts on its own sessions
only.

### `POST /:sessionId/screenshots` (STR-011)

Captures the screen of the device the session holds and stores it as a `screenshot` artifact of
the session; needs `devices:control` and is bound to the creator like renew. The command carries
the lease's fencing token, so nothing is captured for a lease that has moved on.

`201` with the artifact (as `GET /artifacts/:id`) plus `width` and `height` in pixels. `404`
unknown or another organisation's session, `403` someone else's, `409 lease_not_held` once the
session holds no device, `409 device_unreachable` for an iPhone none of whose capture paths
answers (the stream's input runner, an Appium session's WebDriverAgent (ADR-0026), then
instruments (ADR-0019), which needs Developer Mode and a phone unlocked since it started), `501 unsupported` for an iPhone whose Node has no input runner configured or
`501 not_supported_by_node` for an older Node, `503` without artifact storage or with the Node
offline, `502` when the capture or its upload failed.

### `GET /:sessionId/commands[?after=<seq>&limit=]` (DBG-014, ADR-0026)

The timeline of a session run through `/wd/hub`, oldest first: `200 { sessionId, items, next }`,
`next` being the `after` of the following page (`null` at the end); `limit` 1–1000 (500). Any member
of the session's organisation may read it; `404` unknown or another organisation's. Each item:
`{ id, seq, kind, at, durationMs, method, path, name, detail, status, error, message,
screenshotArtifactId, correlation: { appiumSessionId, tunnelId, tunnelRequestId, clientRequestId } }`.
`kind` is `command` (a WebDriver command: `path` below `/session/:id`, `name` such as
`find element`, `detail` the locator), `step` (`xenon: step`), `note` (a line the test wrote with
`xenon: debug`, in `message`; its level, when the test named one, in `detail`: `debug`, `info`,
`warn` or `error`) or `status` (a test verdict or why the session ended). A step or note
carries `status` and `error` only when it failed the test's command: a breached
`xenon: assertPerformance` (`500`, `unknown error`), a refused `xenon: startRecording` /
`stopRecording` (its reply's status and error), and a refused or failed `xenon: setNetworkProfile`
(`network profile refused`), `setAirplaneMode` (`airplane mode refused`) or capture script
(`network capture: <name>`, never with a `message`). No body, typed text, script, URL or stacktrace is
ever stored. A failed command's
`screenshotArtifactId` is the screenshot the Node took before answering, once it has been stored.
Each item also carries `effect: { result, reason, typed, ms } | null` (ADR-0062): for a click,
type, clear, actions or back command of a session that asked for `xenon:actionEffect`, `result` is
`changed`, `no_effect` or `unknown`; `reason` (set with `unknown`) is `blind`, `webview`,
`read_failed`, `timeout`, `budget`, `late` or `unsupported`; `typed` (after typing) is `matched`,
`mismatch` or `unreadable`; `ms` is the time the check added, which `durationMs` leaves out (a failed checked command has `effect: null`, yet its `durationMs` still leaves out the check's reads).
`null` for any other command and for a session without the capability.

### `GET /:sessionId/crashes` (DBG-007, DBG-008, ADR-0058)

The app crashes and ANRs the device's Node saw during an Appium session, oldest first:
`200 { crashes: [{ id, kind, process, pid, app, at, summary, source, artifact }] }`. `kind` is
`crash` or `anr`; `at` is epoch milliseconds as the phone's log read; `app` is true when `process`
is the session's own app (its package or bundle id, or an Android sub-process `<package>:<name>`),
false for another process, null when the session names no app; `source` is `logcat` or
`ios_crash_report` (then `artifact` is the stored report's file name). `summary` is the app's own
log text (8 KiB at most), which is why it needs `artifacts:read`. At most 50 per session. `404`
unknown, another organisation's, or on a device hidden from the caller; `503 crashes_unavailable`
when not configured. A failed session whose named app crashed (or did not respond) is filed under
`APP_CRASH` or `APP_NOT_RESPONDING` (`GET /:sessionId/failure`), unless one of the Hub's own end
reasons already names the cause; a crash with `app` null (the session names its app only by
`appium:app`) is shown but never files it. The bug report ZIP carries the same rows as `crashes.json`.

### `GET /:sessionId/clipboard` (CTRL-014, ADR-0029)

The clipboard of the device the session holds, as plain text: `200 { text, truncated }`, `text` at
most 64 KiB (`truncated` when it was cut), `Cache-Control: no-store`. Needs `devices:control` and is
bound to the creator like renew; the command carries the lease's fencing token. `404` unknown or
another organisation's session, `403` someone else's, `409 lease_not_held` once the session holds
no device, `409 busy` while an Appium session runs on an Android device (read it through Appium),
`501 unsupported` for a device whose Node does not offer it (Android without the Appium Settings
APK; an iPhone older than iOS 17.4 or on a Node with no iOS runner configured; a simulator) or
`501 not_supported_by_node`, `503` with the Node offline, `502` when the read failed. An iPhone's
clipboard is emptied when its lease starts; if that failed, reads answer `502 clipboard_failed`
for the whole lease. The text is never stored or logged; the audit trail records the read and its
length.

### `GET /:sessionId/inspect/source`, `GET /:sessionId/inspect/window`, `POST /:sessionId/inspect/find` (AUT-005, ADR-0042)

The live inspector attached to a running Appium test, read only (ADR-0042, amended 2026-11-29).
`source` answers `200 { source, platform }` (the page source as Appium gives it), `window`
`200 { width, height }` in the driver's units (`window/rect`, else `window/size`), and `find`
`{ strategy, selector }` answers `200 { found, count, rect?, actionPerformed: "none", error?,
elapsedMs }`, the rect only when exactly one element matches. `strategy` is one of `accessibility
id`, `id`, `xpath`, `class name`, `name`, `-android uiautomator`, `-ios predicate string`,
`-ios class chain` (else `400 invalid_strategy`); `selector` 1 to 2048 characters, and for
`-android uiautomator` only a plain `new UiSelector()` chain of UiSelector's own methods (else
`400 invalid_selector`: `UiScrollable` would scroll the screen). Anything else
in the body is ignored: no action is ever taken. `Cache-Control: no-store`.

Each read goes to the test's own Appium session through its tunnel with `evidence: false`; it is
not on the session's timeline and does not renew its lease. Allowed to the session's creator (with
`sessions:create`) or an org admin, platform admin or the bootstrap key holding `devices:control`;
others of the organisation `403 forbidden`; a team-hidden, another organisation's or an unknown
session `404`. `409 session_not_running` once the session no longer holds its lease (checked in Postgres on
every read) or is not an Appium session on this Hub. `429 inspector_busy` while another read of the session runs, `429
rate_limited` beyond 1 source, 1 window or 4 finds a second per viewer (`Retry-After`). `502` or
`504 appium_error` when Appium refused or did not answer within 20 s; `503 inspector_unavailable`
when not configured. The first allowed read per viewer and session is audited as
`session.inspector_attach`.

### `POST /:sessionId/recording/start`, `POST /:sessionId/recording/stop` (STR-019, ADR-0048)

Records the session's device from now, or stops. `200 { sessionId, state }`, `state` one of
`started`, `already_recording` (nothing changed), `stopped`, `not_recording` (also after the session
ended: its end stopped any recording). Needs `devices:control` and is bound to the creator like the
clipboard; the Node command carries the lease's fencing token. The parts are uploaded as `video`
artifacts of the session when the recording stops, placed by their first frames as for
`xenon:record`, and a start marks the session recorded. `404` unknown or hidden session, `403`
someone else's, `409 lease_not_held` (start) once it holds no device, `409 unsupported` when the
Node does not offer `recording.start`/`recording.stop` or cannot record the device,
`409 recording_limit_reached` once the session has used `XENON_RECORDING_MAX_SECONDS` or
`_MAX_BYTES` (they hold per session: each start asks the Node for what is left),
`409 too_many_takes` after 20 takes, `429 too_soon` within 5 s of the last start,
`501 storage_not_configured`, `503 node_offline`. Audited (`session.recording_start`/`_stop`),
naming the caller. The same from a test: `xenon: startRecording` / `xenon: stopRecording`, which
also need `devices:control`; from an agent, the MCP tools `xenon_start_recording {udids}` /
`xenon_stop_recording {groupId}`, for the caller's own sessions only.

### `GET /:sessionId/recording/burned[?part=N]` (STR-019, ADR-0048)

One part (from 1, the default) of the session's recording as `video/mp4` with the marks showing at
each moment and each bookmark's label (for 4 s) drawn on; the stored part is not changed. Needs
`artifacts:read`. `400` a bad `part`, `404 not_found` (unknown session or part), `413 too_large`
(the part, or a copy that would pass the size limit), `422 too_many_marks` / `unreadable_video` /
`picture_too_large` (over 4096 pixels a side), `504 burn_in_timeout` (15 minutes), `429 busy`
(two at once), `501 burn_in_unavailable` when
the Hub has no suitable ffmpeg (`XENON_FFMPEG`), `502 burn_in_failed`. Audited
(`session.recording_burn`).

### `GET /:sessionId/network/requests[?since=&limit=]` (DBG-009/011, ADR-0034)

A capturing session's traffic while it runs, read from the capture on its Node:
`200 { seq, dropped, more, entries }`, `entries` HAR 1.2 entries without bodies (each with `_id`
and `_open`), recorded or changed after the cursor `since` (default 0), oldest change first, at
most `limit` (1–1000, default 200). Poll with `seq`; read again at once while `more`. An entry
that changed (an open tunnel that closed) comes back with the same `_id`. `dropped` counts
changes after the cursor the Node no longer holds. `timings` are `dns`, `connect` (including
`ssl`), `ssl`, `send`, `wait`, `receive` in ms, -1 when not applicable. `Cache-Control:
no-store`. The rule is the clipboard's: `devices:control`, the creator, and the session's lease.
`400 invalid_cursor`, `404`, `403`, `409 lease_not_held` (read the `network_capture` artifact),
`409 not_capturing`, `409 live_unsupported` (an older Node), `502 capture_failed`, `503`, `504`.
`GET /:sessionId/network/requests/:requestId` answers `{ entry }` with the bodies (or
`_bodiesOmitted`), `404 unknown_request` once the Node no longer holds it. Nothing is stored or
logged; `session.network_live_view` is audited once per viewer and session in ten minutes.

### `GET /:sessionId/device-log/live[?level=&process=&contains=]` (DBG-004/005/006, ADR-0029)

The device's log as it is written, for as long as the session holds the device. `level` is the
lowest level shown (`V D I W E F`), `process` an Android package (its `:name` processes too) or an
iOS process name, `contains` text the tag or message must contain (case-insensitive, at most 200
characters); all are applied on the Node. Needs `devices:control` and the session's creator, like
the clipboard; at most three open per session.

`200` with `Content-Type: application/x-ndjson`, one JSON event a line:
`{type:"status", state:"streaming", source:"logcat"|"syslog"}` first, then
`{type:"records", records:[{ts, level, tag, pid, process?, message}], dropped}` as lines arrive
(`dropped`: lines skipped since the last event because the log ran faster than 2000 lines a
second), `{type:"ping"}` every 15 s, and `{type:"ended", reason}` last. Android starts with the
lines written since the session took the device (the Node clears the buffer at the grant; at most
1000 lines), or from now when that clear failed; iPhones start from now, and their `ts` is when
the Node read the line. It ends when the session no
longer holds the device, the caller's credential stops resolving or loses `devices:control`, the
device's log stops, or the reader falls more than 4 MB behind. Refusals before it starts:
`400 invalid_filter`, `404`, `403`, `409 lease_not_held`, `429 too_many_views`, `501`, `503`,
`502 logs_failed`, `504` when the Node did not open its log channel in time. Lines are never
stored, logged or audited; opening a view is audited with its level and process.

### `DELETE /:sessionId[?result=failed&reason=...]`

Cancels a queued request, also one the queue is serving at that moment, or ends an allocated
session, recording `result` in history. `204`, or `404` when there was nothing to end. Bound to
the creator like renew (`403` for someone else's
session unless org admin or platform admin with `devices:maintain` in scope). `GET` stays open to the whole organisation.

## v1 builds — `/xenon/api/v1/builds` (Built, XEN-184)

Sessions grouped by `xenon:build` (or the plugin's `xe:build`). Any member may read. A build is
addressed by its name in the query, never in the path (names may hold `/` or `%`); its sessions,
totals and export are the session routes above with `?build=`.

| Route             | Answers                                                                                                                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`           | `{ builds, nextBefore, nextBeforeName }`, most recently active first; `?q=` (text in the name), `?since=` (a session started since), `?limit=` (1–200, 50), `?before=&beforeName=` for the next page                               |
| `GET /by-name`    | one build (`?name=`), or `404` when the caller may see no session of it or, with no session at all, when it has neither test cases nor information                                                                                 |
| `GET /test-cases` | `{ tests, next }`, failed first; `?name=`, `?status=`, `?q=` (text in the test id), `?testCase=` (one id exactly), `?limit=` (1–200, 50), `?cursor=`. `409 tests_changed` when a test moved in the list since the cursor was given |
| `GET /comparison` | what changed since another build, below                                                                                                                                                                                            |

A build: `{ name, status, total, passed, failed, running, other, startedAt, lastActivityAt }`;
`status` is `running` while a session runs; else a test with a verdict decides (`failed` if a
test's newest attempt failed, else `passed` if one passed), and with none the sessions do (`failed`
if any failed, else `passed`); `other` when none has a verdict. Builds hold test runs only, never a manual session (ADR-0059).

### `GET /comparison?name=&baseline=` (ADR-0064)

The tests of `name` against those of `baseline`, one row per exact test id and variant on either
side, each by the newest attempt the caller may see and with one of seven changes (`new_failure`,
`still_failing`, `recovered`, `still_passing`, `added`, `not_observed`, `incomparable`). Also
`?change=`, `?q=` (text in the test id), `?limit=` (1–200, 50) and `?cursor=`.

- `keys` and `changes` are over the whole comparison whatever is filtered; `matching` counts what
  the filters leave. `subcounts` are parts of `changes`, never added to them. `matched` compares the
  two pass rates over the tests with a verdict on both sides only.
- Each build answers `active` (a session running) and `incomplete` (tests left without a verdict
  while none runs, or sessions that reported no test). `warnings` say when a repository is not
  known or differs, and when a side has no test.
- The whole answer is read at one moment, `observedAt`. A cursor of a comparison that has changed
  is `409 comparison_changed`: start again without it.
- `404 unknown_build` for either build, before anything is said of the two. Then `400 same_build`,
  `409 ambiguous_build` (older builds that share a name) and `400 different_repository`, unless
  `allowDifferentRepository=true`. `503 busy` with `Retry-After` when it takes longer than
  `XENON_COMPARISON_TIMEOUT_MS` or `XENON_COMPARISON_CONCURRENCY` are being read; never a partial
  answer.

## v1 session groups — `/xenon/api/v1/session-groups` (Built, XEN-130)

Several devices for one request, all or none (ADR-0022). Each member is an ordinary session
(above), with its own `sessionId`, lease and fencing token; the members are granted, renewed and
ended together. Renewing or ending any member at `/xenon/api/v1/sessions/:sessionId` renews or
ends the whole group. Permissions, creator binding and `404` for another organisation are those of
sessions.

### `POST /`

```json
{
  "devices": [
    { "role": "caller", "capabilities": { "platformName": "Android" } },
    { "role": "callee", "capabilities": { "platformName": "iOS", "xenon:pool": "payments" } }
  ],
  "ttlMs": 300000,
  "queueTimeoutMs": 300000,
  "priority": 0,
  "waitMs": 0
}
```

1 to 10 members; `role` is unique in the group, letters, digits, `_`, `.`, `-`, up to 64
characters. Each member's capabilities follow `POST /sessions` (selection, pools, reservations,
`xenon:record`) and are refused the same way before anything is queued; a malformed group is
`400 { error: "invalid_group", message }`; `"manual": true` is `400 manual_not_allowed`. A queued group is one place in line; while it waits,
the free devices it would take are held back from requests behind it. A `traceparent` header
puts every member's spans in the caller's trace, as for one session (ADR-0040).

| Status | Body                                                                                          |
| ------ | --------------------------------------------------------------------------------------------- |
| `201`  | `{ groupId, status: "ALLOCATED", members: [{ role, ...allocated session }] }`                 |
| `202`  | `{ groupId, status: "QUEUED", position, deadlineAt, members: [{ role, ...queued session }] }` |
| `503`  | `{ groupId, status: "FAILED", reason, members }`                                              |
| `408`  | `{ groupId, status: "TIMED_OUT", reason, members }`                                           |

### `GET /:groupId`

The current outcome (same shapes, plus `CANCELLED`, `ENDED`, `EXPIRED`: once any member's lease
runs out, every member is `EXPIRED`). `404` if unknown.

### `POST /:groupId/renew` — `{ "ttlMs": 300000 }`

`200 { groupId, expiresAt }` for every member at once, or `409` once any member's lease is gone.

### `DELETE /:groupId`

Cancels a waiting group or ends every member's session (`?result=failed&reason=...`); `204`, or
`404` when nothing was left.

## SDK leases — `/xenon/api/v1/sdk` and `/xenon/api/sdk` (Built, XEN-185)

The plugin's lease routes, bodies and error codes, at both prefixes (ADR-0030). A lease holds 1 to
8 devices for a pipeline or an agent, all or none; its devices are reserved for it, and only its
creator's sessions that name it take one. Everything below needs `reservations:own`, except
`GET /version` and `GET /leases` (`devices:read`). `/leases/:id` routes need the lease token in
`x-xenon-lease-token`. An unknown lease, another organisation's and a wrong token all answer
`403 { error: "token_mismatch" }`; a missing header is `403 missing_lease_token`.

### `POST /leases`

```json
{
  "filters": { "platform": "android", "tags": ["lab-row-3"], "excludeTags": ["authoring"] },
  "durationMs": 1800000,
  "heartbeatSeconds": 30,
  "waitMs": 0,
  "reason": "nightly",
  "buildId": "build-42"
}
```

`filters` (one device) or `members: [{ filters }]` (1 to 8), never both. Filters: `platform`
(`android` or `ios`, required), `udid`, `host` (the device row's host, exactly), `deviceType`
(`real`, `emulator`, `simulator`), `tags` (all of them), `excludeTags` (none of them),
`platformVersion` or `sdk` (that version: `14` admits 14.x), `minSDK`, `maxSDK`, `deviceName`
(any case); anything else, `teamId` included, is ignored. `durationMs` is kept within 1 minute and
24 hours (default 30 minutes), `heartbeatSeconds` within 10 and 300 (default 30), `waitMs` 0 to 3600000.

| Status | Body                                                                                                                                                         |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `201`  | `{ leaseId, leaseToken, status: "granted", device, expiresAt, heartbeatSeconds, allocatedPorts: {}, appiumCapabilities, members: [{ index, device, ... }] }` |
| `202`  | `{ leaseId, leaseToken, status: "waiting", position, waitUntil, heartbeatSeconds }` (with `waitMs` > 0)                                                      |
| `400`  | `{ error: "bad_request", details }`                                                                                                                          |
| `404`  | `{ error: "no_matching_device", message }`: no device the caller may use could ever serve it                                                                 |
| `409`  | `{ error: "all_matching_busy", message, retryAfterMs: 2000 }`                                                                                                |

`"manual": true` in the body is `400 { error: "manual_not_allowed", message }`: a lease is never a
manual session (ADR-0059).

`device` is `{ udid, host, platform, sdk, name, screen, realDevice }`; member 0 also fills the
top-level fields. `appiumCapabilities` carry `platformName`, `appium:automationName`,
`appium:udid`, `appium:deviceName`, `appium:platformVersion`, `appium:newCommandTimeout: 120`,
`xenon:lease`, `xenon:leaseMember` and the plugin's `xe:options { leaseId, leaseToken,
leaseMember, buildId? }`. `leaseToken` is stored only as a hash. A waiting lease waits in one line
with sessions, in arrival order; one with `waitMs` 0 counts as the last in line. A REST lease
always needs heartbeats: only `/xenon/mcp` takes heartbeat-free ones.

### `GET /leases/:id?waitMs=`

`200` with the granted body, `202` with the waiting one, `410 { error: "gone", message, reason? }`
once it has ended (`reason`: `released`, `missed_heartbeats`, `expired`, `wait_timed_out`,
`member <i> (<udid>) disconnected|maintenance|quarantined`). Counts as a heartbeat. With `waitMs`
(at most 25000) a waiting lease is answered as soon as it is granted or its position changes.

### `POST /leases/:id/heartbeat`

`{ heartbeatedAt, expiresAt }`, plus `status: "waiting"` and `position` while it waits. A lease
ends after three missed heartbeats; heartbeats do not move `expiresAt`.

### `POST /leases/:id/extend` — `{ "durationMs": 1800000 }`

`{ expiresAt }`: at least `durationMs` from now, never shorter than before, at most 24 hours after
the grant. Counts as a heartbeat. `409 lease_waiting` while it waits; `400` without `durationMs`.

### `DELETE /leases/:id`

`204`: releases the devices or gives up the wait. `404 not_found` once it had already ended.

### `GET /leases`

`{ leases: [{ leaseId, state, createdBy, heartbeatFree, expiresAt, waitUntil, reason, devices }] }`:
the organisation's live leases, never a token.

### `GET /version`

`{ pluginVersion, supports: ["leases", "heartbeat", "lease-groups", "lease-queue"] }`.

### Sessions on a lease

Name it in the session's capabilities: `xenon:lease` (and `xenon:leaseMember`, required for a
lease of several devices), or the plugin's `xe:options.leaseId` / `leaseMember` at `/wd/hub`. Only
the lease's creator may; anyone else, and a lease that has ended or is unknown, is
`403 { error: "lease_not_held" }` (`/wd/hub`: `session not created`). A lease still waiting is
`409 lease_waiting`. The session takes the member's device only, and keeps it if the lease ends
first.

## MCP — `/xenon/mcp` (Built, XEN-185)

MCP Streamable HTTP for AI agents (ADR-0030), stateless: `POST` only (`405` otherwise), JSON
answers. Authentication is an API key (`X-Xenon-API-Key` or `Authorization: Bearer`) or an agent's
OAuth access token (`Authorization: Bearer xoa_…`, ADR-0045, below), never the dashboard cookie, a
stream token or a WebDriver token. `401` without one, with
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource/xenon/mcp"`
(and `error="invalid_token"` when a credential was sent). A request whose `Origin` is another
site's is `403 { error: "forbidden_origin" }`. A caller sees only the tools it may call:

| Tool                         | Needs              | Answers                                                                         |
| ---------------------------- | ------------------ | ------------------------------------------------------------------------------- |
| `xenon_lab_info`             | any caller         | `{ version, features, organizationId, userId, actorType, role, scopes }`        |
| `xenon_list_devices`         | `devices:read`     | `[{ udid, name, platform, os, busy, lockedBy?, host, myLease? }]`               |
| `xenon_acquire_device`       | `reservations:own` | `{ udid, host, lockId, leaseToken, appiumCapabilities }` (heartbeat-free)       |
| `xenon_release_device`       | `reservations:own` | `{ released: true }`                                                            |
| `xenon_extend_device`        | `reservations:own` | `{ lockId, expiresAt }`                                                         |
| `xenon_session_capabilities` | `sessions:create`  | `{ remoteServerUrl, capabilities: { alwaysMatch, firstMatch }, expiresAt }`     |
| `xenon_list_apps`            | `artifacts:read`   | `{ apps: [{ appId, app, name, platform, packageId, version, ...}], truncated }` |

A refusal is a tool error whose text is `{ error, message }` with the lease routes' codes, plus
`not_found` and `ambiguous_phone` (two devices share the udid: pass `host`).
`remoteServerUrl` is `<origin>/wd/hub` with a WebDriver token as its Basic password: valid on
`/wd/hub` only, as the caller, for a day at most and never past the caller's key or OAuth grant,
which it stands on (revoking either refuses it). The lease token is not in the answer's
capabilities.

`xenon_list_apps` (`{ platform?, packageId?, limit? }`, 1 to 50, default 20) lists the app
library as the caller, newest first; each build's `app` is `xenon://<appId>`, which a session
names as `appium:app` (ADR-0060). Every build also has `buildNumber`, `buildTarget` (`device` or
`simulator`), `uploadedAt`, `teamId` and, for an iPhone build with a provisioning profile,
`profile { kind, expiresAt, expired, anyDevice }` (`expired` null when unreadable). Served only where the app library is (artifact storage).

### Agent sign-in (OAuth 2.1, ADR-0045)

Discovery, open, on the Hub's root (origin: `XENON_PUBLIC_URL`'s, else the request's):

- `GET /.well-known/oauth-protected-resource/xenon/mcp` (and `/.well-known/oauth-protected-resource`):
  `{ resource: "<origin>/xenon/mcp", authorization_servers: [origin], scopes_supported,
bearer_methods_supported: ["header"], resource_name }`.
- `GET /.well-known/oauth-authorization-server`: issuer, the four endpoints below,
  `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code",
"refresh_token"]`, `code_challenge_methods_supported: ["S256"]`,
  `token_endpoint_auth_methods_supported: ["none"]`, `client_id_metadata_document_supported: false`.

`scopes_supported` is `devices:read`, `reservations:own`, `sessions:create`, `artifacts:read`. Errors of the public
routes are OAuth's `{ error, error_description }`: `400`, `401` (`invalid_client`), `429`
(`Retry-After`).

| Route                                    | Credential               | Answers                                                                                                                                                                  |
| ---------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /xenon/api/v1/oauth/register`      | none (20/h per address)  | `201` a public client `{ client_id, client_name, redirect_uris, token_endpoint_auth_method: "none", … }`; redirect URIs https or loopback http only                      |
| `GET /xenon/api/v1/oauth/authorize`      | none (100/15 min)        | `302` to `/xenon/#/oauth/consent/<id>`; every error answered directly (never redirected to the agent)                                                                    |
| `POST /xenon/api/v1/oauth/token` (form)  | none (50/15 min)         | `authorization_code` + `code_verifier`, or `refresh_token` (rotated): `{ access_token: "xoa_…", token_type: "Bearer", expires_in: 3600, scope, refresh_token: "xor_…" }` |
| `POST /xenon/api/v1/oauth/revoke` (form) | none (50/15 min)         | `200 {}`; a token of the client revokes its grant, anything else does nothing                                                                                            |
| `GET /xenon/api/v1/oauth/consent/:id`    | dashboard cookie only    | `{ id, client: { id, name }, redirectUri, redirectHost, scopes, expiresAt }`; binds the request to its first viewer; `403 dashboard_sign_in_required` for a key          |
| `POST /xenon/api/v1/oauth/consent/:id`   | cookie + `X-Xenon-CSRF`  | `{ allow }` once → `{ redirectTo }` (the agent's redirect URI with `code` and `state`, or `error=access_denied`)                                                         |
| `GET /xenon/api/v1/oauth/grants`         | any (own)                | `{ items: [{ id, clientId, clientName, userId, scopes, createdAt, lastUsedAt, expiresAt }] }`                                                                            |
| `DELETE /xenon/api/v1/oauth/grants/:id`  | own, or `members:manage` | `204`; its tokens stop at once, WebDriver tokens minted under it too, its agent leases end `grant_revoked`                                                               |

A consent request another person opened, another organisation's, an answered or expired one and
an unknown id are the same `404`; so is a grant the caller may not revoke.

Self-healing adds `xenon_healing_events` (`{ sessionId }` → `[{ selector, strategy, tier,
healedSelector, confidence, isSuccess, createdAt }]`, `not_found` for a session the organisation
does not have) and `xenon_selector_health` (`{ appId?, selector?, limit? }` → the list of
`/healing/selector-health`), both `devices:read`.

Run reports add two read-only tools for an agent that ran a suite itself. Both need
`artifacts:read` and read as the caller (team pools included; hidden and unknown are the same
`not_found`), give no URL or capabilities, and cut session, device and build names, failure
reasons, likely causes, command names, paths, errors and locators, heal selectors, crash processes
and crash summaries at 1,000 characters.

- `xenon_build_report`: `{ build }`, 1 to 1,000 characters, the exact `xenon:build` →
  `{ build, totals, running, complete, devices, sessions, truncated, failuresTruncated }`. At most
  200 sessions, newest first, each `status` a bucket (`passed`, `failed`, `running`, `other`);
  failure detail for the 20 newest failed ones (`failuresTruncated` when the build has more
  failures than were detailed), with crash and ANR counts. `complete` means no session is running
  now (also between two tests, or while others wait for a device), not that the suite has finished.
  The totals and the session list are two reads, so a session that starts or ends between them may
  count one way and be listed another. A session that never got a device (such as one that timed
  out in the queue) is not counted, nor is a manual session (builds hold test runs only).
  `likelyCause` needs the organisation's AI provider.
- `xenon_session_report`: `{ sessionId }` → the session's `id`, `build`, `status` (the same bucket
  as the build report's; a manual session, which never passed or failed, is `running` or `ended`,
  its reason still under `failure`, ADR-0059), `origin` (`test` or `manual`), `startedAt`, `endedAt`, `failure`, `firstFailure`, `recent` (the last 30
  commands), `timelineTruncated` (the timeline reached its cap, so later entries are missing),
  `crashes`, `heals` (each with `strategy`, `selector`, `healedStrategy`, `healedSelector` and
  `tier`; the newest 100, `healsTruncated` when there are more) and `artifacts` (the newest 50,
  `artifactsTruncated` when there are more; by id, kind, name, size and `createdAt`; a network
  capture only with `devices:control`). `firstFailure` and each `recent` command carry `kind`,
  `detail` (the locator, script or step name) and `screenshotArtifactId`, as `/commands` does.
  `firstFailure` is the first entry that failed or is the test's failed verdict; it may be an
  expected miss, such as a client polling for an element.

## Self-healing — `/xenon/api/v1/healing` and `/xenon/api/healing` (Built, XEN-186)

Self-healing on `/wd/hub` (ADR-0031, ADR-0047): a root `find element` that answers
`no such element` may be answered by one of the plugin's tiers, in order:

| Tier | `X-Xenon-Healed` | Answers with                                                                                              | Runs when                                                                                       |
| ---- | ---------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1, 2 | `Fuzzy XML`      | Appium's element for an XPath to what fits the learnt fingerprint                                         | the locator was learnt                                                                          |
| 3    | `OCR`            | the real element under the words on screen (an attribute XPath), else a virtual `omni_heal_ocr_…` element | the fingerprint has words, or the locator names text (accessibility id, `@text`, `@label`, ...) |
| 4    | `Visual AI`      | as OCR, else a virtual `omni_heal_ai_…` element                                                           | the organisation's provider, "send screenshots", and not `xenon:aiVision: false`                |
| 5    | `LLM`            | Appium's element for the provider's XPath: exactly one, of the type the locator learnt or names           | the session lists 5, the organisation's "send page source", and not `xenon:aiVision: false`     |

A virtual element answers click, rect, location, size, displayed, enabled, text (OCR only) and
send keys, as the `-custom:ai-*` locators' do (ADR-0041); anything else is `unsupported
operation`. Such an id inside a body (an actions origin, a `mobile:` script) is forwarded, and
Appium refuses it. The timeline gets a `heal` entry naming the tier. On by default
(`XENON_SELF_HEALING=0` makes it off by default); a session's `xenon:selfHealing` `true` or
`false` wins over the default. `xenon:healingTiers` (the plugin's `xe:options.healingTiers`,
translated) is a list of tier numbers 1 to 5: exactly those run, `[]` turns healing and learning
off, and a value that is not such a list runs `[1, 2, 3]`. Without it a session runs 1 to 4. A
heal takes 40 s at most.

The plugin's routes, also at its own path; reading needs `devices:read`, deciding `sessions:create`.
A selector is `(appId, strategy, selector)`; `appId` is `''` when the session named no app.

| Route                                                                                    | Answers                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ---------------------------------- | -------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /events?sessionId&limit`                                                            | `{ events: [{ id, sessionId, commandId, deviceUdid, deviceName, devicePlatform, appId, commandName, originalStrategy, originalSelector, healedStrategy, healedSelector, confidence, tier, isSuccess, durationMs, createdAt }], todayCount }` |
| `GET /selector-health?selector&appId&limit`                                              | `[{ selector, strategy, appId, healCount, topTier, suggestedRewrite, state, lastHealedAt, etalonAge? }]` (365 days)                                                                                                                          |
| `GET /summary?windowDays`                                                                | `{ windowDays, current, prior: { totalHeals, distinctSelectors, sessionsTouched, byTier, timeSpentMs }, resolvedCount, pendingCount, trend: [{ t, heals, aiHeals }] }`                                                                       |
| `GET /selectors?tab=fix\                                                                 | verifying\                                                                                                                                                                                                                                   | fixed\  | muted&days&q&platform&sort=heals\  | recent\  | time&page&pageSize` | `{ tab, days, page, pageSize, total, counts, items: [{ appId, strategy, selector, heals, sessions, lastHealedAt, timeSpentMs, topMethod, suggestion, state }], canAct }` |
| `GET /selectors/detail?strategy&selector&appId&days`                                     | `{ ..., heals, sessions, daily, suggestions, platforms, recent, state, activity, canAct }`; `404 not_found`                                                                                                                                  |
| `GET /fingerprint?strategy&selector&appId&platform`                                      | `{ platform, appId, strategy, selector, learntAt, updatedAt, type, hasIdentity, identityAttributes, platforms }`: names, never values; `404`                                                                                                 |
| `POST /selector/state { original_strategy, original_selector, appId?, action, reason? }` | `{ state }`; `action` is `mark_fixed`, `cancel_verification`, `mute` or `unmute`; `409 { error: "invalid_transition", currentStatus }` from the wrong state; `404` for a selector the organisation never healed                              |

`state` is null (to fix) or `{ status: active|pending|resolved|muted, cleanBuilds, fixedAt,
fixedBy, resolvedAt, mutedAt, mutedBy, muteReason, brokeAgain }`. Each heal queues the
`healing_event` webhook (ADR-0028).

The organisation's default, on `/xenon/api/v1/healing` only (not the plugin's path):
`GET /settings` (`devices:read`) answers `{ enabled, hubDefault, effective, updatedAt }`, where
`enabled` is the organisation's own choice or null. `PUT /settings { enabled: true|false|null }`
(`healing:manage`, org admins) sets it. Null removes it, so `XENON_SELF_HEALING` applies again.
Anything else is `400 bad_request`. It is audited as `healing.settings_update`. A session's
`xenon:selfHealing` beats the organisation's choice, which beats the Hub's. Session start caches
the choice per organisation for 30 s (ADR-0031, amended 2026-11-30).

Hotspots, the CI gate and the digest, at both paths. Heals on devices hidden from the caller
(team pools, ADR-0038) are in no number:

| Route                                                                                   | Answers                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /hotspots?windowDays&limit&tier&platform&status` (`devices:read`)                  | `{ windowDays, totalScanned, filters: { tier, platform, status }, hotspots }`; window 30 days, limit 20 (1..100); `status` `active` (default), `pending`, `resolved`, `muted` or `all`                                    |
| `GET /hotspots/violations?windowDays&minHealCount&tier&platform&build` (`devices:read`) | `{ windowDays, minHealCount, filters: { tier, platform, buildId }, violationCount, totalHeals, distinctSelectors, violations }`; 7 days, 5 heals, `active` only, at most 100; always 200; `build` is a build's name or id |
| `POST /digest/send { windowDays, limit, minHealCount }` (`webhooks:manage`)             | `{ sent, windowDays, hotspotsIncluded }`: the organisation's `active` hotspots (7 days, 5, 2 heals) queued as one `selector_health_digest` event, one delivery per subscribed webhook; audited `selector.digest_sent`     |

A hotspot is `{ appId, originalStrategy, originalSelector, healCount, sessionCount, topTier,
suggestedRewrite, suggestedStrategy, suggestedRewriteShare, averageConfidence, firstHealedAt,
lastHealedAt, state }`. Its `state` is null or the plugin's snake_case `SelectorState` fields
(`id, original_strategy, original_selector, status, fixed_at, fixed_by_api_key, resolved_at,
muted_at, muted_by_api_key, regression_count, clean_builds_count, last_event_at`) beside the
camelCase `state` above. Only the window's 5000 most recent heals are read. The digest's `sent`
is 0 when no webhook subscribes or every subscriber's backlog is full.

The plugin's older reads, at `/xenon/api/healing` only (`devices:read`), in its shapes:
`GET /selector?value&windowDays` → `{ originalSelector, windowDays, healCount, sessionCount,
byTier, byPlatform, byBuild, alternates, timeline }` (`400 { error: true }` without `value`);
`GET /state/muted?limit&offset` → `{ muted: [{ original_strategy, original_selector, muted_at,
muted_by_api_key, last_healed_at, regression_count, appId, muted_by, mute_reason }], total,
limit, offset }`; `GET /state/:strategy/:value?appId` → `{ state }` in the plugin's field names
plus `appId`, `fixed_by`, `muted_by` and `mute_reason`, or `{ state: null }`. `*_by_api_key` is
always null: the Hub records who acted, not with which key.

## Retention — `/xenon/api/v1/retention` (Built, ADR-0051)

`GET /xenon/api/v1/retention` (`artifacts:read`) answers `artifacts.<kind>` for `screenshot`,
`video`, `device_log`, `network_capture` and `other`, and `audit`, each `{ days, hubDefault,
effective }` (days: the organisation's own value, null for the Hub's; 0 keeps forever), plus
`legalHold`, `legalHoldReason` and `updatedAt`. `PUT` (`retention:manage`, org admins) changes only
the fields sent: `artifacts.<kind>` (0..3650 or null; restamps the organisation's stored artifacts
of that kind), `auditDays` (null, 0, or at least `XENON_AUDIT_RETENTION_DAYS`), `legalHold`,
`legalHoldReason` (at most 500 characters). Anything else is 400 `bad_request`. Audited as
`retention.settings_update`; the sweep's deletions as `artifact.retention_purge` (actor `system`,
counts only).

## Network capture (Built, ADR-0034)

`xenon:networkCapture` (`true` or `{ captureBodies, bufferSize, includeHosts, excludeHosts,
mocks }`), or the plugin's `xe:interceptor` in its object or flat form, captures an Android
session's HTTP(S) on its Node:

- **Refused (400):** on iOS, with the `Offline` network profile or `xenon:airplaneMode`, and for a malformed option or
  mock. A Node that cannot capture makes it `500 session not created`.
- **Mid-session:** `xenon: addMock` (a rule `{ id?, match: { url, method? }, respondWith |
rewriteRequest | rewriteResponse }`), `removeMock { id }`, `clearMocks`, `getMocks`,
  `getRequests` and `exportHar`, also as `xe:`. A session that does not capture answers `400`.
  `setNetworkProfile Offline` and `setAirplaneMode true` are `400` while capturing.
- **At the end:** the HAR is a `network_capture` artifact of the session. Listing, reading and
  downloading one needs `devices:control`; otherwise it is answered as if it did not exist.
- **The CA bundle:** `GET /xenon/api/v1/network-capture/ca` (`devices:read`) answers the PEM
  certificates of the organisation's Nodes' capture CAs, for a debug build's
  `network_security_config`.
- **On emulators** (XEN-136, ADR-0034 amendments): on an Android emulator below API 34 with root
  that needs no adbd restart, the Node puts its CA in the system trust store for the session, so
  every app trusting the store is decrypted. Then `includeHosts`, if given, are the only hosts
  decrypted; without them, Google and Android system endpoints (`*.googleapis.com`,
  `*.google.com`, `*.gstatic.com`, `*.android.com`, `*.googleusercontent.com`, `*.gvt1.com`,
  `*.gvt2.com`, `*.ggpht.com`, `*.youtube.com`) are passed through untouched and appear only as
  pass-through entries. The `session.network_capture` audit says `caInstalled` (and `caReason`; `ios_profile` for an
  iPhone, which trusts the CA through its setup's profile).

## Lab operations — `/xenon/api/v1/lab`, `/xenon/api/v1/metrics` (Built, ADR-0033)

All need `devices:read` and answer for the caller's organisation; changing alert settings needs
`devices:maintain` and is audited (`lab.alert_settings`).

| Route                                        | Answers                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /lab/health`                            | `{ generatedAt, nodes: [{ id, name, status, degradedReasons, lastHeartbeatAt, devices }], devices: { total, byLifecycle, byConnection }, attention: [{ kind, subjectType, id, name, since, detail }], queue: { waiting, oldestQueuedAt, oldestWaitMs }, last24h: { sessions, passed, failed, running, failureRate, quarantines, cleanupFailures }, alerts }` |
| `GET /lab/utilisation?days=1..90&by=device\  | node`                                                                                                                                                                                                                                                                                                                                                        | `{ by, days, from, to, items: [{ id, name, …, knownMs, shares: { maintenance, quarantined, offline, inUse, reserved, cleanup, available, preparing }, utilisation, availability, sessions, passed, failed, failureRate }] }` |
| `GET /lab/alerts?state=open\                 | all&limit`                                                                                                                                                                                                                                                                                                                                                   | `{ alerts: [{ id, kind, state, subjectType, subjectId, subjectName, detail, openedAt, resolvedAt, occurrences }] }`                                                                                                          |
| `GET /lab/alert-settings`                    | `{ nodeOfflineMinutes, deviceOfflineMinutes, queueWaitMinutes, canChange }` (defaults 5, 30, 15)                                                                                                                                                                                                                                                             |
| `PUT /lab/alert-settings`                    | the settings; each whole minutes 0 (off) to 10080, else `400`                                                                                                                                                                                                                                                                                                |
| `GET /metrics`                               | Prometheus text 0.0.4: `xenon_devices`, `xenon_nodes`, `xenon_queue_waiting`, `xenon_queue_oldest_wait_seconds`, `xenon_sessions_running`, `xenon_sessions_last_24h`, `xenon_quarantines_last_24h`, `xenon_cleanup_failures_last_24h`, `xenon_heals_last_24h`, `xenon_alerts_open`; no udid or name in a label                                               |

`attention` kinds: `node_offline`, `node_degraded`, `device_quarantined`, `device_maintenance`,
`device_offline` (on a Node that is up), `cleanup_stuck` (over 10 minutes), `device_health`. A
Node is offline when its row is not `ONLINE` or it has not heartbeated for 2 minutes. Alerts
(`node_offline`, `device_offline`, `queue_stalled`) open and resolve once each, after a 3-minute
grace from the Hub's start, and are sent as the `lab_alert` webhook event. Session counts
(`last24h`, `xenon_sessions_running`, `xenon_sessions_last_24h`, utilisation's `sessions`,
`passed`, `failed`) are test runs only; a manual session's hold still counts in the time shares
(ADR-0059).

## v1 devices — `/xenon/api/v1/devices` (Built)

`GET /` (`devices:read`) → the caller's organisation's devices known through Nodes:

```json
[
  {
    "id": "…",
    "udid": "…",
    "name": "Google Pixel 9 Pro XL",
    "platform": "android",
    "osVersion": "17",
    "state": "AVAILABLE",
    "stateReason": null,
    "connectionState": "CONNECTED",
    "identityConflict": false,
    "nodeId": "…",
    "nodeName": "mac-lab-01",
    "nodeOnline": true,
    "viewers": 0,
    "model": "Pixel 9 Pro XL",
    "manufacturer": "Google",
    "metadata": { "rack": "B2" },
    "pool": "payments",
    "groups": ["smoke-phones"],
    "capabilities": ["stream.open", "screen.input", "device.screenshot", "app.launch", "…"]
  }
]
```

`capabilities` is what the device's Node will attempt on it (ADR-0019): command names, plus
`session.recording` and `screen.input`. `null` when the Node is too old to report them, which means
unknown, not none. App actions, screenshots and recordings the device does not list are refused
(`501 unsupported`, or a recording `unavailable: device_unsupported`) before anything is sent.

`identityConflict` is true when another row of the same udid in the organisation has a claim on
the phone: another Node reports it, or a lease on that row is still active (XEN-104,
`device-lifecycle.md`). Such a device is not granted until the other claim ends.

`model` and `manufacturer` are the Node's report (null from an older Node). `metadata` is people's
notes on the device, set with `PUT /:id/metadata` `{ "metadata": { "rack": "B2" } }`
(`devices:maintain`; at most 32 keys of up to 64 characters, values up to 256; it replaces the
object). It is shown, never matched. `pool` and `groups` are names (ADR-0020).

`sessionId` is the session using the device, `reservedBy` / `reservedUntil` who holds it set
aside: a reservation's owner, or for an SDK lease its creator, with `sdkLeaseId` naming that lease
(never its token, ADR-0030).

### Pools and groups — `/xenon/api/v1/pools`, `/xenon/api/v1/groups` (Built, ADR-0020)

A group is a named set of devices a request can ask for (`xenon:group`). A pool is a named set of
devices plus the users and service accounts they may be granted to; a device is in at most one
pool. Devices are named by udid, members by `{ "type": "user" | "service_account" | "bootstrap",
"id" }`; there is no admin bypass.

| Route         | Needs              | Result                                                                                    |
| ------------- | ------------------ | ----------------------------------------------------------------------------------------- |
| `GET /`       | `devices:read`     | `{ pools: [...] }` or `{ groups: [...] }`, by name                                        |
| `POST /`      | `devices:maintain` | `{ name, description?, devices?, members? }` (members: pools only) → `201` the pool/group |
| `GET /:id`    | `devices:read`     | `{ id, name, description, devices, members? (pools), createdAt, updatedAt }`              |
| `PATCH /:id`  | `devices:maintain` | replaces each field given → `200`                                                         |
| `DELETE /:id` | `devices:maintain` | `204`; its devices become unrestricted                                                    |

`400 { error: "invalid_request" | "unknown_device" | "unknown_member", message }` (a udid or member
of another organisation is unknown), `409 { error: "name_taken" }`, `409 { error:
"device_in_another_pool", devices }`; another organisation's pool or group is `404`.

### Stream tokens — `POST /xenon/api/v1/stream-tokens` (Built, ADR-0015)

Mints a view-only token for one media path, in the caller's organisation. The token is in the body
only (`Cache-Control: no-store`) and never logged.

| Body                                                   | Needs                           | Result                                                                                      |
| ------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------- |
| `{ target: "screen", udid }`                           | `streams:view`                  | `201 { token, target, share: false, expiresAt }`: 60 s to open one viewer, once             |
| `{ target: "screen", udid, share: true, ttlSeconds? }` | `streams:view`, `streams:share` | `201 { …, share: true, url }`: a link `/xenon/#/watch/<token>`, 60–86 400 s (default 3 600) |

`404` for a `screen` device that is unknown or another organisation's; `400` bad body (the legacy
`control` and `video` targets are retired: `400`); `403` a
missing permission (`{ error, permission }`). An own token is checked, and spent, when the viewer opens; a share
link also while it is open, and may be opened again. No token outlives the key or browser session
that minted it. Either stops resolving when what it was minted with does: the key
(revoked, expired, owner disabled), the browser session (own token), or, for a share link minted by
a signed-in person, their membership and password (signing out does not end it).

### Live screen — WebSocket `/xenon/api/v1/devices/:udid/screen[?session=…]`

- Authenticated by a key header, a stream token `?token=` (view only: `?session=` is ignored), else
  the cookie (with an allowed `Origin`). Needs
  `streams:view`. Input needs `devices:control` and, unless org admin or platform admin with `devices:maintain`
  in scope, being the
  creator of `session`.
- Refused at upgrade: `401` bad credential, `403` no `streams:view` or bad `Origin`, `404` unknown
  device or another organisation's, `409` Node offline, `503` credentials cannot be checked. A
  stream token is not refused for an offline Node: its viewer opens and is closed at once with
  `4409`, since a browser cannot read a refused upgrade's status.
- Closed later with `4401` when the credential is revoked or expires (a share link at its expiry),
  `4403` when it no longer allows watching (re-checked every 2 s).
- Client → server `{type:"auth", key}` (ADR-0015): on a viewer opened with an own stream token, the
  key of the same organisation and actor replaces the token, so a dashboard signed in with a key can
  take control without putting the key in a URL. Refused with `4401` on a share-link viewer or for
  any other key.
- Server → client text: `{type:"status", state:"starting"|"streaming", control}`,
  `{type:"meta", width, height}`, `{type:"error", message}`, `{type:"ended", reason}`.
- Server → client binary: 1 byte flags (bit 0 codec config, bit 1 keyframe), 8 bytes big-endian
  pts (µs), H.264 Annex B access unit. The client prepends the last config to each keyframe.
- Client → server text (only honoured when the caller has `devices:control` and `session` is a
  session of the caller's organisation holding the device's lease; an engineer only for a session
  they created):
  `{t:"touch", a:0|1|2, x, y}` (down/up/move, stream pixels), `{t:"key", code}` (Android key code;
  3 Home, 4 Back, 187 Recents/App switcher), `{t:"text", s}` (≤ 300 chars).

## v1 artifacts — `/xenon/api/v1/artifacts` (Built)

Files in object storage (ADR-0012), all needing `artifacts:read` (every role). Only verified
(`AVAILABLE`) artifacts of the caller's organisation are visible; anything else is `404`. Nodes
upload through the control channel (`node-protocol.md`), not through REST.

- `GET /[?sessionId=&deviceId=&kind=&limit=&after=]` → `{ "items": [Artifact], "next": id | null }`,
  newest first, `limit` 1–200 (default 50), `after` = the previous page's `next`. `kind` is
  `screenshot`, `video`, `device_log`, `other` or `app` (an app library file) (else `400`).
- `GET /:artifactId` → one `Artifact`:

```json
{
  "id": "0b6e4f7a-…",
  "kind": "screenshot",
  "name": "failure-step-3.png",
  "contentType": "image/png",
  "sizeBytes": 48213,
  "sha256": "9f86d0…",
  "sessionId": "…",
  "deviceId": "…",
  "nodeId": "…",
  "createdAt": "2026-11-22T10:00:00.000Z",
  "completedAt": "2026-11-22T10:00:01.000Z",
  "expiresAt": null
}
```

- `GET /:artifactId/download` → `{ "url": "https://…", "expiresAt": "…" }` with
  `Cache-Control: no-store`: a presigned GET to the object store, valid
  `XENON_ARTIFACT_DOWNLOAD_TTL_S` (60 s by default), forcing `Content-Disposition: attachment`. It
  carries no Xenon credential; treat it as a secret until it expires. `503`
  `{ "error": "artifact_storage_unavailable" }` when the Hub has no storage configured.

## v1 app library — `/xenon/api/v1/apps` (Built, XEN-111)

APKs, IPAs and zipped simulator `.app`s uploaded once per organisation and installed on devices a
session holds. The file is an `app` artifact (ADR-0012); its identity (platform, package or bundle
id, version, build) and build target are read by the Hub from the stored file
(`AndroidManifest.xml`, the app's own `Payload/*.app/Info.plist`, or `X.app/Info.plist` of a zipped
`.app`), never from the file name or the client. `buildTarget` is `simulator` for a zipped `.app`
whose `CFBundleSupportedPlatforms` names `iPhoneSimulator` (installed only on iOS simulators,
ADR-0039) and `device` for an APK or IPA. Reading needs `artifacts:read`, uploading and deleting
`apps:manage` (engineer and up), device actions `devices:control`. Another organisation's app,
upload or session is `404`.

- `GET /[?platform=android|ios&packageId=&limit=&after=]` → `{ "items": [App], "next" }`, newest
  first. `GET /:appId` → one App:

```json
{
  "id": "…",
  "platform": "android",
  "packageId": "com.example.shop",
  "version": "1.2.3",
  "buildNumber": "42",
  "name": "shop.apk",
  "sizeBytes": 18239748,
  "sha256": "9f86d0…",
  "artifactId": "…",
  "signing": { "platform": "android", "schemes": ["v2", "v3"] },
  "buildTarget": "device",
  "createdBy": { "type": "user", "id": "…" },
  "createdAt": "…"
}
```

- `POST /uploads` `{ fileName (.apk|.ipa|.zip), sizeBytes, sha256 (hex) }` → `201 { uploadId, upload:
{ url, method: "PUT", headers, expiresAt } }`; PUT the file to `url` with exactly `headers` (size,
  type, checksum and encryption are signed). The same bytes already in the library answer
  `200 { app, upload: null }`. `400` invalid request, `413` over `XENON_ARTIFACT_MAX_BYTES`, `503`
  without storage. A browser upload needs the bucket's CORS rules to allow the dashboard's origin
  (PUT with `content-type`, `x-amz-checksum-sha256`, `x-amz-server-side-encryption`).
- Signing (XEN-112), read from the file at upload: an APK's `schemes` (`v1`, `v2`, `v3`, `v3.1`);
  an IPA's `profile` `{ name, uuid, teamId, kind: development | ad_hoc | enterprise, expiresAt,
devices: [udid] | "all" }`; a simulator build's `{ platform: "ios", target: "simulator",
  codeSigned }` (no profile: a simulator runs unsigned apps). `null` for apps uploaded before XEN-112. The profile's CMS signature
  is not verified by the Hub (iOS does that on install).
- `POST /uploads/:uploadId/complete` → `201 { app }` (`200` if already completed). `409
not_uploaded` before the PUT; `422 verification_failed` (size, checksum or encryption differ) or
  `422 invalid_app` (not an APK, IPA or zipped `.app`, more than one app, a zipped `.app` with
  anything beside it but `__MACOSX/`, a name twice, or no valid id), or a signing refusal with a
  reason that says what to do: `unsigned` (APK without a signature, IPA without `_CodeSignature`),
  `no_profile` (an IPA without `embedded.mobileprovision`; a simulator build goes up as a zipped
  `.app`), `not_simulator_build` (a zipped `.app` not built for the simulator), `app_store_profile`, `profile_expired`,
  `profile_mismatch` (profile for another bundle id), `invalid_profile`. Refused files are deleted. Audited `app.upload`.
- `GET /:appId/download` → `{ url, expiresAt }`, a short-lived signed GET like artifacts.
- `DELETE /:appId` → `204`; the artifact row and the object go too. Audited `app.delete`.
- `POST /:appId/install|uninstall|launch|terminate` `{ sessionId }` → `200 { appId, packageId,
sessionId, udid, action, result }`. Runs the Node command `app.*` on the device the session's
  lease holds, with that lease's fencing token; bound to the session's creator like renew and end
  (`403` otherwise). `404` unknown app or session, `409 lease_not_held` (session over),
  `422 platform_mismatch`, `409 wrong_target` (install only: an iOS simulator build to an iPhone
  or an IPA to a simulator, with `buildTarget` and `deviceType`; checked before the profile),
  `409 device_busy` (install on a simulator whose grant is still listing its apps after 160 s),
  `403 protected_app` (install of a farm app id: `dev.xenon.*`, `io.appium.*`,
  `com.facebook.WebDriverAgent*`, `*.xctrunner`), `409 baseline_app` (a simulator app that was
  there at the grant), `409 baseline_unknown` (the simulator's apps at the grant are not recorded),
  `501 unsupported` (a simulator on a Node without
  `XENON_SIMULATOR_APP_INSTALL=1`),
  `422 device_not_provisioned` / `profile_expired` (an iOS install on a
  device the profile does not name, or after it expired; checked before the Node is asked), `501
  not_supported_by_node` (Node does not list the command), `503
node_offline`. Node refusals keep their code: `422 install_failed`, `409 not_installed` /
  `not_launchable`, `501 unsupported` (iOS launch and terminate, for now), `502` other failures,
  `504` when the outcome is unknown (`outcomeUnknown: true`; never retried). Install sends the Node
  a signed download URL minted for it, never logged or audited. Audited `app.install`, …

## Reservations — `/xenon/api/reservation` (Built, legacy shape kept)

Organisation-scoped (exempt from the legacy restriction). The owner is the caller's actor (user or
service account); a `reservedBy` in the body is accepted for old clients and ignored.

| Request                                   | Needs              | Result                                                                                                                   |
| ----------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------ | -------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /`                                   | `devices:read`     | `{ success, reservations: [{ udid, host, name, platform, reservedBy, reservedUntil, reservationReason, remainingMs }] }` |
| `POST /:udid/reserve` `{ duration: "1h"\  | "2h"\              | "4h"\                                                                                                                    | "8h"\  | ms, reason? }` | `reservations:own` | `200`; `400` bad input; `404` unknown or another organisation's; `409` reserved by someone else or busy. Same owner again extends it. |
| `POST /:udid/release`                     | `reservations:own` | `200`; `400` not reserved; `403` someone else's without `devices:maintain`; `404` unknown                                |

## Bookings — `/xenon/api/v1/bookings` (Built, XEN-132, ADR-0057)

A booking holds a named device (`Device.id`) for a future slot; at the start the booker holds it as
an ordinary reservation. Times are epoch milliseconds. The owner is the caller's actor; the
bootstrap key cannot book (`403 not_allowed`).

| Request                                                 | Needs                                            | Result                                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /?from&to&deviceId&mine`                           | `devices:read`                                   | `{ bookings: [booking] }` overlapping the range (at most 31 days; `400` otherwise), for devices the caller may see (a booker always sees their own), finished ones included |
| `POST /` `{ deviceId, startsAt, endsAt, note?, team? }` | `reservations:own`                               | `201 { booking, warnings }`; `warnings` holds `team_limit` when the team already holds its device limit (enforced at the start, not refused)                                |
| `GET /:id`                                              | `devices:read`                                   | `{ booking }`; `404` unknown, another organisation's or on a hidden device                                                                                                  |
| `DELETE /:id`                                           | `reservations:own` (others': `devices:maintain`) | `{ booking }` as `cancelled`; an active one also releases its reservation by lease id; `409 bad_state` when it already ended, was missed or cancelled                       |

`booking` is `{ id, deviceId, udid, host, deviceName, platform, ownerType, ownerId, ownerName,
teamId, startsAt, endsAt, state, delayReason, note, leaseId }`. `state` is `scheduled`, `delayed`,
`active`, `ended`, `missed` or `cancelled`; `delayReason` (with `delayed`) is `in_use`, `offline`,
`maintenance`, `quarantined`, `team_limit` or `not_allowed`; `leaseId` is the reservation while
active.

Errors are `{ error, message }`: `400 bad_request` (length under 15 minutes or over 8 hours, start
more than 14 days ahead, end in the past, note over 200 characters, a pooled device needing a team
named); `403 not_allowed` (pool or team rule, bootstrap key); `404 not_found`; `409`
`overlaps_booking` (another booking's slot, quiet window included, or the caller's own),
`busy` (the slot's quiet window is already open and the device cannot be granted now), `booked`
(someone else's reservation or SDK lease reaches the window; also answered when making or
extending a reservation or SDK lease that would reach into a booking's window),
`too_many_bookings` (10 upcoming per owner per organisation).

From `XENON_BOOKING_QUIET_MINUTES` (default 15) before a slot, until it ends, is cancelled or is
missed, the device is granted to no one else, and sessions already running are never ended.
`GET /xenon/api/v1/devices` items carry `nextBooking { id, startsAt, endsAt, bookedBy }` (null
when none starts within 24 hours). Booking changes are audited `booking.create`, `booking.cancel`,
`booking.start`, `booking.delay`, `booking.miss`, `booking.end`; streamed on `GET /events` as
`booking.started`, `booking.delayed`, `booking.missed`, `booking.ended` and `booking.cancelled`;
and the webhook events `booking_started`, `booking_delayed` and `booking_missed` are queued with the
change.

## Device administration — `/xenon/api/v1/devices/:id` (Built)

By `Device.id` (a udid is unique only per host). Organisation-scoped; changes need
`devices:maintain`, reading tags `devices:read`. Another organisation's device, or one a team pool
hides from the caller, answers `404`. Replaced the legacy `/xenon/api/devices/:udid/...` routes
(XEN-070). Each maintenance route answers `{ id, udid, state }`.

| Request                                      | Result                                                            |
| -------------------------------------------- | ----------------------------------------------------------------- |
| `POST /:id/block` `{ reason? }`              | → `MAINTENANCE`; `409` while leased/reserved                      |
| `POST /:id/unblock`                          | leaves maintenance; `AVAILABLE` only if the Node reports it ready |
| `POST /:id/quarantine` `{ reason }`          | → `QUARANTINED`; `400` without reason; `409` while leased         |
| `POST /:id/unquarantine`                     | clears quarantine and failure count                               |
| `GET` / `PUT /:id/tags` `{ tags: string[] }` | read / replace tags; `400` unless `tags` is an array of strings   |

A `reason`, where given, must be a non-empty string (`400`).

## WebDriver — `/wd/hub` (Built)

W3C WebDriver for Appium clients (ADR-0008). Authenticated on every request (a revoked key gets
`401` on its next command); opening a session and sending commands need `sessions:create`. Errors
are WebDriver-shaped (`{ value: { error, message } }`); cookie callers need `X-Xenon-CSRF` on
`POST`/`DELETE`. No credential is read from the URL here.

- `GET /status` → `{ value: { ready: true, message } }`.
- `POST /session` — W3C capabilities (`alwaysMatch` + first `firstMatch`). Matching as for v1
  sessions; `xenon:queueTimeoutMs` (default 300 000) bounds the wait. The Hub pins `appium:udid` and
  defaults `appium:automationName` (UiAutomator2 / XCUITest). Returns Appium's response; its
  `sessionId` is the client's session id. Failure: `500 { value: { error: "session not created", message } }`.
- `GET|POST|DELETE /session/:id/...` — forwarded to Appium unchanged; every command renews the
  lease. Unknown, ended or another organisation's session: `404 { value: { error: "invalid session id" } }`.
  Someone else's session of the organisation: `403 { value: { error: "unknown error", message:
"session belongs to another user" } }` unless the caller is an org admin or platform admin with `devices:maintain` in scope (the
  bootstrap key included); a refused command does not renew the lease. `DELETE /session/:id` ends
  the session and frees the device.
- Request bodies up to 64 MB.
- Evidence (ADR-0026): every reply carries `X-Xenon-Session-Id` (the v1 session, for
  `GET /xenon/api/v1/sessions/:id/commands` and its artifacts) and `X-Xenon-Command-Id` (the
  timeline entry). A client's `X-Request-Id` or `traceparent` is kept with the entry. A failed
  command gets a screenshot artifact and the session a `device_log` artifact unless the capabilities
  say `xenon:failureScreenshots: false` / `xenon:deviceLogs: false`; video only with
  `xenon:record: true`.
- `POST /session/:id/execute/sync` with script `xenon: step` and args `[{ name, screenshot? }]`
  marks a step (answered `{ value: { commandId, screenshotArtifactId, screenshotError } }`); with
  `xenon: status` and `[{ status: "passed" | "failed", reason? }]` it records the test's verdict,
  which a quit keeps as the session's result. Both are answered by the Hub, never by Appium.
- Suites written for the Xenon plugin (ADR-0027): `xe:` capabilities and `xe:options` are
  translated to the Hub's own (build, name, `recordVideo`, `screenshotOnFailure`,
  `saveDeviceLogs`, `appium:tags`, `udids`, `minSDK`, `maxSDK`, `filterByHost`, `iPhoneOnly`,
  `iPadOnly`); credentials inside `xe:options` are dropped, never used. A malformed plugin
  capability (an empty `leaseId`, an unknown network profile, a capture the Hub refuses) is
  `400 invalid argument` and leases nothing. The scripts `xenon: setSessionStatus`, `setSessionName`, `addTag`, `debug` and
  `captureEvidence` (also as `xe:`) answer `{ value: { recorded: true } }` or
  `{ recorded: false, message }` and never fail.
- Autowait (AUT-013, ADR-0027): the capability `xenon:autowait` takes `enabled`, `timeoutMs`,
  `intervalMs` and `excludeEnabledCheck` (off, 10000, 500 and `[]` by default; `timeoutMs` at
  most 60000, `intervalMs` at least 50; a malformed value is `400 invalid argument` and leases
  nothing). When on, a root `POST /element` is asked again until it finds the element or the
  timeout passes, then answers as Appium did (self-healing after that); `POST /elements` answers
  `[]` after the timeout; a click, value or clear (unless its plugin name `click`, `setValue` or
  `clear` is in `excludeEnabledCheck`) first waits while `GET /element/:id/enabled` is `false`,
  and one still disabled is `400 element not interactable` with the message "Autowait timed out
  after n ms waiting for element id to be enabled". One timeline entry per client command.
  `xenon: setAutowaitProperties` (or `plugin: setWaitPluginProperties`, which also turns it on
  unless it sends `enabled: false`; the legacy `timeout`, `intervalBetweenAttempts` and
  `intervalBetweenAttemptsMs` are read) changes the fields it names, and
  `xenon: getAutowaitProperties` (or `plugin: getWaitPluginProperties`) reads them; both answer
  `{ enabled, timeoutMs, intervalMs, intervalBetweenAttemptsMs, excludeEnabledCheck }`.
- Action effect (DBG-027, ADR-0062): the capability `xenon:actionEffect` is `true`, `false` or
  `{ enabled, settleMs }` (`settleMs` a whole number 0 to 3000, default 1000; any other value is
  `400 invalid argument` and leases nothing). When on, a successful click, value, clear, actions
  or back in the native context is checked: the page source is read before and after (every
  200 ms until `settleMs` has passed) and the reply carries `X-Xenon-Effect` (`changed`,
  `no_effect` or `unknown`) and, after typing, `X-Xenon-Typed` (`matched`, `mismatch` or
  `unreadable`). The reply's status and body are always Appium's. The header is not corrected
  later; the `effect` field of the timeline (above) is the record. Only UiAutomator2 and XCUITest
  are checked; each checked command takes longer, so use it to diagnose, not on every run.
- Network profiles (ADR-0032): `xenon:networkProfile`, or the plugin's `xe:networkProfile` in any
  of its spellings, is `Normal`, `4G`, `3G`, `Edge` or `Offline`; anything else is
  `400 invalid argument`. Every forwarded command waits the profile's latency (0, 20, 100, 400,
  0 ms). `Offline` takes Wi-Fi and data off on an Android device over USB (only such a device is
  chosen) and is `400` on iOS or with `xenon:networkTunnel`. For `4G`, `3G` and `Edge` an
  emulator is throttled through its console (`via: "console"`), and a real Android phone (10 or
  later, over USB, its Node holding the agent APK) through the agent's VPN for the session's
  `appium:appPackage` only (`via: "vpn"`, ADR-0049); an iPhone is not (`appTraffic: "none"`).
  When the VPN cannot be had (no app package, another VPN up, a tunnel or capture, airplane mode, no network, ...) the
  answer is `appTraffic: "none"` with `notApplied.reason` and commands are only delayed.
  `shaped` covers connections opened after the answer (Android 10 was measured aborting the
  app's earlier ones as the VPN came up), so set the profile at session start. A profile the device refuses is
  `500 session not created`. `xenon: setNetworkProfile` (`{ profile }` or the bare name) changes
  it mid-session and `xenon: getNetworkProfile` reads it; both answer
  `{ profile, appTraffic: shaped|radios|none, via?, commandDelayMs, notApplied?, packetLoss?,
packetLossNotApplied? }`. Cleanup puts the network back at the end of the lease, and the
  session's end stops its VPN.
- Packet loss (ADR-0049, Xenon's own): `xenon:packetLoss`, a percent above 0 and at most 50 (a
  number or a string of one), only with `4G`, `3G` or `Edge`; otherwise `400 invalid argument`
  before any lease. `xenon: setNetworkProfile` takes `packetLoss` beside `profile`: given, it
  replaces the session's loss (0 clears it); left out, a shaping profile keeps it and `Normal` or
  `Offline` ends it; on `Normal` or `Offline`, or out of range, `400`. UDP datagrams are dropped
  each way on a phone shaped by the agent's VPN; TCP never is. The answer's
  `packetLoss: { percent, protocol: "udp" }` is the loss the agent reports running; when the loss
  asked is not running, `packetLossNotApplied: { reason, message }` says why (`console`, `ios`, the
  profile's own reason, or `node` for a Node without loss).
- Airplane mode (ADR-0032, Xenon's own): `xenon:airplaneMode: true` starts the session in airplane
  mode on an Android 11 or later device over USB (only such a device is chosen, capability
  `network.airplane`); `false` or absent asks for nothing, anything else is `400 invalid argument`.
  It is `400` on iOS, with `xenon:networkTunnel` and with `xenon:networkCapture`; a device that
  refuses it is `500 session not created`. `xenon: setAirplaneMode` (`{ enabled }` or a bare
  value, `true`/`false` or `"true"`/`"false"`, also as `xe:`) switches it mid-session and answers
  `{ enabled }`; turning it on is `400` while capturing or tunnelling. Entering or leaving
  `Offline` while the session's airplane mode is on is `400` (turn airplane mode off first). Each change is a timeline note (`airplane mode`, `on`/`off`).
  Cleanup turns it back to its state at the grant, before Wi-Fi and data.
- Private-network tunnel (ADR-0025): `xenon:networkTunnel: "<id>"` routes the phone's HTTP(S)
  through the caller's tunnel as a system proxy; `xenon:networkPorts: [3000]` forwards an Android
  phone's `localhost:3000` to the tester's (each must be an allowed `localhost:<port>`);
  `xenon:networkProxy: false` forwards ports only. Checked before a device is leased: unknown,
  another organisation's, closed or expired → `400 invalid argument`; someone else's (admins
  included) or no `network_tunnels:use` → `403 session not created`; no client attached → `400`.
  With `platformName` iOS (a real iPhone set up with `xenon-node ios-capture-setup`, amendment
  2026-12-15), also before a lease, each `400 invalid argument`: a non-empty `xenon:networkPorts`
  ("xenon:networkPorts is not available on iOS: the phone sends localhost directly, see
  docs/adr/0025"), `xenon:networkProxy: false`, a simulator, or no iPhone of the organisation
  listing `network.tunnel` (the message names `xenon-node ios-capture-setup`). On an iPhone only
  the allowed hosts go through the tunnel; other hosts go out through the lab's network as usual.
  A device or Node that cannot serve it ends the session with `500 session not created`
  (`network_tunnel_unsupported`; the device is not quarantined).

## Private-network tunnels — `/xenon/api/v1/network-tunnels` (Built, ADR-0025)

All need `network_tunnels:use` (engineers and up) and act on the caller's organisation only;
another organisation's tunnel is `404`.

| Request                                        | Result                                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `POST /` `{ name?, hosts, expiresInMinutes? }` | `201 { id, name, hosts, createdBy, connected, state, expiresAt, closedAt, closedReason, createdAt }`; 1–64 `host:port` entries |
| `GET /`                                        | `{ tunnels: [...] }`, newest first; `state` is `open`, `expired` or `closed`                                                   |
| `GET /:tunnelId`                               | the tunnel                                                                                                                     |
| `DELETE /:tunnelId`                            | `200` closed (its owner, an org admin or a platform admin); `403` someone else's                                               |
| WebSocket `GET /:tunnelId/connect` (API key)   | the tester's client (`xenon-tunnel`); its creator only (`403` otherwise), one at a time (`409`), `410` closed or expired       |

A `hosts` entry is `host:port`; the host is exact, `*.suffix` or `*`, the port a number or `*`.

## Node enrollment tokens — `/xenon/api/v1/node-enrollment-tokens` (Built, ADR-0016)

All need `nodes:enroll` (org admins; platform admins) and act on the caller's organisation only.

| Request                                 | Result                                                                                                                                                                         |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /` `{ name?, expiresInMinutes? }` | `201 { token, id, name, state, createdBy, expiresAt, usedAt, usedByNodeId, revokedAt, createdAt }`; `token` (`xne_…`) is shown only here. Lifetime 1–10080 minutes (60); `400` |
| `GET /`                                 | `{ tokens: [record without token] }`, newest first; `state` is `active`, `used`, `expired` or `revoked`                                                                        |
| `DELETE /:tokenId`                      | `204`; `404` unknown or another organisation's; `409` already used or revoked                                                                                                  |

A Node presents the token once as `enrollment_token` in `node.hello` and joins the token's
organisation; the token is then spent.

## Webhooks — `/xenon/api/v1/webhooks` (Built, ADR-0028)

All need `webhooks:manage` (org admins; platform admins); another organisation's webhook or
delivery is `404`, like an unknown id. A webhook is
`{ id, name, url, events, format, template, active, disabledReason, createdAt, updatedAt,
health: { consecutiveFailures, failingSince, pausedUntil, lastSuccessAt, lastFailureAt },
backlog: { waiting, full } }`; `url` is only `scheme://host/…`.

| Request                                                          | Result                                                                                                                                                                       |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /events`                                                    | `{ events: [{ name, when, fields }] }`                                                                                                                                       |
| `GET /`                                                          | `{ webhooks: [webhook] }`                                                                                                                                                    |
| `POST /` `{ url, events, name?, format?, template?, active? }`   | `201 { webhook, secret }`; `secret` (`whsec_…`) is shown only here. At most 50 per organisation (`409`)                                                                      |
| `GET /:id`                                                       | webhook                                                                                                                                                                      |
| `PATCH /:id` (any of the create fields; `template: null` clears) | webhook. `active: false` gives up queued deliveries; `active: true` clears `disabledReason` and the failures                                                                 |
| `DELETE /:id`                                                    | `204`, with its deliveries                                                                                                                                                   |
| `POST /:id/rotate-secret`                                        | `{ secret }`; the old one stops signing at once                                                                                                                              |
| `POST /:id/test` `{ event? }`                                    | `{ delivered, event, status, error, durationMs }`: a sample sent now with `X-Xenon-Test: true`; never the body                                                               |
| `GET /:id/deliveries?status=&limit=&before=`                     | `{ deliveries: [{ id, eventId, event, status, attempts, payload, createdAt, lastAttemptAt, nextAttemptAt, deliveredAt, responseStatus, error }], nextBefore }`, newest first |
| `POST /:id/deliveries/:deliveryId/redeliver`                     | the delivery, `pending` with a full set of attempts; `409 already_queued` while it is still queued                                                                           |

`events` are `device_new`, `device_offline`, `device_quarantined`, `session_started`,
`session_stopped`, `session_failed`, `healing_event`, `lab_alert` (ADR-0033) and
`selector_health_digest` (both healing events ADR-0031), `booking_started`, `booking_delayed` and
`booking_missed` (XEN-132, the reservation calendar). A manual session (ADR-0059), kept or not,
sends no session events. `format` is `json` (default) or `slack`; `template` is up to 8 KB with
`{{name}}` placeholders and wins over the format. `url` must be http(s); an address literal that
is private or local is `400 invalid_url` unless the Hub sets `XENON_WEBHOOK_ALLOW_PRIVATE`.

Each delivery is a `POST` with `Content-Type: application/json`, `X-Xenon-Event`,
`X-Xenon-Event-Id` (the same on every retry and every webhook of one event),
`X-Xenon-Delivery-Id` and `X-Xenon-Signature: t=<unix s>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
The `json` body is `{ event, payload, id, occurredAt }`; payload fields are the plugin's (device:
`udid`, `name`, `host`, `platform`; session: `sessionId`, `sessionName`, `udid`, `deviceName`,
`platform`, `osVersion`, `startTime`, and when ended `status`, `failureReason`, `endTime`,
`durationMs`) plus `deviceId`, `osVersion`, `model`, `manufacturer`, `nodeName`, `reason`, `time`,
`buildName` and `tags`; a value not known is empty text. A 2xx is delivered; a 5xx, 408, 425, 429,
timeout (10 s) or connection error is retried up to 8 times, from 30 s to an hour apart; any other
answer, a redirect included, fails at once.

## Planned

| Endpoint                                                | Purpose                            |
| ------------------------------------------------------- | ---------------------------------- |
| `POST /api/v1/executions`, `GET /api/v1/executions/:id` | test runs and their evidence       |
| `POST /api/v1/devices/:id/install`, `/reboot`           | direct device operations           |
| `GET /api/v1/nodes/:id/health`                          | one Node's health                  |
| OIDC sign-in                                            | enterprise (Entra built, ADR-0044) |

Built since this list was written: `GET /xenon/api/v1/nodes` (Node inventory) and
`GET /xenon/api/v1/events` (live device-state, session, Node, heal and booking events as NDJSON,
ADR-0040), which replaced the dashboard's Socket.io feed; both are in `packages/cli/openapi/xenon-v1.yaml`. Session events
carry `origin`; an unkept manual session's reach only its creator's streams (ADR-0059).

New endpoints go under `/api/v1` (or `/xenon/api/v1` while the dashboard prefix remains); a
breaking change needs `/v2`.
