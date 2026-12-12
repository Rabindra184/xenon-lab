# ADR-0027: Suites written for the Xenon plugin run at `/wd/hub` unchanged

Status: accepted, 2026-11-26

## Context

Teams that use the original Appium plugin (`@xenon-device-management/xenon`, 2.39) have suites
that set `xe:` capabilities and call `xenon: setSessionStatus` and its siblings. The Hub has its
own names for the same things (`xenon:build`, `xenon:record`, `xenon: status`, ADR-0026). Without
a translation those suites lose their build grouping, names and verdicts, and their credentials in
`xe:options` are stored with the session and sent on to the Node and Appium.

The plugin also has capabilities the Hub cannot honour yet (network profiles, the interceptor,
plugin leases, several device filters).

## Decision

One module, `packages/hub/src/automation/pluginCompat.ts`, reads the plugin's spellings at
`/wd/hub` and nowhere else. It runs on the merged capabilities before anything stores, queues or
forwards them. `/wd/hub` is already the compatibility adapter (ADR-0008); `/xenon/api/v1` keeps
only the Hub's own names.

Each plugin capability has one of three outcomes:

| Outcome    | When                                                                      | Capabilities                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Translated | the Hub has the feature under its own name                                | build, name → `xenon:build`, `xenon:name`; `record_video` → `xenon:record`; `screenshot_on_failure` → `xenon:failureScreenshots`; `save_device_logs` → `xenon:deviceLogs`; `screenshot_on_every_command` → `xenon:screenshotOnEveryCommand`; `debug_log`, `save_debug_logs` → `xenon:debugLog`; `appium:tags`, `udids`, `minSDK`, `maxSDK`, `filterByHost`, `iPhoneOnly`, `iPadOnly` (ADR-0020 selectors), `appium:deviceAvailabilityTimeout`; `xe:options.leaseId`, `leaseMember` → `xenon:lease`, `xenon:leaseMember` (ADR-0030); the plugin's autowait, a server argument with no `xe:` capability to read, → the Hub's own `xenon:autowait` and the plugin's scripts (below) |
| Ignored    | leaving it out changes nothing a test can observe; logged at info         | `screenshot_on_every_command`, `maskInput` (typing is never kept), `healingTiers` 3 to 5 (OCR, Visual AI, LLM; tiers 1 and 2 turn the Hub's self-healing on or off, ADR-0031), `isolation_profile`, `appium:deviceRetryInterval`                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Refused    | running without it gives a result the test did not ask for; 400, no lease | an unknown `network_profile` (ADR-0032), a capture the Hub refuses (ADR-0034); `interceptor` is translated since ADR-0034                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

- Settings are read in the plugin's order: `xe:`, `appium:`, no prefix, then inside `xe:options`
  (`xenon:options` is its alias), snake_case before camelCase. The Hub's own capability, when the
  client also sends it, wins.
- `accessKey`, `token`, `sessionToken` and `leaseToken` are removed from `xe:options` and
  `xenon:options`. The Hub does not authenticate from capabilities: a request still needs a key
  header, Bearer or Basic credential (ADR-0011). A session on an SDK lease is therefore proved by
  its caller, who must be the lease's creator, not by the dropped `leaseToken` (ADR-0030).
- `xenon:record` never fails a session (ADR-0018), so a suite that sets `xe:recordVideo` runs
  the same on a Hub without artifact storage or a Node that cannot record.
- A switch the client does not send keeps the Hub's default. The plugin records video unless told
  not to; the Hub records only when asked (ADR-0018), and that stays.

- The plugin's AI and OCR commands (`xe:smartTap`, `xe:omniClick`, `xe:uiInventory`,
  `xe:uiScanExport`, and its `/xenon/smart-tap`, `/omni-click`, `/ui-inventory`, `/ui-scan-export`,
  `/analyze`, `/assert`, `/omni-scan`, `/test-locator` and `/verify-locator` routes) are refused by
  name with `unsupported operation`, never passed to Appium, whose bare "Method is not
  implemented" says nothing (2026-11-27, found running a plugin suite). Since ADR-0041 the Hub
  answers them itself.
