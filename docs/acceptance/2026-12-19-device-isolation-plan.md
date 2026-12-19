# Device isolation: hardware test plan

Status: **run 2026-12-19**, see [the results](2026-12-19-device-isolation-results.md). Covers SEC-009 and CFG-020 on real phones.

**Question.** After one person's session ends, what can the next person still read or find changed
on the same phone, however the session ended?

ADR-0013 says what cleanup does and what it cannot. Most of it was measured on one phone at a time
in November, only for sessions that ended normally or expired, and never as a second user. This plan
checks it end to end on the two lab phones through the v0.5.0 Hub and Node.

## What we know before starting

- **The lab Node keeps every app.** It runs with `XENON_CLEANUP_KEEP='*'`, because the phones carry
  personal apps. Cleanup there removes no app and clears no app data, including apps a session
  installed. The lab cannot show isolation until that setting is narrowed for the test.
- Known gaps in ADR-0013: on Android, shared storage, accounts and data of system apps such as the
  browser; on iPhone, keychain items, App Store apps' data, app groups and iCloud.
- The Hub keeps only two counts from a cleanup (apps removed, apps cleared). The Node's list of
  steps, with those it skipped, does not reach the device's history.

## Phones

| Phone                         | System     | Notes                                                        |
| ----------------------------- | ---------- | ------------------------------------------------------------ |
| Galaxy S9+ `381103b720057ece` | Android 10 | 27 third-party apps; no accounts in `dumpsys account`        |
| iPhone `00008150…`            | iOS 27.2.1 | About 110 user apps; signed with the free team, passcode set |

The second iPhone (`00008110…`) is not used: it is not set up for signing.

## Protecting what is on the phones

Nothing of the owner's may be cleared, removed or read.

1. Back up the Hub database and the Node's `node.env`.
2. List every user app on both phones. Replace `*` in `XENON_CLEANUP_KEEP` with that full list. Only
   the test's own probe apps are left out of it.
3. Directly before **every** session end, list the apps again and compare. Any app that is neither on
   the list nor a probe stops the run before cleanup starts.
4. Rehearse the Android rounds on an emulator first. Start on each phone with one round that has
   nothing to clear, and check that the app list is unchanged.
5. Use random marker values with the prefix `xenon-iso-`. Checks look for the marker only, and never
   open, copy or log other content.
6. No session runs on the lab for anyone else meanwhile.

**Stop at once** if an app that is not a probe disappears or is listed as cleared, if a phone is
granted while it owes a cleanup, or if a phone does not come back after a round.

## Markers

The first user leaves these; the second user looks for them.

| Marker                                        | Android | iPhone | Expected after cleanup                                            |
| --------------------------------------------- | ------- | ------ | ----------------------------------------------------------------- |
| Probe installed before the session: its data  | yes     | yes    | Gone                                                              |
| Probe installed during the session            | yes     | yes    | App gone                                                          |
| Clipboard text                                | yes     | yes    | Android: gone if pasted through Xenon, else unknown. iPhone: gone |
| File in shared storage (`/sdcard/Download`)   | yes     | -      | **Stays** (known gap)                                             |
| Account added by the probe                    | yes     | -      | **Stays** for a probe that belongs on the phone (known gap)       |
| Keychain item of the probe                    | -       | yes    | **Stays** (cannot be removed)                                     |
| Cookie for a test page in Chrome or Safari    | yes     | yes    | **Stays** (known gap)                                             |
| Font scale (Android), AssistiveTouch (iPhone) | yes     | yes    | Back to its value at the start                                    |
| App left open; landscape screen               | yes     | yes    | Home screen, portrait                                             |
| Port forward made by the session              | yes     | -      | Gone                                                              |

A gap that behaves as documented is recorded as a gap, not as a pass.

## Ways a session ends

| #   | End                                                    | Phones | Must happen                                                |
| --- | ------------------------------------------------------ | ------ | ---------------------------------------------------------- |
| 1   | The client ends it                                     | both   | One cleanup, then available                                |
| 2   | The client vanishes and the lease expires              | both   | As 1                                                       |
| 3   | Cable pulled during the session, put back after expiry | both   | Not granted while away; cleaned on return                  |
| 4   | Cable pulled during the cleanup                        | both   | As 3                                                       |
| 5   | Node killed (`kill -9`) during the session             | both   | Not granted until the Node is back and has cleaned it      |
| 6   | A cleanup step fails                                   | both   | Quarantined with the reason; cleaned again on unquarantine |

In every case the second user's request is already waiting when the first session ends, so a phone
handed over too early shows up as a grant. The check is: no grant between the first lease's end and a
successful cleanup, read from `device_events`.

Case 6 uses a fault that touches nothing personal. On the iPhone, the Node is pointed at an input
runner path that cannot start. On the Galaxy, the Node is given an `adb` wrapper that refuses to
clear the probe.

An old Node that cannot clean, and a revoked Node, are not repeated here: `device-cleanup.pg.spec.ts`
covers both against a real Postgres, and a phone adds nothing.

## Steps

1. **Probe apps.** Reuse `spikes/ios-cleanup/probe-app`. Write its small Android counterpart in
   `spikes/`, which stores the markers above and reports what it finds at each launch.
2. **Two users.** Create two service accounts in the lab's organisation, each with its own API key
   (`engineer`), and revoke both at the end.
3. **Script.** One script per phone: plant as user A, end the session, wait for user B's grant, look
   for each marker as B, and write a results row. It also records how long cleanup took.
4. **Rehearse** on an emulator, then run the empty round on each phone.
5. **Run** cases 1 to 6: case 1 three times per phone, the others once. The two phones run
   independently, except for case 5, where one Node kill covers both.
6. **Restore.** Remove the probes and markers (shared file, account, cookie), put `node.env` back as it
   was, compare the app lists with the start, and revoke the keys. The probe's keychain item stays on
   the iPhone: it is a random value that only the probe's signing team can read.
7. **Record** the results in this folder: one row per marker and ending, with versions and anything
   not covered.

## Passing

- No grant before a successful cleanup, in any round.
- Every marker expected to be gone is gone, in every round.
- Every phone ends available, or quarantined with a reason that names the step.
- The owner's apps and settings are as they were.

Any other result is a finding, fixed separately with a test before a rerun of that case.

## Not covered

- Damage done on purpose, such as a session that installs a device administrator or changes the
  phone's passcode.
- App Store, TestFlight, ad-hoc and enterprise apps on the iPhone; other models and OS versions.
- Removing the known gaps. This plan measures them.

## What comes after

The results decide two pieces of work, each with its own approval:

1. **Say what was and was not reset.** Keep the Node's step list with the device's history, and show
   on the device page what was cleared, kept, skipped or not possible.
2. **A reset policy per pool.** A shared pool states what must be cleared. A phone that cannot meet it
   is refused for that pool, and a `XENON_CLEANUP_KEEP` that leaves the apps uncleared counts as not
   meeting it.

## Needs from the owner

| What                                              | Why                                                          |
| ------------------------------------------------- | ------------------------------------------------------------ |
| Approval to narrow `XENON_CLEANUP_KEEP` meanwhile | Without it cleanup clears nothing. Put back at the end       |
| Approval to create two temporary API keys         | To test as two different users                               |
| Approval to install the probe apps                | One on each phone before the test, one during each session   |
| Pulling two cables, twice each                    | Cases 3 and 4                                                |
| Someone near the iPhone                           | It may ask to trust the probe or for the automation passcode |
