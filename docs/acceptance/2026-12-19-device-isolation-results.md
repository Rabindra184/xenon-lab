# Device isolation: hardware test results

Run on 2026-12-19 against the published v0.5.0 Hub and Node, following
[the plan](2026-12-19-device-isolation-plan.md). Galaxy S9+ `381103b720057ece` (Android 10) and
iPhone `00008150…` (iOS 27.2.1, free signing team). Scripts: `spikes/device-isolation/`.

**Result.** In every recorded round the second user got the phone only after a successful cleanup.
The test apps' own data was cleared each time. Some things a session leaves outside those apps
stayed readable, one of them not known before (the Galaxy's clipboard). Two iPhone problems put a
phone in quarantine that should have come back by itself.

22 rounds were recorded by the script: 17 with markers and 5 empty. One more, the Galaxy unplugged
during a session, is taken from the Hub's history (see below). The owner's apps were the same before
and after every recorded round.

## Handover

| First session ends by                | Galaxy                    | iPhone                                 |
| ------------------------------------ | ------------------------- | -------------------------------------- |
| The client ending it                 | 4 rounds, pass            | 4 rounds, pass; one through quarantine |
| The client vanishing (10 min expiry) | pass                      | pass                                   |
| Cable pulled during the session      | pass, from the history    | pass                                   |
| Cable pulled during the cleanup      | pass, cleaned on return   | **quarantined**, then pass             |
| `kill -9` of the Node                | pass, Node back in ~2 s   | pass                                   |
| A cleanup step failing               | pass: quarantined, reason | pass: quarantined, reason              |

Pass means: no grant between the first lease's end and a successful cleanup, with the second request
already waiting. Cleanup took about 6 s on the Galaxy and 10 to 49 s on the iPhone, cable rounds aside.

## What the second user found

| Marker                                    | Galaxy                           | iPhone                      | Expected       |
| ----------------------------------------- | -------------------------------- | --------------------------- | -------------- |
| Data of a probe that belongs on the phone | gone                             | gone                        | gone           |
| Probe installed during the session        | removed (4 rounds)               | removed (4 rounds)          | removed        |
| Text copied through Appium                | **still there**, 7 of 7 checked  | gone                        | unknown / gone |
| File in `/sdcard/Download`                | still there                      | -                           | known gap      |
| Account added by the probe                | still there where it was checked | -                           | known gap      |
| Keychain item                             | -                                | still there, app or no app  | known limit    |
| Browser cookie                            | still there (Chrome)             | gone (Safari), not expected | known gap      |
| Font scale / AssistiveTouch               | put back                         | put back                    | put back       |
| Landscape, app left open                  | put back                         | put back                    | put back       |
| `adb forward` and `adb reverse`           | gone                             | -                           | gone           |

Why Safari no longer sent its cookie is not known. Cleanup does nothing to Safari, so this is not a
promise.

## Findings

1. **A normal end can quarantine an iPhone.** Cleanup's input runner "reported no screen size" at
   both of its two starts. This happened in four cleanups between 05:31 and 05:43 UTC and in none of
   the 20 or so after. In three of them no app had
   to be cleared, so only the home press and the turn to portrait were skipped; in the fourth the
   phone was quarantined until an admin released it. The cause is not known: nine later starts outside the lab all gave the size.
2. **An iPhone unplugged during cleanup is quarantined** instead of being cleaned when it returns.
   Listing its apps failed with "No device found", which the Node answered as `cleanup_failed`,
   11 s before it reported the phone missing. The Galaxy had the same fault and passed only because
   its clear was slowed by 20 s, so that it had been reported missing by the time the cleanup failed.
3. **Text a session copies through Appium stays on an Android phone's clipboard.** Cleanup clears the
   clipboard only after a paste made through Remote control (ADR-0029).
4. **The history does not say what was kept.** It shows "N removed, M cleared"; nothing tells an admin
   that `XENON_CLEANUP_KEEP='*'` leaves every app's data, which is how this lab runs.

Findings 1 to 3 are fixed after this run (ADR-0013 and ADR-0029, amended 2026-12-19); the table
above shows v0.5.0. "Repeated with the fixes" below has the later run.

Seen once and not explained: Appium on the Galaxy lost a session just after an install
("invalid session id"), and the Hub dropped the Node after 15 s of silence; it reconnected in under a
second. The Mac was short of memory for part of the run.

## Differences from the plan

- Google Play Protect held later installs on the Galaxy for an answer, so the app installed during
  the session was used only in the rounds the client ended. Play Protect was left on.
- The probe shows one account only. Accounts left by stopped rounds hid the marker in some rounds;
  those say nothing about accounts. The failed-cleanup round planted one and did not find it, which
  is not explained.
- The Galaxy's round with the cable pulled during the session: the script stopped waiting 10 s before
  the cable was back. The Hub's history shows no grant while it was away, then the cleanup, then the
  second user. The probe's file was gone, the font scale back and the shared file still there, read
  over adb; the other markers were not checked.
- The iPhone's failing step was the removal of the probe, not the input runner, so that signing
  renewal, which reads the same setting, was left alone.
- From the failed-cleanup rounds on, the Node ran `adb` and `ideviceinstaller` through small wrappers
  that pass everything on unless a fault is asked for. The Galaxy's clear was slowed by 20 s in its
  cable round.
- Only normal and failed cleanups were rehearsed on the emulator.
- The free team's limit of three apps meant deleting My Demo App from the iPhone, with the owner's
  approval. A third temporary key, for devices only, released the iPhone once.

Not covered: what the plan lists under "Not covered", and the second iPhone.

## Afterwards

The probes are removed, `node.env` is as it was (`XENON_CLEANUP_KEEP='*'`), the three keys are revoked
(401), and both phones were available again with the owner's apps. A random keychain value of the probe stays
on the iPhone. The emulator's record stays quarantined until an admin releases it.

With `*` back in place, cleanup on this lab again clears no app data between users.

## Repeated with the fixes

Later on 2026-12-19, on the same phones and lab, with the Hub and Node of `main` at 6de1b2b4 (released
as v0.5.1). No probe apps and no second user waiting: the Hub's history and the Node's log were read.

| Round                           | Galaxy                                      | iPhone                                      |
| ------------------------------- | ------------------------------------------- | ------------------------------------------- |
| The client ending the session   | cleaned in 4 s                              | cleaned in 30 s                             |
| Cable pulled during the cleanup | cleaned 5 s after its return, no quarantine | cleaned 9 s after its return, no quarantine |

- For the cable rounds a wrapper held the app listing until the cable was out, so the next step failed
  at once. The Node answered `device_unreachable` both times. The Hub still had the iPhone as connected
  then, the case of finding 2; it had already heard that the Galaxy was gone, 0.2 s before.
- Text set through Appium on the Galaxy was gone in the next session, after a normal cleanup and after
  the cable round.
- Finding 1 did not recur: the input runner started and gave the screen size each time. The log does
  not say whether it had to be asked again, and the cause is still not known.
- The wrappers are removed and `node.env` is as it was.