- A suite that sent no credential to the plugin adds its key to the Hub URL
  (`http://xenon:<key>@hub/wd/hub`, Basic): capabilities never authenticate.

Execute commands, under `xenon:` or `xe:`, answered by the Hub and never forwarded:

| Command            | Effect                                                                    |
| ------------------ | ------------------------------------------------------------------------- |
| `setSessionStatus` | the test's verdict, as `xenon: status`; `passed`, `success` or `failed`   |
| `setSessionName`   | the session's name (`Session.name`)                                       |
| `addTag`           | a tag in `Session.tags` (a JSON list, at most 32 tags of 64 characters)   |
| `debug`            | a `note` entry on the timeline (Xenon's own optional `level` in `detail`) |
| `captureEvidence`  | a `step` entry with a screenshot, named by its reason                     |

As in the plugin they never fail a test: each answers `{ recorded: true }` or
`{ recorded: false, message }`. `xenon: step` and `xenon: status` keep their stricter contract.

Autowait (catalogue AUT-013, 2026-11-29) is translated: the plugin's implicit wait, a server
argument there, is the Hub's per-session `xenon:autowait` `{ enabled, timeoutMs, intervalMs,
excludeEnabledCheck }` (off, 10 s, 500 ms by default; the timeout at most 60 s, the interval at
least 50 ms). `xenon: setAutowaitProperties` changes the fields it names and
`getAutowaitProperties` reads them; the appium-wait-plugin's `plugin: setWaitPluginProperties`
and `getWaitPluginProperties` are the same two commands, and no other `plugin:` script is the
Hub's. The wait plugin waits whenever it is loaded, so its `setWaitPluginProperties` turns
autowait on unless it sends `enabled: false`; a suite that never calls it gets no waiting unless
the session asks with `xenon:autowait`. A lab that also loads an element-wait plugin into the
Node's Appium (`XENON_APPIUM_ARGS`) waits twice for a missing element, the plugin's wait inside
each of the Hub's asks: turn one of them off. Both answer the settings, with the plugin's `intervalBetweenAttemptsMs` beside
`intervalMs`; a field of the wrong type is `400 invalid argument`, never dropped. When on, a root
find is asked again while it finds nothing (`[]` for `/elements` after the timeout), self-healing
comes after the wait, and a click, value or clear first waits for `GET …/enabled` (an element the
device cannot read, or anything but `false`, goes on at once, so Appium's own answer stands; one
never enabled is `400 element not interactable`, `Autowait timed out after …`, with a screenshot
the Hub asks the Node for, on the command's timeline entry, since the action never reached it).
The repeated asks are the Hub's own (`evidence: false`); the last ask of a find, the one after
which no other fits before the deadline, is the client's, so a miss keeps its failure screenshot
and takes about the timeout, not twice it. The timeline and the network profile's latency count
each client command once, and a client that hangs up stops the asking. A refused
`setAutowaitProperties` is a `note` on the timeline.

## Consequences

- A refused capability is a visible difference from the plugin, which is the point: each one is a
  feature to port, listed in `feature-catalogue.md` under "Prior art". When one lands, its refusal
  becomes a translation in this module.
- A verdict set with `setSessionStatus` is written when the session ends, not at once.
- Plugin teams are teams on pools (ADR-0038, 2026-11-27): `xe:options.team`, `teamId` and the flat
  spellings are translated to `xenon:team`, an options field first, as in the plugin.

## Not verified

No run against a real device or a real Appium: the change is in what the Hub reads and records.
The Postgres suite drives it through `FakeNode`; the screenshot of `captureEvidence` is a stubbed
Node answer there. The `Note` row of the dashboard's timeline was not looked at in a browser.

Autowait (2026-11-29) was driven only through `FakeNode`, not a real Appium: how long a real
find takes to miss, and the `GET …/enabled` answers of UiAutomator2 and XCUITest, were not
measured. The screenshot of a refused action is a stubbed Node answer in the tests. The
once-per-command network latency holds by construction (one delay
before the wait) and has no test of its own.
