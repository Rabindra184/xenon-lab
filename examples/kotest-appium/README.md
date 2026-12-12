# Kotest example

Kotest 6 tests on Xenon's phones, with the standard Appium Java client. Each test shows on the
Hub's build page under its full path with its verdict. It is an example to copy, not a published
library.

Needs JDK 17, Gradle 8.14 or newer (no wrapper is committed) and a Hub with an Android phone.

## Settings

Read from the environment only, or for the key a file. Do not pass the key as a `-D` system
property: test reports print those.

| Variable             | Meaning                                                                                                                                                              |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `XENON_HUB_URL`      | `http(s)://host[:port]` of the Hub, nothing else                                                                                                                     |
| `XENON_API_KEY`      | An API key (`xk_...`) of your organisation, with the engineer role                                                                                                   |
| `XENON_API_KEY_FILE` | A file holding the key instead, readable by you alone (`chmod 600`); wins over `XENON_API_KEY`. Give an absolute path: Gradle runs tests in this project's directory |
| `XENON_BUILD`        | The build the run belongs to; unset, `local-<date>-<time>`                                                                                                           |

## Run

From the repository root. The first needs no Hub or phone.

```bash
gradle -p examples/kotest-appium test
```

```bash
gradle -p examples/kotest-appium deviceTest
```

## Use it in your suite

Copy `src/main/kotlin` and the dependencies in `build.gradle.kts`. In each spec, as in
[SettingsSpec](src/deviceTest/kotlin/dev/xenon/example/kotest/SettingsSpec.kt):

1. Start the session with `androidSession(config, options)` in `beforeSpec`.
2. Register `XenonReporter({ driver?.scriptSender() }, config.apiKey)` with `extension(...)`.
3. Quit the driver in `afterSpec`.

Tests themselves need no change. A failed test also ends its session as failed on the Hub.

## What it does not do

- Results are sent while tests run; no XML report is uploaded. A test that never ran on a session
  (no phone granted, or the session failed to start) does not appear on the Hub, so trust the test
  runner's own result.
- A test the spec turns off (`!`, `xThen`, `enabled`, `enabledIf`, `enabledOrReasonIf`) appears as
  skipped. One left out of a run by a tag, focus or name filter is not reported, so it keeps the
  verdict it had.
- Tests under a skipped `Given` or `When` do not appear. A `Given` or `When` that throws appears as
  one failed test under its own name. A later run where it passes reports the tests inside it, not
  the block, so rerun under a new `XENON_BUILD` to get a clean build.
- A row of `withData` appears as a test of its own, but only once it has finished: its time on the
  Hub is not the time it ran, so the link to that part of the session is not exact. Any block with
  no test inside appears the same way, such as an empty placeholder.
- The Hub takes 200 tests per session, so per spec here. Later ones are not recorded and print a
  warning; split a spec that is larger.
- Set `XENON_HUB_URL` to the Hub's final address. The Appium client keeps the key header when it
  follows a redirect, even to another host.
- Use one session per spec, and do not run the tests of one spec at the same time.
- Renaming a spec class or a block renames the test on the Hub, which starts a new history for it.
