# Device isolation rounds

Throwaway probes and scripts for `docs/acceptance/2026-12-19-device-isolation-plan.md`. One user leaves
markers on a phone, the session ends in some way, and a second, already waiting user looks for them.

**Ending a session clears data.** First set the Node's `XENON_CLEANUP_KEEP` to every app that must
survive, and put the same ids in `keep.txt`. The scripts refuse to run when the two differ or when an
app is on neither list.

- `android/`: `ANDROID_HOME=… gradle assembleDebug`. `ios/`: see `project.yml`.
- `android_round.py`, `ios_round.py`: one round each; the endings are in their first lines.
- `adb-refuses-clear.sh` (`XENON_ADB`), `installer-refuses.sh` (`XENON_IDEVICEINSTALLER`): faults.
