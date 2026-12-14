# android-user-ca-app (spike)

A throwaway app for the Android user CA acceptance run
(`docs/superpowers/specs/2026-12-14-android-capture-user-ca-design.md`): its debug build opts in
to user CAs with `debug-overrides`, and on launch it fetches `https://example.com/?xenon-debug-app`
and shows `HTTP 200` or the failure. Build: `gradle -p spikes/android-user-ca-app assembleDebug`.
